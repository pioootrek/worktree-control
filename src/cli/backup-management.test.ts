import { unmanagedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, expect, it } from "vitest";
import { acquireControllerLock } from "@/server/controller-lock";
import { AuthenticationService } from "@/server/modules/authentication";
import { IdentityService } from "@/server/modules/identity";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import { resolveAppPaths } from "@/server/paths";
import { SqliteStateStore } from "@/server/sqlite-store";
import { runAuthCommand } from "./auth-management";
import { runBackupCommand } from "./backup-management";
import { OWNER_CREDENTIAL_REQUIRED } from "./credentials";
import { runUpgradeCommand } from "./upgrade";
const roots:string[]=[]; afterEach(()=>roots.splice(0).forEach(root=>rmSync(root,{recursive:true,force:true})));
it("creates and restores a controller backup through the offline owner CLI seam",async()=>{
  const root=mkdtempSync(join(tmpdir(),"backup-cli-")); roots.push(root); const paths=resolveAppPaths(join(root,"data"),join(root,"state"));
  const store=new SqliteStateStore(paths.databasePath); store.addProject({name:"Kept",repositoryPath:join(root,"repo"),port:4567,executable:"pnpm",args:["dev"]}); store.close();
  const backup=join(root,"backup"); await runBackupCommand(["create",backup],paths,"test",()=>{});
  const changed=new SqliteStateStore(paths.databasePath); changed.removeProject(changed.listProjects()[0]!.id,"test"); changed.close();
  await runBackupCommand(["restore",backup],paths,"test",()=>{});
  expect(()=>new SqliteStateStore(paths.databasePath)).toThrow(/security_fence_recovery_required/);
  const lines:string[]=[];
  await runAuthCommand(["fence","inspect"],paths,{write:line=>lines.push(line)});
  const status=JSON.parse(lines.pop()!) as {trusted:boolean;preflight:string};expect(status.trusted).toBe(false);
  await runAuthCommand(["fence","resume","--expect",status.preflight,"--mode","token"],paths,{write:line=>lines.push(line)});
  expect(JSON.parse(lines.pop()!)).toMatchObject({trusted:true,quarantined:true,nextStep:"upgrade inspect"});
  // After a restore: resume, then the explicit upgrade, before any ordinary opening.
  expect(()=>new SqliteStateStore(paths.databasePath)).toThrowError(expect.objectContaining({code:"upgrade_required"}));
  await runUpgradeCommand(["upgrade","inspect"],paths,line=>lines.push(line),{applicationVersion:"test"});
  const inspection=JSON.parse(lines.pop()!) as {state:string;planHash:string};expect(inspection.state).toBe("upgrade_needed");
  await runUpgradeCommand(["upgrade","apply","--expect",inspection.planHash,"--backup-dir",join(root,"maintenance")],paths,line=>lines.push(line),{applicationVersion:"test"});
  expect(JSON.parse(lines.pop()!)).toMatchObject({state:"current",planHash:inspection.planHash});
  const restored=new SqliteStateStore(paths.databasePath); expect(restored.listProjects()[0]?.name).toBe("Kept"); restored.close();
});
it("exports and imports a logical project in open mode without token variables and requires a credential in token mode",async()=>{
  const root=mkdtempSync(join(tmpdir(),"backup-cli-open-")); roots.push(root);
  const source=resolveAppPaths(join(root,"source"),join(root,"source-state")),target=resolveAppPaths(join(root,"target"),join(root,"target-state"));
  let token="";
  for(const paths of [source,target]){ const lines:string[]=[]; await runAuthCommand(["token","generate"],paths,{write:line=>lines.push(line)}); if(paths===source) token=(JSON.parse(lines[0]!) as {token:string}).token; await runAuthCommand(["mode","set","open"],paths,{write:()=>{}}); }
  const store=new SqliteStateStore(source.databasePath); let projectId:string;
  try { const authentication=new AuthenticationService(store),identity=new IdentityService(store,undefined,undefined,undefined,authentication),anonymous=authentication.anonymousInstallation()!;
    projectId=identity.createKnowledgeProject({name:"Open project"},anonymous).id;
    new LegacyKnowledgeContentService(store,identity).createTask(projectId,{title:"Anonymous",description:"Open mode"},{idempotencyKey:"open"},anonymous);
  } finally { store.close(); }
  const exported=join(root,"export"),lines:string[]=[];
  const lock=acquireControllerLock(source.controllerLockPath);
  try { await expect(runBackupCommand(["export-project",projectId,exported],source,"test",()=>{},{})).rejects.toThrow("already running"); } finally { lock.release(); }
  await runBackupCommand(["export-project",projectId,exported],source,"test",line=>lines.push(line),{});
  expect(JSON.parse(lines[0]!)).toMatchObject({projectId});
  await runBackupCommand(["import-project",exported],target,"test",()=>{},{});
  const database=unmanagedFixtureDatabase(target.databasePath,{readonly:true});
  expect(database.prepare("SELECT principal_id, authentication_method FROM knowledge_history WHERE project_id = ? AND record_kind = 'task'").all(projectId))
    .toEqual([{principal_id:"installation",authentication_method:"none"}]);
  database.close();

  await runAuthCommand(["mode","set","token"],source,{write:()=>{}});
  await expect(runBackupCommand(["export-project",projectId,join(root,"missing")],source,"test",()=>{},{})).rejects.toThrow(new Error(OWNER_CREDENTIAL_REQUIRED));
  await expect(runBackupCommand(["export-project",projectId,join(root,"invalid")],source,"test",()=>{},{WORKTREE_CONTROL_TOKEN:`${token}0`})).rejects.toThrow("Nieprawidłowe lub nieaktywne");
  await runBackupCommand(["export-project",projectId,join(root,"token")],source,"test",()=>{},{WORKTREE_CONTROL_TOKEN:token});
});
