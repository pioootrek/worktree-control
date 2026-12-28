import { resolveAppPaths } from "@/server/paths";
import { integrated, enrollTotp, enrollPasskey, pendingLogin, passkeyOptions, factorOptions } from "./integrated-fixture";
import { Browser } from "./factor-fixture";
import { cleanupStrictRoots, closeStrictProof } from "./strict-fixture";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { maintainSecurityFence } from "@/server/bootstrap/security-maintenance";
import { upgradeFixture } from "@/server/infrastructure/sqlite/fixtures/protected-security";
import { createControllerAuthentication } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { buildOfflineOperationsRuntime } from "@/server/bootstrap/offline-operations-runtime";
import { acquireControllerLock } from "@/server/controller-lock";
import { AuthenticationService, loadAuthenticationProvider, type AuthenticationProviderRuntime } from "@/server/modules/authentication";
import { disableSeededAccount, revokeAgentKnowledgeGrant, seedAgentKnowledgeGrant, seedAgentWithToken, seedHuman, seedKnowledgeProject } from "./account-seeds";
import { cliFixture } from "./cli-provider-fixture";
import { Client, loadProof, HUMAN_EMAIL, HUMAN_PASSWORD, readCommitted } from "./fixture";
import { knowledgeAuthority, storedCredentials } from "../../../tests/support/stored-state";

let address=180;
const ip=()=>`203.0.113.${address++}`;
const cleanup:Array<()=>void>=[];
afterEach(()=>{vi.useRealTimers();cleanupStrictRoots();for(const remove of cleanup.splice(0))remove();});
async function fixture() {
  // Configure, select better-auth with nothing enrolled, then the operator's offline `account enroll` (D3-1d).
  const f=cliFixture();cleanup.push(f.remove);await f.configure();const principalId=await f.create();await f.enableAccounts();
  expect(await f.account(["enroll",principalId,...f.input({email:HUMAN_EMAIL,name:"Human",password:HUMAN_PASSWORD})])).toMatchObject({accountId:principalId});
  const open=()=>{
    const store=new SqliteStateStore(f.paths.databasePath);let runtime:AuthenticationProviderRuntime|undefined;
    const authentication=new AuthenticationService(store);
    const administration=createControllerAuthentication({store,dataDirectory:f.paths.dataDirectory,authentication,actor:"local-cli",
      loadProvider:async input=>{runtime=await loadAuthenticationProvider(input);return runtime;}});
    /**
     * The operator's account.recover on THIS lifetime, as `account recover` runs it under the held controller lock:
     * the offline operations runtime over this administration's accountProviderPort(), then the shared runner.
     * The provider it loads is this lifetime's one runtime, returned for the sign-in checks.
     */
    const recover=async(password="fixture-restored-password-2",factors?:"reset")=>{
      const lock=acquireControllerLock(f.paths.controllerLockPath);
      try{
        const operations=buildOfflineOperationsRuntime({store,controllerLock:lock,activeMode:authentication.mode(),now:Date.now,logs:{controller(){}},
          requestBudget:new AuthenticationRequestBudget(16,4),
          projectReads:{placement:{statusSummary:()=>({phase:"stopped",worktreePath:null,startedAt:null})},git:{listTrees:async()=>[],worktreeDirty:async()=>false}},
          eligibility:{controllerEligible:()=>true,providerSessionEligible:()=>false},accountProvider:administration.accountProviderPort()});
        if(!operations.supported)throw new Error("The operator needs a supported authentication mode.");
        const minted=await operations.mintOffline({});
        if(!minted.ok)throw new Error(`Offline mint refused: ${JSON.stringify(minted.error)}`);
        const registered=operations.registry.get("account.recover");
        if(registered?.kind!=="mutation")throw new Error("account.recover is not a registered mutation.");
        expect(await operations.runner.run(registered,minted.context,{accountId:principalId,newPassword:password,...(factors?{factors}:{})}))
          .toMatchObject({ok:true,value:{accountId:principalId,revision:expect.stringMatching(/^[0-9a-f]{32}$/)}});
      }finally{lock.release();}
      return runtime!;
    };
    return {store,administration,recover,runtime:()=>runtime!,close:async()=>{await administration.dispose();await store.closeAfterDrain();}};
  };
  return {...f,principalId,open};
}

describe("real protected provider restore quarantine",()=>{
  it.each(["totp","passkey"])("raw rollback cannot restore a real revoked %s or its pending ceremony",async kind=>{
    vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date("2026-11-07T12:00:05Z"));
    const f=await integrated();let closed=false;let current:SqliteStateStore|undefined,runtime:AuthenticationProviderRuntime|undefined;
    try {
      const b=f.browser();await b.signIn();
      const totp=kind==="totp"?await enrollTotp(f,b):undefined;
      const key=kind==="passkey"?await enrollPasskey(f,b):undefined;
      const pending=totp?await pendingLogin(f):undefined;
      const options=key?await passkeyOptions(f.browser(),"authenticate"):undefined;
      const snapshot=join(f.root,"factor-snapshot.sqlite3");await f.run(()=>f.store.backup(snapshot));
      await f.runtime.recoverLocal({principalId:f.human.principalId,newPassword:"fixture-factor-revoked-1",actor:"local-cli",factors:"reset"});
      await closeStrictProof(f);closed=true;copyFileSync(snapshot,f.path);
      expect(()=>new SqliteStateStore(f.path)).toThrow(/security_fence/);
      const paths=resolveAppPaths(f.root),status=maintainSecurityFence(paths,{action:"inspect"});
      expect(maintainSecurityFence(paths,{action:"resume",expect:status.preflight,mode:"token"})).toMatchObject({trusted:true,quarantined:true});
      // A resumed database needs the explicit upgrade before an ordinary opening.
      await upgradeFixture(f.path);
      current=new SqliteStateStore(f.path);runtime=(await loadProof(current,undefined,undefined,factorOptions())).runtime;
      const old=new Browser({runtime});expect((await old.signIn()).status).toBe(401);expect(await runtime.resolve(new Headers({cookie:b.cookieHeader()}))).toBeNull();
      if(totp)expect((await old.post("/two-factor/verify-totp",{code:totp.authenticator.code()},{cookie:pending!.cookieHeader()})).status).toBeGreaterThanOrEqual(400);
      if(key)expect((await old.post("/passkey/verify-authentication",{response:key.assert(options!)})).status).toBeGreaterThanOrEqual(400);
      await runtime.recoverLocal({principalId:f.human.principalId,newPassword:"fixture-factor-resumed-2",actor:"local-cli"});
      const fresh=new Browser({runtime});expect((await fresh.signIn("fixture-factor-resumed-2")).status).toBe(200);expect((await fresh.resolve())?.principalId).toBe(f.human.principalId);
      expect(readCommitted(f.path,db=>db.prepare("SELECT count(*) n FROM authentication_ba_passkey").get())).toEqual({n:0});
      expect(readCommitted(f.path,db=>db.prepare("SELECT count(*) n FROM authentication_ba_two_factor").get())).toEqual({n:0});
    } finally {await runtime?.dispose();await current?.closeAfterDrain();if(!closed)await closeStrictProof(f);}
  });
  it.each(["password","logout","disable","grant","machine","mode"])("snapshot, %s revocation, raw rollback, protected resume and same-human password recovery",async edge=>{
    const f=await fixture();let current=f.open();
    const runtime=await current.recover(), browser=new Client(runtime,ip());expect((await browser.signIn("fixture-restored-password-2")).status).toBe(200);
    const cookie=browser.cookieHeader(), snapshot=join(f.root,"snapshot.sqlite3");
    // Synthetic schema-58 accounts: a second human (account.create) and an agent with a token and a legacy Knowledge grant.
    const human={id:await current.store.admission.run(()=>seedHuman(current.store))};
    const machine=seedAgentWithToken(current.store,"restore fixture"), agent={id:machine.agentId};
    const project=seedKnowledgeProject(current.store,"Restore fixture");
    seedAgentKnowledgeGrant(current.store,agent.id,project.id,["knowledge:read"]);
    await current.store.backup(snapshot);
    if(edge==="password")await current.recover("fixture-revoked-password-3","reset");
    if(edge==="logout")expect((await browser.call("/sign-out",{body:{}})).status).toBe(200);
    if(edge==="disable")await current.store.admission.run(()=>disableSeededAccount(current.store,human.id));
    if(edge==="grant")revokeAgentKnowledgeGrant(current.store,agent.id,project.id);
    if(edge==="machine")storedCredentials(current.store).revokeCredential(machine.credential.id,new Date().toISOString(),"local-cli");
    if(edge==="mode")await current.store.admission.run(()=>new AuthenticationService(current.store).setMode("open","local-cli"));
    await current.close();copyFileSync(snapshot,f.paths.databasePath);
    expect(()=>f.open()).toThrow(/security_fence/);
    const preflight=maintainSecurityFence(f.paths,{action:"inspect"});
    // The protected resume selects better-auth explicitly: the same-human recovery below is account.recover, which acts only in that mode.
    const result=maintainSecurityFence(f.paths,{action:"resume",expect:preflight.preflight,mode:"better-auth"});expect(result).toMatchObject({trusted:true,quarantined:true});
    expect(readCommitted(f.paths.databasePath,db=>db.prepare("SELECT id,kind,status FROM remote_principals WHERE id=? OR kind='owner'").all(f.principalId))).toEqual([{id:f.principalId,kind:"human",status:"active"}]);
    expect(readCommitted(f.paths.databasePath,db=>db.prepare("SELECT password FROM authentication_ba_account").all())).toEqual([{password:null}]);
    expect(readCommitted(f.paths.databasePath,db=>db.prepare("SELECT json_extract(value_json,'$.mode') mode FROM controller_settings WHERE key='authentication'").get())).toEqual({mode:"better-auth"});
    // A resumed database needs the explicit upgrade before an ordinary opening.
    await upgradeFixture(f.paths.databasePath);
    current=f.open();try{
      // This is the actual P1 lifetime and P3a protected recovery, after the durable receipt.
      expect(storedCredentials(current.store).getCredentialForAuthentication(machine.credential.id)?.status).toBe("revoked");
      expect(knowledgeAuthority(current.store).getKnowledgeProjectGrant(agent.id,project.id)?.revokedAt).not.toBeNull();
      const recovered=await current.recover("fixture-post-restore-password-4"), old=new Client(recovered,ip());
      expect(await recovered.resolve(new Headers({cookie}))).toBeNull();
      expect((await old.signIn(HUMAN_PASSWORD)).status).toBe(401);
      expect((await old.signIn("fixture-restored-password-2")).status).toBe(401);
      const fresh=new Client(recovered,ip());expect((await fresh.signIn("fixture-post-restore-password-4")).status).toBe(200);
      expect((await fresh.resolve())?.principalId).toBe(f.principalId);
      const grants=readCommitted(f.paths.databasePath,db=>db.prepare("SELECT * FROM runtime_human_memberships WHERE revoked_at IS NULL").all());expect(grants).toEqual([]);
      expect(readFileSync(join(f.paths.dataDirectory,"authentication-provider.json"),"utf8")).not.toContain("fixture-restored-password");
    }finally{await current.close();}
  });
});
