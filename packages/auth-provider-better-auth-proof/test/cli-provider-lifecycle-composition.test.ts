import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerAuthentication, CONTROLLER_AUTHENTICATION_POLICY } from "@/server/bootstrap/authentication";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { buildOfflineOperationsRuntime } from "@/server/bootstrap/offline-operations-runtime";
import { createControllerShutdown } from "@/server/bootstrap/controller-shutdown";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { acquireControllerLock } from "@/server/controller-lock";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import type { ControlService } from "@/server/control-service";
import type { DirectoryBrowser } from "@/server/directory-browser";
import { EventStream } from "@/server/events";
import { createControllerServer } from "@/server/http-server";
import { AuthenticationService, loadAuthenticationProvider, type AuthenticationProviderRuntime } from "@/server/modules/authentication";
import { IdentityService, OPERATOR_PRINCIPAL_ID, type ProviderSessionActor } from "@/server/modules/identity";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import { cliFixture } from "./cli-provider-fixture";
import { BrowserClient, refusedWith, trustFixturePeer } from "./browser-authentication-fixture";
import { lifetimeOperations } from "./isolated-browser-composition";
import { providerAuthority, RETIRED_KNOWLEDGE_ROUTE } from "./legacy-knowledge-probes";
import { ORIGIN, HUMAN_EMAIL, HUMAN_PASSWORD, PROVIDER_ENTRY, count, readCommitted } from "./fixture";
import { gate } from "./strict-fixture";
import type { ProofFaultInjection } from "../src/index";
import { disableSeededAccount, seedAgentKnowledgeGrant, seedAgentWithToken, seedHuman, seedHumanKnowledge, seedKnowledgeProject, seedProjectRole } from "./account-seeds";

const EXISTING_HUMAN = "69849424-2aba-4fdd-b4fa-a394a77a193c";
let peerSequence = 1;
const enrollment = { email: HUMAN_EMAIL, name: "Existing human", password: HUMAN_PASSWORD };
afterEach(() => vi.restoreAllMocks());

/**
 * The controller lifetime under test starts in better-auth with nothing
 * enrolled (D3-1d): the existing data, an installation in token mode, then
 * the operator's offline provider configuration and the selection of
 * better-auth, all under the controller lock and closed again. Every
 * enrollment and recovery afterwards is the operator's `account.enroll` or
 * `account.recover` through the shared runner over this lifetime's
 * `accountProviderPort()` (`operator`). Without `configure`, the protected
 * configuration file is removed again after the selection, so the lifetime
 * starts with none.
 */
async function compositionFixture(options: { beforeLoad?(): Promise<void>; afterLoad?(): Promise<void>; faults?: ProofFaultInjection; configure?: boolean } = {}) {
  const files = cliFixture(), peer = `198.18.2.${peerSequence++}`;
  // An existing human account and its Knowledge membership, and history authored by an agent bearer, predate provider
  // enrollment. Synthetic schema-58 seeds: no owner exists.
  const seeded = await files.offline(store => {
    const existingIdentity = new IdentityService(store);
    seedHuman(store, EXISTING_HUMAN);
    const project = seedKnowledgeProject(store, "Existing project");
    seedHumanKnowledge(store, EXISTING_HUMAN, project.id, ["knowledge:read", "knowledge:write"]);
    // The human manages the project (project:manage) only through the maintainer role the role writer grants.
    seedProjectRole(store, EXISTING_HUMAN, project.id, "maintainer");
    const author = seedAgentWithToken(store, "history author"), legacyBearer = existingIdentity.authenticateBearer(author.token);
    seedAgentKnowledgeGrant(store, author.agentId, project.id, ["knowledge:read", "knowledge:write"]);
    // The history row is a legacy project status write by the agent bearer, as the released builds wrote it (the
    // test-only legacy content fixture; D3-3b retired the envelope): a restore of the active project at revision 1,
    // which leaves it active at revision 2.
    new LegacyKnowledgeContentService(store, existingIdentity).restoreProject(project.id, 1, { idempotencyKey: "before-provider" }, legacyBearer);
    const setup = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
    const token = setup.generateToken("fixture").token; setup.setMode("token", "fixture");
    return { project, legacyBearer, token };
  });
  const { project, legacyBearer, token } = seeded;
  await files.configure(); await files.enableAccounts();
  if (options.configure === false) rmSync(join(files.paths.dataDirectory, "authentication-provider.json"));
  const lock = acquireControllerLock(files.paths.controllerLockPath), store = new SqliteStateStore(files.paths.databasePath);
  const authentication = new AuthenticationService(store);
  store.requireAdmission();
  let runtime: AuthenticationProviderRuntime | undefined, maintenance = false;
  const releases: Array<() => void> = [];
  const load = vi.fn(async (input: Parameters<typeof loadAuthenticationProvider>[0]) => {
    await options.beforeLoad?.();
    runtime = await loadAuthenticationProvider({ ...input, options: { ...input.options, faultInjection: options.faults } as typeof input.options });
    await options.afterLoad?.();
    return runtime;
  });
  // The exact composition called by src/cli/index.ts, with the real loader and sole store.
  const composition = createControllerAuthentication({ store, dataDirectory: files.paths.dataDirectory, authentication,
    actor: "local-admin", maintenance: () => maintenance, loadProvider: load,
    holdLifetime: () => { const timer = setInterval(() => {}, 60_000); const release = () => clearInterval(timer); releases.push(release); return release; } });
  const run = <T>(operation: () => T | Promise<T>) => store.admission.run(operation);
  // The operations runtime as src/cli/index.ts composes it over THIS lifetime (its session authority, eligibility and
  // request budget, and the better-auth start snapshot); only the project mutation ports are the fixture's.
  let listening = false;
  const { operations, changes } = await lifetimeOperations({ store, activeMode: await run(() => authentication.mode()), lifetime: composition, listening: () => listening });
  /**
   * The trusted local operator's `account.enroll` or `account.recover`, as `account enroll|recover` runs it under the
   * held controller lock: the offline operations runtime over THIS lifetime's `accountProviderPort()` (its one load,
   * pinned configuration, guarded borrow and drain), its offline mint, then the shared runner. The result is the
   * runner's own: the receipt, or the public refusal.
   */
  const operator = async (operation: "account.enroll" | "account.recover", input: Record<string, unknown>) => {
    const operations = buildOfflineOperationsRuntime({ store, controllerLock: lock, activeMode: authentication.mode(), now: Date.now,
      logs: { controller() {} }, requestBudget: new AuthenticationRequestBudget(16, 4),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
      accountProvider: composition.accountProviderPort() });
    if (!operations.supported) throw new Error("The operator needs a supported authentication mode.");
    const minted = await operations.mintOffline({});
    if (!minted.ok) throw new Error(`Offline mint refused: ${JSON.stringify(minted.error)}`);
    const registered = operations.registry.get(operation);
    if (registered?.kind !== "mutation") throw new Error(`${operation} is not a registered mutation.`);
    return operations.runner.run(registered, minted.context, input);
  };
  const enroll = (accountId = EXISTING_HUMAN, input: Record<string, unknown> = enrollment) => operator("account.enroll", { accountId, ...input });
  const recover = (newPassword: string, accountId = EXISTING_HUMAN) => operator("account.recover", { accountId, newPassword });
  /** This account's receipt: exactly the account and a fresh revision. */
  const receipt = (accountId = EXISTING_HUMAN) => ({ ok: true, value: { accountId, revision: expect.stringMatching(/^[0-9a-f]{32}$/) } });
  const browser = () => composition.prepareBrowserAuthentication({ origin: ORIGIN });
  /**
   * The production controller server on a Unix socket: this lifetime's browser adapter for `/api/auth/*` and the
   * operations runtime above for `/api/operations/*`, behind the same cookie boundary the controller configures.
   */
  const listen = async () => {
    const socket = join(files.root, "composition.sock");
    const unixAdapter = await composition.prepareBrowserAuthentication({ origin: ORIGIN, trustedFixturePeer: peer });
    const service = { dashboard: () => { throw new Error("unconverted provider route reached installation authority"); } } as unknown as ControlService;
    const server = createControllerServer({ service, identity: composition.identity, authentication, admission: store.admission, browserAuthentication: unixAdapter,
      directoryBrowser: {} as DirectoryBrowser, events: new EventStream(store.admission),
      mcpStatus: () => ({ phase: "disabled" as const, endpoint: null, transport: "streamable-http" as const, network: "loopback" as const, authentication: "bearer" as const, activeSessions: 0 }),
      webRoot: files.root, host: "127.0.0.1", port: 0, accessToken: "fixture", maintenance: () => maintenance,
      operations, publicOrigin: ORIGIN, operationsCookieBoundary: { origin: ORIGIN, cookieBytes: CONTROLLER_AUTHENTICATION_POLICY.limits.cookieBytes } });
    // The adapter's explicit peer, also for the operations cookie route on this Unix listener (see `trustFixturePeer`).
    trustFixturePeer(server.server, peer);
    await new Promise<void>((resolve, reject) => { server.server.once("error", reject); server.server.listen(socket, resolve); });
    listening = true;
    return { client: new BrowserClient(socket), close: async () => { listening = false; await server.close(); } };
  };
  let entries = 0;
  const configure = async (origin = ORIGIN, kind: "generate" | "preserve" = "preserve", source = PROVIDER_ENTRY) => {
    const entry = join(files.root, `shared-provider-${++entries}.mjs`);
    writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(source)};`, { mode: 0o600 });
    return composition.execute({ command: "auth-provider", action: "configure", input: { module: entry, origin, signingSecret: { kind } } });
  };
  const activeRuntime = () => { if (!runtime) throw new Error("Provider is not loaded"); return runtime; };
  const stop = () => { maintenance = true; };
  const cleanup = async () => {
    await composition.dispose().catch(() => {});
    await store.closeAfterDrain(); lock.release(); releases.forEach(release => release()); files.remove();
  };
  return { ...files, configure, store, lock, legacyBearer, project, authentication, token, composition, operations, changes, load, run, operator, enroll, recover, receipt,
    browser, listen, activeRuntime, stop, cleanup };
}
type Fixture = Awaited<ReturnType<typeof compositionFixture>>;
/**
 * The human's project write after enrollment, the replacement of the retired legacy status write: `project.archive`
 * at the revision the seeded history left (2), on the operations cookie route.
 */
const archive = (client: BrowserClient, f: Fixture, key = "provider-composition", cookie = client.cookieHeader()) =>
  client.call("/api/operations/project.archive", { body: { projectId: f.project.id, expectedRevision: 2 }, headers: { "idempotency-key": key }, cookie });
const archived = (f: Fixture) => ({ project: { projectId: f.project.id, name: "Existing project", status: "archived", revision: 3 } });
/** The provider authority the write needs, decided by the lifetime's production identity, with no effect. */
const writeAuthority = (f: Fixture, actor: ProviderSessionActor) => providerAuthority(f.store.admission, f.composition.identity, actor, f.project.id);
const described = (f: Fixture, actor: ProviderSessionActor) => f.run(() => f.composition.identity.describeIdentity(actor));
const projectState = (f: Fixture) => f.run(() => { const project = f.store.getKnowledgeProject(f.project.id)!; return { status: project.status, revision: project.revision }; });
async function actor(f: Fixture, client: BrowserClient): Promise<ProviderSessionActor> {
  const result = await f.activeRuntime().authenticate(new Headers({ cookie: client.cookie }));
  expect(result).not.toBeNull(); return result!;
}

// Included by the existing managed node:test:auth-provider-cli preset.
describe("production shared provider composition", () => {
  it("enrolls the existing human without changing identity/grants/history, then login and recovery use the shared authority", async () => {
    const f = await compositionFixture(); let http: Awaited<ReturnType<Fixture["listen"]>> | undefined;
    try {
      const before = await f.run(() => ({ principal: f.store.getPrincipal(EXISTING_HUMAN), grants: f.store.listKnowledgeProjectGrants(EXISTING_HUMAN), credentials: f.store.listPrincipalCredentials(EXISTING_HUMAN) }));
      const history = readCommitted(f.paths.databasePath, db => db.prepare("SELECT * FROM knowledge_history").all());
      expect(history).toMatchObject([{ record_kind: "project", principal_id: f.legacyBearer.principalId }]);
      const mode = await f.run(() => f.authentication.status());
      const enrolled = await f.enroll(); expect(enrolled).toMatchObject(f.receipt());
      expect(await f.run(() => ({ principal: f.store.getPrincipal(EXISTING_HUMAN), grants: f.store.listKnowledgeProjectGrants(EXISTING_HUMAN), credentials: f.store.listPrincipalCredentials(EXISTING_HUMAN) }))).toEqual(before);
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT * FROM knowledge_history").all())).toEqual(history);
      expect(await f.run(() => f.store.listPrincipals("owner"))).toEqual([]);
      expect(await f.run(() => f.store.listPrincipals("human"))).toEqual([before.principal]);
      http = await f.listen(); expect(await http.client.login()).toMatchObject({ status: 200, body: { authenticated: true } });
      const retained = await actor(f, http.client);
      expect(await described(f, retained)).toMatchObject({ principal: before.principal, credential: null });
      await expect(f.run(() => f.composition.identity.requireOwnerSession(retained))).rejects.toMatchObject({ code: "owner_authentication_required" });
      // The retired cookie envelope answers the unknown-route refusal and changes nothing.
      expect(await http.client.call(RETIRED_KNOWLEDGE_ROUTE, { body: { operation: "archive_project", input: { projectId: f.project.id, expectedRevision: 2 } } }))
        .toMatchObject({ status: 401, body: { code: "invalid_credential" } });
      expect(await projectState(f)).toEqual({ status: "active", revision: 2 });
      expect(await archive(http.client, f)).toMatchObject({ status: 200, body: archived(f) });
      expect(await archive(http.client, f)).toMatchObject({ status: 200, body: archived(f) });
      expect(f.changes).toEqual([{ projectId: f.project.id, operationId: expect.any(String) }]);
      expect(await projectState(f)).toEqual({ status: "archived", revision: 3 });
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT principal_id FROM knowledge_history WHERE record_kind='project' ORDER BY rowid").pluck().all()))
        .toEqual([f.legacyBearer.principalId, EXISTING_HUMAN]);
      const recovered = await f.recover("replacement-owner-password-1"); expect(recovered).toMatchObject(f.receipt());
      await expect(writeAuthority(f, retained)).rejects.toMatchObject({ code: "invalid_credential" });
      expect(await archive(http.client, f, "after-recovery")).toMatchObject({ status: 401, body: refusedWith("unauthenticated", "invalid_credential") });
      expect(f.changes).toHaveLength(1);
      expect(await http.client.session()).toMatchObject({ status: 200, body: { authenticated: false } });
      expect(f.load).toHaveBeenCalledOnce();
      // Both changes are the operator's, under the lock, each with its own revision in its audit event.
      const revision = (result: typeof enrolled) => result.ok ? (result.value as { revision: string }).revision : null;
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT event_type,actor,json_extract(details_json,'$.revision') revision,json_extract(details_json,'$.authenticationMethod') method FROM controller_audit_events WHERE event_type IN ('authentication.provider.account_provisioned','authentication.provider.password_recovered') ORDER BY rowid").all()))
        .toEqual([{ event_type: "authentication.provider.account_provisioned", actor: OPERATOR_PRINCIPAL_ID, revision: revision(enrolled), method: "local_lock" },
          { event_type: "authentication.provider.password_recovered", actor: OPERATOR_PRINCIPAL_ID, revision: revision(recovered), method: "local_lock" }]);
      // Neither enrollment nor recovery selects a mode: the operator selected better-auth before this start.
      expect(await f.run(() => f.authentication.status())).toEqual(mode);
      expect(mode).toMatchObject({ activeMode: "better-auth", configuredMode: "better-auth", restartRequired: false });
      expect(await f.run(() => f.authentication.authenticateInstallation(f.token))).toBeNull();
    } finally { await http?.close(); await f.cleanup(); }
  });

  it("shares one load and guarded connection when enrollment and browser preparation contend", async () => {
    const entered = gate(), resume = gate(), f = await compositionFixture({ beforeLoad: async () => { entered.open(); await resume.opened; } });
    try {
      const enrollment = f.enroll(), prepared = f.browser();
      await entered.opened;
      expect(f.load).toHaveBeenCalledOnce();
      expect(await f.run(() => f.store.listPrincipals("human"))).toHaveLength(1);
      resume.open(); expect(await enrollment).toMatchObject(f.receipt()); const adapter = await prepared;
      expect(f.load.mock.calls[0]![0]).toMatchObject({ unreleasedSessions: CONTROLLER_AUTHENTICATION_POLICY.unreleasedSessions,
        sessionRows: CONTROLLER_AUTHENTICATION_POLICY.sessionRows, sessionReconcileBatch: CONTROLLER_AUTHENTICATION_POLICY.sessionReconcileBatch });
      expect(f.activeRuntime().issuanceBounded).toBe(true);
      expect(() => new SqliteStateStore(f.paths.databasePath)).toThrow();
      expect(await f.browser()).toBe(adapter); expect(f.load).toHaveBeenCalledOnce();
      // A different binding of the same lifetime is refused, not a second adapter.
      await expect(f.composition.prepareBrowserAuthentication({ origin: ORIGIN, trustedFixturePeer: "198.18.9.9" })).rejects.toMatchObject({ code: "configuration_invalid" });
    } finally { resume.open(); await f.cleanup(); }
  });

  it.each(["logout", "revoke", "expiry", "config-change", "disposal"] as const)("rejects retained actors after %s, including a fresh admitted operation after waiting", async reason => {
    const f = await compositionFixture(); let http: Awaited<ReturnType<Fixture["listen"]>> | undefined;
    const waiting = gate(), resume = gate();
    try {
      expect(await f.enroll()).toMatchObject(f.receipt()); http = await f.listen(); await http.client.authenticated(); const retained = await actor(f, http.client);
      const cookie = http.client.cookieHeader();
      // The write's authority decision in a fresh admitted operation after the wait, as the runner makes it before an effect.
      const afterWait = f.run(async () => {
        await f.store.admission.idle(async () => { waiting.open(); await resume.opened; });
        f.composition.identity.describeIdentity(retained);
        return f.composition.identity.authorizeKnowledge(retained, f.project.id, "knowledge:write", { allowArchived: true });
      }).catch(error => error);
      await waiting.opened;
      if (reason === "logout") expect((await http.client.call("/api/auth/sign-out", { body: {} })).status).toBe(200);
      if (reason === "revoke") await f.activeRuntime().revokeSubject({ principalId: EXISTING_HUMAN, actor: "test" });
      if (reason === "expiry") {
        const storage = f.store.authenticationProviderStorage(), connection = storage.createProviderConnection();
        try { await storage.borrow(async () => { connection.prepare('UPDATE authentication_ba_session SET "expiresAt"=?').run([new Date(Date.now() - 60_000).toISOString()]); }); }
        finally { connection.close(); }
      }
      if (reason === "config-change") await f.configure("https://changed.invalid", "preserve");
      if (reason === "disposal") await f.composition.dispose();
      resume.open(); expect(await afterWait).toMatchObject({ code: "invalid_credential" });
      await expect(writeAuthority(f, retained)).rejects.toMatchObject({ code: "invalid_credential" });
      // The retained cookie on the operations route: an invalid session, or no session authority at all once the
      // configuration changed or the lifetime was disposed. Either way nothing is written.
      const refused = await archive(http.client, f, reason, cookie);
      if (reason === "config-change" || reason === "disposal") expect(refused).toMatchObject({ status: 503, body: { error: expect.objectContaining({ category: "unavailable" }) } });
      else expect(refused).toMatchObject({ status: 401, body: refusedWith("unauthenticated", "invalid_credential") });
      expect(f.changes).toEqual([]);
      expect(await projectState(f)).toEqual({ status: "active", revision: 2 });
    } finally { resume.open(); await http?.close(); await f.cleanup(); }
  });

  it("account.disable revokes actors through the same identity without invalidation notifications", async () => {
    const f = await compositionFixture(); let http: Awaited<ReturnType<Fixture["listen"]>> | undefined;
    try {
      const human = { principal: { id: await f.run(() => seedHuman(f.store)) } };
      expect(await f.enroll(human.principal.id)).toMatchObject(f.receipt(human.principal.id)); http = await f.listen(); await http.client.authenticated();
      const retained = await actor(f, http.client);
      expect(await described(f, retained)).toMatchObject({ principal: { kind: "human" } });
      await expect(f.composition.execute({ command: "auth-provider", action: "human-disable", principalId: human.principal.id })).rejects.toMatchObject({ code: "invalid_input" });
      expect(await described(f, retained)).toMatchObject({ principal: { kind: "human" } });
      await f.run(() => disableSeededAccount(f.store, human.principal.id));
      await expect(described(f, retained)).rejects.toMatchObject({ code: "invalid_credential" });
      expect(await http.client.session()).toMatchObject({ status: 200, body: { authenticated: false } });
    } finally { await http?.close(); await f.cleanup(); }
  });

  it("fails closed on missing or incompatible configuration, retains the failed load and rejects origin mismatch", async () => {
    const f = await compositionFixture({ configure: false });
    try {
      await expect(f.browser()).rejects.toMatchObject({ code: "configuration_missing" }); expect(f.load).not.toHaveBeenCalled();
      await f.configure(ORIGIN, "generate");
      await expect(f.composition.prepareBrowserAuthentication({ origin: "http://controller.test" })).rejects.toMatchObject({ code: "configuration_invalid" });
      const entry = join(f.root, "incompatible.mjs"); writeFileSync(entry, "export const authenticationProvider = {};", { mode: 0o600 });
      await f.configure(ORIGIN, "preserve", entry);
      // The port's fixed refusal, before its commit point: nothing was started or enrolled.
      expect(await f.enroll()).toMatchObject({ ok: false, error: { category: "unavailable", reason: "provider_unavailable", effect: "not_started" } });
      expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0);
      await expect(f.browser()).rejects.toMatchObject({ code: "provider_unavailable" }); expect(f.load).toHaveBeenCalledOnce();
      await f.configure(ORIGIN, "preserve");
      await expect(f.browser()).rejects.toMatchObject({ code: "provider_configuration_restart_required" }); expect(f.load).toHaveBeenCalledOnce();
    } finally { await f.cleanup(); }
  });

  it("rechecks changed configuration after initialization before enrollment or browser release", async () => {
    const entered = gate(), resume = gate(), f = await compositionFixture({ afterLoad: async () => { entered.open(); await resume.opened; } });
    try {
      const enroll = f.enroll(), browser = f.browser().catch(error => error);
      await entered.opened; await f.configure("https://changed.invalid", "preserve"); resume.open();
      // The port answers its fixed refusal for the changed configuration (never the provider's code), before its commit point.
      expect(await enroll).toMatchObject({ ok: false, error: { category: "unavailable", reason: "provider_unavailable", effect: "not_started" } });
      expect(await browser).toMatchObject({ code: "provider_configuration_restart_required" });
      expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0); expect(f.load).toHaveBeenCalledOnce();
    } finally { resume.open(); await f.cleanup(); }
  });

  it("joins accepted shared preparation during shutdown and retains both owner locks on failed disposal", async () => {
    const faults: ProofFaultInjection = {}, entered = gate(), resume = gate();
    const f = await compositionFixture({ faults, afterLoad: async () => { entered.open(); await resume.opened; } });
    let closing: Promise<void> | undefined;
    try {
      const prepared = f.browser().catch(error => error); await entered.opened;
      faults.afterDispose = async () => { throw new Error("fixture disposal failed"); };
      const closeStore = vi.fn(() => f.store.closeAfterDrain());
      const shutdown = createControllerShutdown({ service: { closeAdmission: f.stop, shutdown: closeStore }, stopping() {},
        userSchedules: undefined, backups: { close() {} }, remoteVerification: null, mcp: null, controller: { close() {} }, adminSocket: { close() {} },
        authenticationProvider: f.composition, removeServiceAccess() {}, controllerLock: f.lock });
      closing = shutdown(); const outcome = closing.catch(error => error); expect(shutdown()).toBe(closing);
      expect(closeStore).not.toHaveBeenCalled(); resume.open();
      expect(await prepared).toMatchObject({ code: "maintenance" });
      expect(await outcome).toBeInstanceOf(AggregateError); expect(closeStore).not.toHaveBeenCalled();
      expect(existsSync(f.paths.controllerLockPath)).toBe(true); expect(existsSync(`${f.paths.databasePath}.owner.lock`)).toBe(true);
      expect(() => new SqliteStateStore(f.paths.databasePath)).toThrow();
      await expect(f.composition.dispose()).rejects.toMatchObject({ code: "disposal_unconfirmed" }); expect(f.load).toHaveBeenCalledOnce();
    } finally { resume.open(); await closing?.catch(() => {}); await f.cleanup(); }
  });

  it.each(["maintenance", "configuration"] as const)("settles only this runtime's unreleased session during %s and drains once", async fence => {
    const f = await compositionFixture();
    try {
      expect(await f.enroll()).toMatchObject(f.receipt());
      const execution = f.activeRuntime().browser("sign-in", new Request(`${ORIGIN}/api/auth/sign-in/email`, {
        method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-worktree-control-client-ip": `198.18.3.${peerSequence++}` },
        body: JSON.stringify({ email: HUMAN_EMAIL, password: HUMAN_PASSWORD }),
      }));
      // An accepted result whose listener never publishes a cookie or calls discard.
      await execution.result; await execution.settled;
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(1);
      expect(readCommitted(f.paths.databasePath, db => db.prepare("SELECT state FROM authentication_session_issuance").pluck().all())).toEqual(["pending"]);
      const drain = vi.spyOn(f.load.mock.calls[0]![0].storage, "drain");
      if (fence === "maintenance") f.stop(); else await f.configure("https://changed.invalid", "preserve");
      const disposal = f.composition.dispose(); expect(f.composition.dispose()).toBe(disposal);
      await disposal;
      expect(drain).toHaveBeenCalledOnce();
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(0);
      // A disposed lifetime refuses before its preflight: nothing is loaded or started again.
      expect(await f.enroll()).toMatchObject({ ok: false, error: { category: "unavailable", reason: "provider_unavailable", effect: "not_started" } });
      expect(f.load).toHaveBeenCalledOnce();
    } finally { await f.cleanup(); }
  });

  it("refuses restored pending rows before loading, without sweeping them as unpublished", async () => {
    const f = await compositionFixture(); let http: Awaited<ReturnType<Fixture["listen"]>> | undefined;
    try {
      expect(await f.enroll()).toMatchObject(f.receipt()); http = await f.listen(); await http.client.authenticated();
      const storage = f.store.authenticationProviderStorage(), connection = storage.createProviderConnection();
      try { await storage.borrow(async () => { connection.prepare("UPDATE authentication_session_issuance SET state='pending'").run([]); }); }
      finally { connection.close(); }
      const backup = join(f.root, "snapshot"), target = join(f.root, "restored", "state.sqlite3");
      await f.run(() => createControllerBackup(f.store, backup, { applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") }));
      restoreControllerBackup(backup, target);
      const markers = () => readCommitted(target, db => db.prepare("SELECT * FROM authentication_session_issuance").all());
      const before = markers(); expect(before).toHaveLength(1);
      expect(()=>new SqliteStateStore(target)).toThrow(/security_fence_recovery_required/);
      expect(markers()).toEqual(before); // Refusal did not sweep restored pending rows.

    } finally { await http?.close(); await f.cleanup(); }
  });

  it("invalid current configuration rejects an already retained actor without relying on notifications", async () => {
    const f = await compositionFixture(); let http: Awaited<ReturnType<Fixture["listen"]>> | undefined;
    try {
      expect(await f.enroll()).toMatchObject(f.receipt()); http = await f.listen(); await http.client.authenticated(); const retained = await actor(f, http.client);
      const path = join(f.paths.dataDirectory, "authentication-provider.json"), material = readFileSync(path);
      writeFileSync(path, "{}", { mode: 0o600 });
      await expect(described(f, retained)).rejects.toMatchObject({ code: "invalid_credential" });
      expect((await http.client.session()).status).toBeGreaterThanOrEqual(400);
      writeFileSync(path, material, { mode: 0o600 });
    } finally { await http?.close(); await f.cleanup(); }
  });
});
