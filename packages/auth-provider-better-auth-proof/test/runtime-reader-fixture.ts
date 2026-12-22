import { randomUUID } from "node:crypto";
import { TestJobManager } from "@/server/test-job-manager";
import { nullLogWriter } from "@/server/log-writer";
import type { ProjectTestCommandResolver } from "@/server/test-command";
import { createServer } from "node:http";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { expect, vi } from "vitest";
import { ControlService } from "@/server/control-service";
import { createControllerAuthentication } from "@/server/bootstrap/authentication";
import { listenAdminSocket } from "@/server/admin-socket";
import { acquireControllerLock } from "@/server/controller-lock";
import { SqliteStateStore } from "@/server/sqlite-store";
import { AuthenticationService, loadAuthenticationProvider, type AuthenticationProviderRuntime } from "@/server/modules/authentication";
import { IdentityService, type ProviderSessionActor } from "@/server/modules/identity";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import type { GitWorktreeReader } from "@/server/git-worktrees";
import type { ProcessManager } from "@/server/process-manager";
import type { Worktree } from "@/shared/contracts";
import { cliFixture } from "./cli-provider-fixture";
import { BrowserClient } from "./browser-authentication-fixture";
import { ORIGIN, HUMAN_EMAIL, HUMAN_PASSWORD, PROVIDER_ENTRY, readCommitted } from "./fixture";
import { disableSeededAccount, seedAgentKnowledgeGrant, seedAgentWithToken, seedHuman, seedHumanKnowledge, seedScopedRuntimeAgent } from "./account-seeds";
import { legacyMemberships } from "./legacy-memberships";

/** An existing human account with a Knowledge membership, predating provider enrollment. */
export const EXISTING_HUMAN = "69849424-2aba-4fdd-b4fa-a394a77a193c";
export const SECRET = "sentinel-foreign-lease-env-command-log";
let peers = 1;
export async function runtimeReaderFixture(options: { verification?: boolean; configuration?: boolean } = {}) {
  const files = cliFixture(), lock = acquireControllerLock(files.paths.controllerLockPath), store = new SqliteStateStore(files.paths.databasePath);
  const repoA = options.verification ? join(files.root,"a") : "/code/a", repoB = options.verification ? join(files.root,"b") : "/code/b";
  if (options.verification) { mkdirSync(repoA); mkdirSync(repoB); }
  // The installation token and the token mode the controller boots in, selected offline under the controller lock first.
  const setup = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
  const installationToken = setup.generateToken("fixture").token; setup.setMode("token", "fixture");
  // Synthetic schema-58 accounts (no owner exists): the existing human, a second human and machine callers. The offline
  // identity reads the persisted token mode from that authority, as an offline invocation under the lock does, so the
  // agent seeds name it as their verifier (account-seeds.ts `SeedVerifier`): token mode refuses an agent token with
  // the plain verifier an account token carries (OPEN-19).
  const oldIdentity = new IdentityService(store, undefined, undefined, undefined, setup, store);
  seedHuman(store, EXISTING_HUMAN);
  const principal = { id: seedHuman(store) };
  const a = store.addProject({ name: "Runtime A", repositoryPath: repoA, port: 3721, executable: "node", args: [SECRET] });
  const b = store.addProject({ name: "Runtime B", repositoryPath: repoB, port: 3722, executable: "node", args: [SECRET] });
  store.updateProjectEnvironment(a.id, { SECRET }, "fixture");
  // Same text ID in different namespaces. Neither membership nor a link grants the other.
  store.saveKnowledgeProject({ id: a.id, name: "Knowledge A", status: "active", revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "fixture");
  seedHumanKnowledge(store, EXISTING_HUMAN, a.id, ["knowledge:read", "knowledge:write"]);
  // Prior authored history comes from an agent bearer with a legacy Knowledge grant: the unscoped legacy bearer caller.
  const author = seedAgentWithToken(store, "history author", null, oldIdentity);
  seedAgentKnowledgeGrant(store, author.agentId, a.id, ["knowledge:read", "knowledge:write"]);
  const oldBearer = oldIdentity.authenticateBearer(author.token);
  // Its one history row is a legacy project status write as the released builds wrote it (the test-only legacy content
  // fixture; D3-3b retired the envelope): a restore of the active project at revision 1, which leaves it active at revision 2.
  new LegacyKnowledgeContentService(store, oldIdentity).restoreProject(a.id, 1, { idempotencyKey: "old" }, oldBearer);
  // A scoped runtime agent with an unchanged lease. No caller can issue one since D3-1a, so its delegation and
  // credential are synthetic rows sponsored by the existing human, which the runtime policy accepts.
  const scoped = seedScopedRuntimeAgent(store, a.id, ["projects:read", "claims:manage", "tests:run"], EXISTING_HUMAN, "unchanged agent", null, oldIdentity);
  const agent = { id: scoped.agentId }, oldAgentActor = oldIdentity.authenticateBearer(scoped.token);
  // Its live claim on A: a coordination-session claim through the store's claim slot writer (schema 61 retired the
  // legacy reservation writers; D3-4/D3-5). The holder is a synthetic session of that agent's credential, so no legacy
  // owner, lease token or provider session of this fixture is its holder, and its reason is never released.
  const foreignHolder = Object.freeze({ id: randomUUID(), generation: 1,
    binding: Object.freeze({ kind: "credential" as const, path: "agent_token" as const, credentialId: oldAgentActor.credentialId!, generation: 1 }) });
  const foreignClaim = store.claimSlots().acquire({ registrationId: a.id, claimId: randomUUID(), worktreePath: repoA, reason: SECRET,
    holder: foreignHolder, ttlMs: 3_600_000, now: Date.now() });
  if (foreignClaim.outcome !== "acquired") throw new Error(`Fixture claim refused: ${foreignClaim.outcome}`);
  /**
   * A live coordination-session claim on `registrationId` through the same slot writer, for a holder of `kind`: an
   * agent credential, the local operator or a provider (human) session. All are synthetic sessions; the legacy surfaces
   * under test can present none of them, so the claim protects the registration from each of them alike. Its claim ID.
   */
  const sessionClaim = (kind: "agent" | "operator" | "human" = "human", registrationId: string = a.id, worktreePath: string = repoA) => {
    const binding = kind === "operator"
      ? { kind: "local_operator" as const, installationId: "f".repeat(64), actor: "operator" as const, via: "unix" as const, mode: "token" as const, policyGeneration: 0 }
      : { kind: "credential" as const, path: kind === "agent" ? "agent_token" as const : "provider_session" as const, credentialId: randomUUID(), generation: 1 };
    const acquired = store.claimSlots().acquire({ registrationId, claimId: randomUUID(), worktreePath, reason: SECRET,
      holder: { id: randomUUID(), generation: 1, binding }, ttlMs: 3_600_000, now: Date.now() });
    if (acquired.outcome !== "acquired") throw new Error(`Fixture claim refused: ${acquired.outcome}`);
    return acquired.claim.claimId;
  };
  /** Force-releases one live claim by its ID as the human break-glass would. */
  const releaseClaim = (claimId: string, registrationId: string = a.id) => {
    const released = store.claimSlots().forceRelease({ registrationId, claimId, now: Date.now(), by: "fixture" });
    if (released.outcome !== "released") throw new Error(`Fixture release refused: ${released.outcome}`);
  };
  /** Force-releases the foreign claim as a human break-glass would, leaving registration A unclaimed. */
  const releaseForeignClaim = () => releaseClaim(foreignClaim.claim.claimId);
  const authentication = new AuthenticationService(store); store.requireAdmission();
  let runtime: AuthenticationProviderRuntime | undefined;
  const load = vi.fn(async (input: Parameters<typeof loadAuthenticationProvider>[0]) => { runtime = await loadAuthenticationProvider(input); return runtime; });
  const composition = createControllerAuthentication({ store, dataDirectory: files.paths.dataDirectory, authentication, actor: "local-admin", loadProvider: load });
  // The controller identity rechecks an agent only after it verified that token itself: the actors the offline identity
  // verified confer nothing here. Each token is then presented once to the controller identity under admission; the
  // actors keep the same principal and credential, so the bound lease, grant and history are unchanged.
  const { legacyBearer, agentActor } = await store.admission.run(() => {
    for (const retained of [oldBearer, oldAgentActor]) {
      expect(() => composition.identity.describeIdentity(retained)).toThrow(expect.objectContaining({ code: "invalid_credential" }));
    }
    return { legacyBearer: composition.identity.authenticateBearer(author.token), agentActor: composition.identity.authenticateBearer(scoped.token) };
  });
  expect([legacyBearer, agentActor]).toEqual([oldBearer, oldAgentActor]);
  const hooks: { observe?(stage: string): Promise<void>; resolve?(): void; git?(): Promise<void>; beforeSpawn?(): Promise<void>; afterSpawn?(): Promise<void>; stop?(): Promise<void> } = {};
  const discovered: Worktree = { path: "/code/a", head: "a".repeat(40), shortHead: "aaaaaaa", branch: "main", detached: false, locked: false, prunable: false, dirty: false, statusError: SECRET };
  const observation = () => ({observedAt:new Date().toISOString(),head:"a".repeat(40),branch:"main",dirty:false,statusDigest:"empty",statusEntries:0,complete:true,errorCode:null});
  const git = { ...(options.verification ? {observe:vi.fn(async () => {await hooks.observe?.("source");return observation();})} : {}), list: vi.fn(async (path: string) => { await hooks.git?.(); return [{ ...discovered, path }]; }) } as unknown as GitWorktreeReader;
  const states = new Map<string, {phase:"stopped"|"running"|"starting"|"stopping"|"failed";worktreePath:string|null;startedAt:string|null;pid:number|null}>();
  const state = (id: string) => states.get(id) ?? {phase:"stopped" as const, worktreePath:null,startedAt:null,pid:null};
  const start = vi.fn(async (project: {id:string}, path: string, verify?: () => void) => {
    await store.admission.idle(async () => { await hooks.beforeSpawn?.(); });
    await store.admission.run(() => { verify?.(); states.set(project.id, {phase:"running",worktreePath:path,startedAt:new Date().toISOString(),pid:12345}); });
    await store.admission.idle(async () => { await hooks.afterSpawn?.(); });
  });
  const stop = vi.fn(async (id: string) => {
    await store.admission.idle(async () => { await hooks.stop?.(); });
    states.set(id, {phase:"stopped",worktreePath:null,startedAt:null,pid:null});
  });
  const processes = { snapshot: (id: string) => ({ ...state(id), logs: [SECRET], error: SECRET, failure:null }), start, stop,
    statusSummary: (id: string) => ({...state(id),failureCode:null,ownsProcess:state(id).pid!==null}) } as unknown as ProcessManager;
  const commands = { resolve: vi.fn(() => ({executable:"node",args:["finite-process-double"],tls:{mode:"off",keyPath:null,certPath:null,caPath:null}})) };
  let delay = 0;
  const marker = join(files.root,"spawned");
  const preset = {id:"node:test",name:"test",adapter:"node" as const,timeoutMs:5000};
  const testCommands = { discover: vi.fn(() => [preset]), resolve: vi.fn((path:string) => {
    hooks.resolve?.(); return {preset,executable:process.execPath,cwd:path,args:["-e",`require('fs').appendFileSync(${JSON.stringify(marker)},'spawn\\n');console.log('${SECRET}');setTimeout(()=>{},${delay})`]};
  }) };
  const manager = options.verification ? await store.admission.run(() => new TestJobManager(store,nullLogWriter)) : undefined;
  const service = new ControlService(store, git, processes, undefined, commands as never, undefined, undefined,
    (options.verification || options.configuration) ? testCommands as unknown as ProjectTestCommandResolver : undefined, manager, undefined, undefined, undefined, composition.identity);

  const admin = await listenAdminSocket(files.paths.adminSocketPath, body => composition.execute(body));
  const entry = join(files.root, "runtime-provider.mjs"); writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(PROVIDER_ENTRY)};`, { mode: 0o600 });
  await composition.execute({ command: "auth-provider", action: "configure", input: { module: entry, origin: ORIGIN, signingSecret: { kind: "generate" } } });
  const peer = `198.19.1.${peers++}`;
  // One binding: the composition returns its one adapter only for these same references, so `prepare` before and
  // after `listen` reaches the same adapter, runtime and pinned configuration. No cookie runtime read route is bound:
  // human project reads are the shared project.* operations since D3-1e (provider-project-reads.test.ts); the
  // ControlService scoped reads stay reachable directly, inside admission, for the deferred membership APIs.
  const binding = Object.freeze({ origin: ORIGIN, ...(options.verification ? {verification:service} : {}), ...(options.configuration ? {configuration:service} : {}), trustedFixturePeer: peer });
  const prepare = () => composition.prepareBrowserAuthentication(binding);
  let http: ReturnType<typeof createServer> | undefined;
  const listen = async () => {
    const adapter = await prepare();
    http = createServer((request, response) => { void adapter.handle(request, response); });
    const socket = join(files.root, "runtime-reader.sock"); await new Promise<void>(resolve => http!.listen(socket, resolve));
    return { existing: new BrowserClient(socket), human: new BrowserClient(socket), adapter };
  };
  /*
   * Test-only sign-in setup and recovery (D3-1d). The retired `auth-provider enroll` and `recover` actions are refused
   * on the CLI, the socket and the composition, and account.enroll and account.recover need better-auth, which this
   * token-mode fixture deliberately keeps unselected: neither is used to fake success here, and nothing is added to the
   * product. These helpers reach the provider runtime of THIS composition's one lifetime instead: `prepare` runs its
   * guarded `providerRuntime.get` of the pinned configuration (the one `load`), the same runtime that issues, retains and
   * invalidates every session the tests hold. Its low-level protected `provisionLocal` and `recoverLocal` check the real
   * account state (an active human, its mapping and linkedAt) and commit in the guarded borrow, whose `assertAvailable`
   * fences maintenance and changed configuration, as the retired application's call of the same methods did. The
   * supported status action proves the token mode, the valid unchanged configuration and the enrollment around each
   * change; the committed rows prove the mapping, the revoked sessions and, for `factors: "reset"`, the real reset.
   */
  const FIXTURE_ACTOR = "runtime-reader-fixture";
  type ProviderStatus = { principal?: { id: string; kind: string; status: string; enrollment: "active" | "revoked" | "absent" } };
  const status = (principalId: string) => composition.execute({ command: "auth-provider", action: "status", principalId }) as Promise<ProviderStatus>;
  const committed = <T>(statement: string, principalId: string) => readCommitted(files.paths.databasePath, db => db.prepare(statement).all(principalId) as T[]);
  const sessionsOf = (principalId: string) => committed<{ n: number }>("SELECT count(*) n FROM authentication_ba_session s JOIN authentication_provider_subjects m ON m.subject=s.userId WHERE m.principal_id=?", principalId)[0]!.n;
  const provider = async (principalId: string, enrollment: "absent" | "active") => {
    expect(await status(principalId)).toMatchObject({ configuration: "valid", activeMode: "token", configuredMode: "token", modeRestartRequired: false,
      configurationRestartRequired: false, principal: { id: principalId, kind: "human", status: "active", enrollment } });
    await prepare();
    expect(load).toHaveBeenCalledOnce(); expect(runtime!.disposed).toBe(false);
    return runtime!;
  };
  /** Enrolls one active human with no provider history on this lifetime's runtime; it issues no session. */
  const provision = async (principalId: string, email: string, name: string, password = HUMAN_PASSWORD) => {
    const { subject } = await (await provider(principalId, "absent")).provisionLocal({ principalId, email, name, password, actor: FIXTURE_ACTOR });
    expect(committed("SELECT subject,status FROM authentication_provider_subjects WHERE principal_id=?", principalId)).toEqual([{ subject, status: "active" }]);
    expect(sessionsOf(principalId)).toBe(0);
    expect(await status(principalId)).toMatchObject({ principal: { id: principalId, enrollment: "active" } });
    return subject;
  };
  /**
   * Replaces the password of one enrolled, signed-in human on this lifetime's runtime, which revokes all of its sessions
   * there; `factors: "reset"` also runs the real factor reset (these humans hold no TOTP or passkey, so nothing is removed).
   */
  const recover = async (principalId: string, newPassword: string, factors?: "reset") => {
    const current = await provider(principalId, "active"), mapping = committed("SELECT subject,linked_at,status FROM authentication_provider_subjects WHERE principal_id=?", principalId);
    expect(sessionsOf(principalId)).toBeGreaterThan(0);
    if (factors) expect(current.supportsLocalFactorReset).toBe(true);
    const outcome = await current.recoverLocal({ principalId, newPassword, actor: FIXTURE_ACTOR, ...(factors ? { factors } : {}) });
    if (factors) expect(outcome).toEqual({ totp: false, passkeys: 0 }); else expect(outcome).toBeUndefined();
    expect(sessionsOf(principalId)).toBe(0);
    expect(committed("SELECT subject,linked_at,status FROM authentication_provider_subjects WHERE principal_id=?", principalId)).toEqual(mapping);
    expect(await status(principalId)).toMatchObject({ principal: { id: principalId, enrollment: "active" } });
    return outcome;
  };
  const enroll = async () => {
    await provision(EXISTING_HUMAN, HUMAN_EMAIL, "Existing human");
    await provision(principal.id, "runtime-human@fixture.invalid", "Human");
  };
  // The deferred human runtime membership through the store's own CAS writer in one admitted phase of the store
  // owner's admission (legacy-memberships.ts); the provider runtime-access actions that wrote it are retired (D3-1b).
  const legacy = legacyMemberships(store);
  const set = (principalId: string, projectId = a.id, expectedRevision = 0) => legacy.runtime.set({ principalId, scope: { kind: "runtime-project", id: projectId }, role: "reader", permissions: ["projects:read"], expectedRevision });
  const revoke = (principalId: string, expectedRevision = 1) => legacy.runtime.revoke({ principalId, scope: { kind: "runtime-project", id: a.id }, expectedRevision });
  const core = <T>(operation: () => T | Promise<T>) => store.admission.run(operation);
  /**
   * Disables one enrolled, signed-in human through the account.disable writer in an admitted core phase, as the
   * trusted operator would (D3-1a). The retired `auth provider human disable` writer is refused, and the live
   * operator's account operations are not enabled in this fixture's token mode. The writer revokes the account,
   * its tokens and every provider session of its subjects; this asserts it actually did.
   */
  const disable = async (principalId: string) => {
    const outcome = await core(() => disableSeededAccount(store, principalId));
    expect(outcome).toMatchObject({ kind: "human", changed: true, revokedTokens: 0, sessionsRemaining: false });
    expect(outcome.reclaimedSessions).toBeGreaterThan(0);
    return outcome;
  };
  const actor = async (client: BrowserClient): Promise<ProviderSessionActor> => {
    const result = await runtime!.authenticate(new Headers({ cookie: client.cookie })); if (!result) throw new Error("Missing fixture actor"); return result;
  };
  const sql = async (statement: string, parameters: unknown[] = []) => {
    const storage = store.authenticationProviderStorage(), connection = storage.createProviderConnection();
    try { await storage.borrow(async () => { connection.prepare(statement).run(parameters as never); }); } finally { connection.close(); }
  };
  let detached = false;
  const detach = async () => {
    if (detached) return;
    detached = true;
    await new Promise<void>((resolve, reject) => http ? http.close(error => error ? reject(error) : resolve()) : resolve());
    await manager?.shutdown(); await admin.close(); await composition.dispose(); await store.closeAfterDrain(); lock.release();
  };
  const close = async () => { await detach(); files.remove(); };
  return { ...files, store, composition, service, load, a, b, human: principal.id, legacyBearer, agentActor, foreignClaim: foreignClaim.claim, releaseForeignClaim, sessionClaim, releaseClaim,
    installationToken, states, hooks, git, start, stop, commands, manager, testCommands, marker, observation, setDelay:(ms:number)=>{delay=ms;}, core, disable, enroll, provision, recover, listen, legacy, set, revoke, actor, sql, runtime: () => runtime!, detach, close };
}
