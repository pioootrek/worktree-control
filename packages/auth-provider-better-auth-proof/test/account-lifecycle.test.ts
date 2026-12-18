import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAccountCommand, runRoleCommand } from "@/cli/session-describe";
import { authenticationAdminHandler } from "@/server/authentication-admin";
import { createControllerAuthentication, CONTROLLER_AUTHENTICATION_POLICY } from "@/server/bootstrap/authentication";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { acquireControllerLock } from "@/server/controller-lock";
import { EventStream } from "@/server/events";
import { createControllerServer } from "@/server/http-server";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { AuthenticationService } from "@/server/modules/authentication";
import { OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import { KnowledgeService } from "@/server/modules/knowledge";
import { createBoundaryDriver, operationRoute, type Reply } from "@/server/modules/operations/http-boundary-driver";
import { resolveAppPaths } from "@/server/paths";
import { FRESH_LOGIN_WINDOW_MS } from "@/shared/contracts/operations";
import { seedKnowledgeProject, upgradedFormerOwner } from "./account-seeds";
import { count, HUMAN_PASSWORD, ORIGIN, PROVIDER_ENTRY, readCommitted } from "./fixture";

/**
 * D3-1a with the real provider, the real explicit upgrade and the real shared
 * account operations: better-auth no longer depends on an owner, an admin or
 * an enrollment; the first human comes from account.create; a former single
 * owner becomes a human with installation admin only through the upgrade; and
 * account.disable ends that account's sessions, also for a request already
 * past its runner. Nothing here writes a grant, a credential or a session of
 * its own.
 *
 * Every started controller follows the production start: the controller lock,
 * the store, account-mode preparation, the startup policy, browser
 * authentication, then the operation retention (once per started store, and
 * it must succeed) before the operations runtime is composed. All paths are
 * synthetic and explicit, and no product variable is inherited.
 */
let peers = 40;
const closes: Array<() => Promise<unknown> | unknown> = [];
/** Product variables that would otherwise choose directories or credentials from the caller's environment. */
const PRODUCT_VARIABLES = ["DATA_DIR", "STATE_DIR", "TOKEN", "OWNER_TOKEN", "KNOWLEDGE_TOKEN"]
  .flatMap(name => [`WORKTREE_CONTROL_${name}`, `WORKTREE_SWITCHER_${name}`]);
beforeEach(() => { for (const name of PRODUCT_VARIABLES) vi.stubEnv(name, undefined); });
afterEach(async () => {
  try { for (const close of closes.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});
const gate = () => { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; };
const email = (name: string) => `${name}@fixture.invalid`;
const SESSION = "__Secure-wtc.session_token=";
/** A refusal of the operations boundary before any operation ran. */
const refusal = (reason: string) => ({ error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } });
/** The session cookie a reply sets, ignoring a deletion. */
const sessionSet = (reply: Reply) => (reply.headers["set-cookie"] ?? []).find(line => line.startsWith(SESSION) && !line.startsWith(`${SESSION};`)) ?? null;

/** Runs every registered step in reverse order, all of them even when one fails. */
function unwinder() {
  const steps: Array<() => unknown> = [];
  return {
    push(step: () => unknown) { steps.push(step); },
    async run() {
      const errors: unknown[] = [];
      for (const step of steps.splice(0).reverse()) { try { await step(); } catch (error) { errors.push(error); } }
      if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed.");
    },
  };
}

async function accountsFixture(seed: "none" | "former-owner") {
  const root = mkdtempSync(join(tmpdir(), "accounts-provider-")); closes.push(() => rmSync(root, { recursive: true, force: true }));
  // The upgrade fixture keeps its controller lock in `<data>/state`; the controller here uses the same state directory.
  const paths = resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root });
  const former = seed === "former-owner" ? await upgradedFormerOwner(paths.databasePath) : null;

  // The operator's offline setup under the controller lock: provider configuration, the former owner's
  // enrollment, and the next-start selection of better-auth. Everything opened here is closed, also on failure.
  const setup = await (async () => {
    const undo = unwinder();
    try {
      const lock = acquireControllerLock(paths.controllerLockPath); undo.push(() => lock.release());
      const store = new SqliteStateStore(paths.databasePath); undo.push(() => store.closeAfterDrain());
      const offline = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
      const installation = offline.generateToken("fixture").token; offline.setMode("token", "fixture");
      const authentication = new AuthenticationService(store);
      const administration = createControllerAuthentication({ store, authentication, dataDirectory: paths.dataDirectory, actor: "local-cli" });
      undo.push(() => administration.dispose());
      const entry = join(root, "provider.mjs"); writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(PROVIDER_ENTRY)};`, { mode: 0o600 });
      await administration.execute({ command: "auth-provider", action: "configure", input: { module: entry, origin: ORIGIN, signingSecret: { kind: "generate" } } });
      if (former) await administration.execute({ command: "auth-provider", action: "enroll", principalId: former.principalId, input: { email: email("former"), name: "Former owner", password: HUMAN_PASSWORD } });
      const modeSet = await authenticationAdminHandler({ authentication, closeMcpSessions: async () => {}, disconnectEvents() {} })({ command: "mode set", value: "better-auth" });
      const status = await administration.execute({ command: "auth-provider", action: "status" });
      return { installation, modeSet, status };
    } finally { await undo.run(); }
  })();

  // The runtime clock of the operations (and of their retention); a skew makes an existing login stale.
  const clock = { skew: 0 };
  const now = () => Date.now() + clock.skew;
  const logs = { lines: [] as string[], controller(message: string) { logs.lines.push(message); } };
  let store: SqliteStateStore | undefined;
  let administration: ReturnType<typeof createControllerAuthentication> | undefined;
  let operations: ReturnType<typeof buildOperationsRuntime> | undefined;
  let server: ReturnType<typeof createControllerServer> | undefined;
  let running: ReturnType<typeof unwinder> | null = null;

  /** One controller start on the configured better-auth mode, in the production order. */
  const start = async () => {
    if (running) throw new Error("The fixture controller is already running.");
    const undo = unwinder();
    try {
      const lock = acquireControllerLock(paths.controllerLockPath); undo.push(() => lock.release());
      const owned = new SqliteStateStore(paths.databasePath, undefined, { admission: "strict" }); undo.push(() => owned.closeAfterDrain());
      store = owned;
      const authentication = await owned.admission.run(() => new AuthenticationService(owned));
      const owner = createControllerAuthentication({ store: owned, authentication, dataDirectory: paths.dataDirectory, actor: "local-cli" });
      undo.push(() => owner.dispose());
      administration = owner;
      expect(authentication.mode()).toBe("better-auth");
      await authentication.prepareAccountMode();
      await owned.admission.run(() => authentication.assertStartupPolicy());
      const browserAuthentication = await owner.prepareBrowserAuthentication({ origin: ORIGIN, knowledge: new KnowledgeService(owned, owner.identity) });
      // Once per opened store, before the runtime and any listener, as the controller does. It must succeed:
      // without it every keyed request would be refused as idempotency_unavailable.
      const retention = await initializeOperationRetention({ store: owned, now, logs, excludedRoots: [paths.knowledgeAttachmentDirectory] });
      if (!retention) throw new Error(`Operation retention is unavailable: ${JSON.stringify(logs.lines)}`);
      const built = buildOperationsRuntime({ store: owned, activeMode: authentication.mode(), now, logs, retention,
        eligibility: owner, provider: owner.operationSessionAuthority(), requestBudget: owner.requestBudget,
        projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
        listeners: { api: () => http.server.listening } });
      // The runner copied the fingerprint key; nothing outside it keeps the key's bytes.
      retention.fingerprintKey.fill(0);
      operations = built;
      const http = createControllerServer({ service: {} as never, directoryBrowser: {} as never, events: new EventStream(),
        mcpStatus: () => ({} as never), webRoot: root, host: "127.0.0.1", port: 0, accessToken: "synthetic", authentication, admission: owned.admission,
        operations: built, publicOrigin: ORIGIN, browserAuthentication,
        operationsCookieBoundary: { origin: ORIGIN, cookieBytes: CONTROLLER_AUTHENTICATION_POLICY.limits.cookieBytes } });
      undo.push(() => http.close());
      // Shutdown fences new cookie work before the listener drains.
      undo.push(() => owner.stop());
      await new Promise<void>((resolve, reject) => { http.server.once("error", reject); http.server.listen(0, "127.0.0.1", () => { http.server.off("error", reject); resolve(); }); });
      server = http;
      expect(logs.lines).not.toContain("operations.retention_unavailable");
      running = undo;
    } catch (error) {
      server = undefined; operations = undefined;
      await undo.run().catch(() => undefined);
      throw error;
    }
  };
  const stop = async () => {
    const current = running; running = null; server = undefined; operations = undefined;
    await current?.run();
  };
  closes.push(stop);

  const driver = () => createBoundaryDriver({ kind: "api", localAddress: `127.0.0.${peers++}`, server: server!.server, close: () => server!.close(),
    legacyPath: "/api/auth/get-session", acceptedCredentials: ["cookie"] });
  /** One browser with its own cookie jar on the real listener; every request carries Host, Origin and its cookie. */
  const browser = () => {
    const d = driver(); let cookie = `${SESSION}unresolved`;
    const send = (path = operationRoute, body: unknown = {}, headers: Record<string, string> = {}) =>
      d.send({ path, body: JSON.stringify(body), headers: { Host: "controller.test", Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookie, ...headers } });
    const call = async (path = operationRoute, body: unknown = {}, headers: Record<string, string> = {}) => {
      const reply = await send(path, body, headers).reply;
      for (const line of reply.headers["set-cookie"] ?? []) if (line.startsWith(SESSION)) cookie = line.split(";")[0]!;
      return reply;
    };
    return { send, call, operation: (id: string, input: unknown = {}, headers: Record<string, string> = {}) => call(`/api/operations/${id}`, input, headers),
      login: (address: string, password = HUMAN_PASSWORD) => call("/api/auth/sign-in/email", { email: address, password }), cookie: () => cookie };
  };
  /** A request with no browser context at all: no Cookie and no Origin header, and at most one bearer. */
  const machine = (operation: string, input: unknown = {}, bearer?: string) => driver().send({ path: `/api/operations/${operation}`, body: JSON.stringify(input),
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) } }).reply;
  /** The trusted local operator's offline `account` command, lock-first under the controller lock. */
  const account = async (...args: string[]) => {
    const lines: string[] = [], errors: string[] = [];
    await runAccountCommand([...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], { write: line => lines.push(line), reportError: line => errors.push(line) }, 2_000);
    if (errors.length || lines.length !== 1) throw new Error(`Unexpected account command output: ${JSON.stringify({ lines, errors })}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  /** The trusted local operator's offline `role` and `admin-role` commands, lock-first under the controller lock (D3-1b). */
  const role = async (command: "role" | "admin-role", ...args: string[]) => {
    const lines: string[] = [], errors: string[] = [];
    await runRoleCommand(command, [...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], { write: line => lines.push(line), reportError: line => errors.push(line) }, 2_000);
    if (errors.length || lines.length !== 1) throw new Error(`Unexpected role command output: ${JSON.stringify({ lines, errors })}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  /** A synthetic active Knowledge project, written offline under the controller lock (no project operation is mounted yet). */
  const project = async (name: string) => {
    if (running) throw new Error("The fixture controller is running.");
    const lock = acquireControllerLock(paths.controllerLockPath), store = new SqliteStateStore(paths.databasePath);
    try { return seedKnowledgeProject(store, name).id; } finally { await store.closeAfterDrain(); lock.release(); }
  };
  const enroll = (principalId: string, address: string) => administration!.execute({ command: "auth-provider", action: "enroll", principalId,
    input: { email: address, name: "Fixture human", password: HUMAN_PASSWORD } });
  const rows = (sql: string, ...values: unknown[]) => readCommitted(paths.databasePath, db => db.prepare(sql).all(...values));
  return { root, paths, former, ...setup, start, stop, browser, machine, account, role, project, enroll, rows, logs,
    skew: (ms: number) => { clock.skew = ms; }, store: () => store!, operations: () => operations! };
}

describe("D3-1a: better-auth without an owner, accounts through account operations", () => {
  it("selects better-auth with zero accounts, grants nothing, and admits the first human created by account.create", async () => {
    const f = await accountsFixture("none");
    // Readiness is the provider's own (configuration and the loaded runtime): no owner, admin, enrollment or human was needed.
    expect(f.status).toMatchObject({ productionAccountModeAvailable: true }); expect(f.status).not.toHaveProperty("owner");
    expect(f.modeSet).toMatchObject({ configuredMode: "better-auth" });
    expect(f.rows("SELECT kind,count(*) n FROM remote_principals WHERE kind IN ('owner','human','agent') GROUP BY kind")).toEqual([]);
    for (const table of ["account_grants", "principal_credentials", "authentication_ba_user", "authentication_provider_subjects", "authentication_ba_session"]) expect(count(f.paths.databasePath, table)).toBe(0);

    await f.start();
    const nobody = f.browser();
    const unknown = await nobody.login(email("first"));
    expect(unknown.status).toBe(401); expect(unknown.body).toEqual({ code: "authentication_failed" }); expect(sessionSet(unknown)).toBeNull();
    // Each refusal for its own cause: a cookie that resolves to no session, no credential at all, and the
    // installation token alone, which is no credential in better-auth mode.
    expect(await nobody.operation("session.describe")).toMatchObject({ status: 401, body: refusal("invalid_credential") });
    expect(await f.machine("session.describe")).toMatchObject({ status: 401, body: refusal("credential_required") });
    expect(await f.machine("account.list", {}, f.installation)).toMatchObject({ status: 401, body: refusal("installation_token_in_account_mode") });
    // Nothing signs anyone up: the native route is not allowlisted and is refused before the provider runs.
    const signup = await nobody.call("/api/auth/sign-up/email", { email: email("first"), password: HUMAN_PASSWORD, name: "Signup" });
    expect(signup.status).toBe(401); expect(signup.body).toEqual({ code: "invalid_credential" }); expect(sessionSet(signup)).toBeNull();
    expect(f.rows("SELECT count(*) n FROM remote_principals WHERE kind IN ('owner','human','agent')")).toEqual([{ n: 0 }]);
    for (const table of ["authentication_ba_user", "authentication_ba_session"]) expect(count(f.paths.databasePath, table), table).toBe(0);
    await f.stop();

    // The trusted local operator creates the first human: an account with no role, token or enrollment.
    const created = await f.account("create", "human") as { account: { accountId: string } };
    expect(created.account).toMatchObject({ kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false });
    const first = created.account.accountId;
    expect(count(f.paths.databasePath, "account_grants")).toBe(0);
    expect(f.rows("SELECT actor,json_extract(details_json,'$.accountId') account,json_extract(details_json,'$.authenticationMethod') method FROM controller_audit_events WHERE event_type='account.created'"))
      .toEqual([{ actor: OPERATOR_PRINCIPAL_ID, account: first, method: "local_lock" }]);

    await f.start();
    await f.enroll(first, email("first"));
    const human = f.browser();
    expect((await human.login(email("first"))).status).toBe(200);
    expect((await human.operation("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: first }, mode: "better-auth" });
    // No implicit authority: the first human is not an admin, so it may neither read nor create accounts.
    const denied = await human.operation("account.list");
    expect(denied).toMatchObject({ status: 403, body: { error: { category: "forbidden", status: 403, reason: "permission_denied", retry: "none" } } });
    expect(denied.body).not.toHaveProperty("items");
    expect(await human.operation("account.create", { kind: "human" }, { "Idempotency-Key": "d3-1a-first-human" }))
      .toMatchObject({ status: 403, body: { error: { category: "forbidden", status: 403, reason: "permission_denied", retry: "none", effect: "not_started" } } });
    expect(f.rows("SELECT count(*) n FROM operation_idempotency")).toEqual([{ n: 0 }]);
    expect(count(f.paths.databasePath, "account_grants")).toBe(0);
    expect(f.rows("SELECT kind,count(*) n FROM remote_principals WHERE kind IN ('owner','human','agent') GROUP BY kind")).toEqual([{ kind: "human", n: 1 }]);
  });

  it("gives a former single owner installation admin only through the explicit upgrade, retains and re-decides its keyed calls, and disable ends a held session", async () => {
    const f = await accountsFixture("former-owner"), former = f.former!;
    const ownerSessionId = former.ownerSession.slice(4, 40);
    // The upgrade, not a fixture write, converted the owner and granted admin; its owner session is revoked.
    expect(f.rows("SELECT id,kind,status FROM remote_principals WHERE id=?", former.principalId)).toEqual([{ id: former.principalId, kind: "human", status: "active" }]);
    expect(f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants")).toEqual([{ account_id: former.principalId, role: "admin", scope_kind: "installation", project_id: null }]);
    expect(f.rows("SELECT id,kind,status,last_used_at FROM principal_credentials WHERE principal_id=?", former.principalId))
      .toEqual([{ id: ownerSessionId, kind: "owner_session", status: "revoked", last_used_at: null }]);
    expect(f.modeSet).toMatchObject({ configuredMode: "better-auth" });

    await f.start();
    const admin = f.browser();
    expect((await admin.login(email("former"))).status).toBe(200);
    expect((await admin.operation("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: former.principalId } });
    const listed = await admin.operation("account.list");
    expect(listed.status).toBe(200);
    expect(listed.body.items).toEqual([expect.objectContaining({ accountId: former.principalId, kind: "human", status: "active", enrollment: "active" })]);
    expect((await admin.operation("account.get", { accountId: former.principalId })).body).toMatchObject({ account: { roles: { installation: ["admin"] } } });
    // The retired owner session authenticates nothing, presented alone as a bearer, and its row is not touched.
    expect(await f.machine("session.describe", {}, former.ownerSession)).toMatchObject({ status: 401, body: refusal("invalid_credential") });
    expect(await f.machine("account.list", {}, former.ownerSession)).toMatchObject({ status: 401, body: refusal("invalid_credential") });
    expect(f.rows("SELECT status,last_used_at FROM principal_credentials WHERE id=?", ownerSessionId)).toEqual([{ status: "revoked", last_used_at: null }]);

    // A keyed create commits once; the same key replays the retained answer and writes nothing more.
    const KEY = "d3-1a-second-human";
    const facts = () => ({
      humans: f.rows("SELECT count(*) n FROM remote_principals WHERE kind='human'"),
      created: f.rows("SELECT count(*) n FROM controller_audit_events WHERE event_type='account.created'"),
      records: f.rows("SELECT principal,state FROM operation_idempotency WHERE idempotency_key=?", KEY),
    });
    expect(facts()).toEqual({ humans: [{ n: 1 }], created: [{ n: 0 }], records: [] });
    const created = await admin.operation("account.create", { kind: "human" }, { "Idempotency-Key": KEY });
    expect(created.status).toBe(200);
    const second = (created.body as { account: { accountId: string } }).account.accountId;
    expect(created.body).toEqual({ account: { accountId: second, kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false } });
    const committed = { humans: [{ n: 2 }], created: [{ n: 1 }], records: [{ principal: `account:${former.principalId}`, state: "completed" }] };
    expect(facts()).toEqual(committed);
    expect(f.rows("SELECT actor,json_extract(details_json,'$.accountId') account,json_extract(details_json,'$.authenticationMethod') method FROM controller_audit_events WHERE event_type='account.created'"))
      .toEqual([{ actor: former.principalId, account: second, method: "provider_session" }]);
    expect(await admin.operation("account.create", { kind: "human" }, { "Idempotency-Key": KEY })).toMatchObject({ status: 200, body: created.body });
    expect(await admin.operation("account.create", { kind: "agent" }, { "Idempotency-Key": KEY }))
      .toMatchObject({ status: 409, body: { error: { category: "conflict", status: 409, reason: "idempotency_conflict", retry: "none", effect: "not_started" } } });
    expect(facts()).toEqual(committed);
    // The replay is re-decided when it is released: once the admin's login is older than the fresh-login window
    // the retained answer is refused like a new mutation, while reads still pass; back inside it, it is answered again.
    f.skew(FRESH_LOGIN_WINDOW_MS + 60_000);
    expect(await admin.operation("account.create", { kind: "human" }, { "Idempotency-Key": KEY }))
      .toMatchObject({ status: 403, body: { error: { category: "login_stale", status: 403, reason: "fresh_login_required", retry: "reauthenticate", effect: "not_started" } } });
    expect((await admin.operation("account.get", { accountId: second })).status).toBe(200);
    f.skew(0);
    expect(await admin.operation("account.create", { kind: "human" }, { "Idempotency-Key": KEY })).toMatchObject({ status: 200, body: created.body });
    expect(facts()).toEqual(committed);

    await f.enroll(second, email("second"));
    const member = f.browser();
    expect((await member.login(email("second"))).status).toBe(200);
    // The member's session cookie, pinned: every later request of this account presents exactly this value as its
    // Cookie header, whatever a later reply sets or clears in the jar (a refused login below may send a deletion).
    const memberCookie = member.cookie();
    expect(memberCookie).toMatch(/^__Secure-wtc\.session_token=[^;\s]+$/); expect(memberCookie).not.toBe(`${SESSION}unresolved`);
    const asMember = (id: string, input: unknown = {}, key?: string) =>
      member.send(`/api/operations/${id}`, input, { ...(key ? { "Idempotency-Key": key } : {}), Cookie: memberCookie }).reply;
    // Positive control of the pinned header: the same request shape authenticates the live session.
    expect((await asMember("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: second } });
    expect(await asMember("account.list")).toMatchObject({ status: 403, body: { error: { category: "forbidden", reason: "permission_denied" } } });
    // The answer to a wrong password, for comparison with the disabled account's login below (another jar: no cookie is touched).
    const wrong = await f.browser().login(email("second"), "fixture-wrong-password-1");
    expect(wrong.status).toBe(401); expect(sessionSet(wrong)).toBeNull();
    // The last active admin cannot disable itself over the API; nothing changes.
    expect(await admin.operation("account.disable", { accountId: former.principalId }, { "Idempotency-Key": "d3-1a-self" }))
      .toMatchObject({ status: 409, body: { error: { category: "conflict", status: 409, reason: "last_admin", retry: "none", effect: "not_started" } } });
    expect(f.rows("SELECT status FROM remote_principals WHERE id=?", former.principalId)).toEqual([{ status: "active" }]);
    expect(f.rows("SELECT count(*) n FROM controller_audit_events WHERE event_type='account.disabled'")).toEqual([{ n: 0 }]);

    // A request of the second human already past its runner waits; the admin disables that account meanwhile.
    const operations = f.operations(); if (!operations.supported) throw new Error("supported runtime required");
    const runner = operations.runner, readRelease = runner.readRelease.bind(runner), entered = gate(), release = gate();
    let held = false;
    const readReleases = vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, input, options) => {
      if (!held && operation.id === "session.describe") {
        held = true;
        if (operation.kind === "stream") throw new Error("read required");
        const prior = await runner.run(operation, context, input); expect(prior.ok).toBe(true);
        entered.open(); await release.promise;
      }
      return readRelease(operation, context, input, options);
    });
    const pending = member.send(operationRoute, {}, { Cookie: memberCookie });
    let disabled!: Reply;
    try {
      // Never wait on the barrier alone: a request that settles before the runner fails the test instead of hanging it.
      const early = pending.reply.then(reply => { throw new Error(`The held request settled before its runner: ${reply.status} ${JSON.stringify(reply.body)}`); });
      early.catch(() => undefined);
      await Promise.race([entered.promise, early]);
      disabled = await admin.operation("account.disable", { accountId: second }, { "Idempotency-Key": "d3-1a-disable" });
    } finally { release.open(); }
    expect(disabled).toMatchObject({ status: 200, body: { account: { accountId: second, kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 1, sessionsRemaining: false } });
    const late = await pending.reply;
    expect(late).toMatchObject({ status: 401, body: { error: { category: "unauthenticated", status: 401, reason: "credential_no_longer_valid", retry: "reauthenticate" } } });
    expect(late.body).not.toHaveProperty("actor");
    // The admin's replay of the disable is the retained answer; nothing is disabled or audited twice.
    expect(await admin.operation("account.disable", { accountId: second }, { "Idempotency-Key": "d3-1a-disable" })).toMatchObject({ status: 200, body: disabled.body });
    expect(f.rows("SELECT actor,json_extract(details_json,'$.accountId') account FROM controller_audit_events WHERE event_type='account.disabled'"))
      .toEqual([{ actor: former.principalId, account: second }]);
    // The schema stores a disabled account as `revoked`; the public account status is `disabled`.
    expect(f.rows("SELECT kind,status FROM remote_principals WHERE id=?", second)).toEqual([{ kind: "human", status: "revoked" }]);
    // The disable removed the provider sessions of the account (the removed-session control).
    const memberSessions = () => f.rows("SELECT count(*) n FROM authentication_ba_session s JOIN authentication_provider_subjects m ON m.subject=s.userId WHERE m.principal_id=?", second);
    expect(memberSessions()).toEqual([{ n: 0 }]);

    // Everything a refused request could have touched: accounts, grants, credentials, mappings, sessions, idempotency records and audit.
    const durable = () => ({
      principals: f.rows("SELECT id,kind,status FROM remote_principals ORDER BY id"),
      grants: f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY rowid"),
      credentials: f.rows("SELECT id,principal_id,kind,status,revoked_at,last_used_at FROM principal_credentials ORDER BY id"),
      mappings: f.rows("SELECT provider_id,subject,principal_id,status,revoked_at FROM authentication_provider_subjects ORDER BY provider_id,subject"),
      sessions: f.rows("SELECT id FROM authentication_ba_session ORDER BY id"),
      records: f.rows("SELECT idempotency_key,principal,state FROM operation_idempotency ORDER BY idempotency_key,principal"),
      audit: f.rows("SELECT id,event_type,actor,details_json FROM controller_audit_events ORDER BY id"),
    });
    // The admin's retained records for both keys the disabled cookie presents below; none belongs to the disabled account.
    expect(f.rows("SELECT idempotency_key,principal,state FROM operation_idempotency WHERE idempotency_key IN (?,?) ORDER BY idempotency_key", KEY, "d3-1a-disable")).toEqual([
      { idempotency_key: "d3-1a-disable", principal: `account:${former.principalId}`, state: "completed" },
      { idempotency_key: KEY, principal: `account:${former.principalId}`, state: "completed" },
    ]);
    expect(f.rows("SELECT count(*) n FROM operation_idempotency WHERE principal=?", `account:${second}`)).toEqual([{ n: 0 }]);
    const releases = { read: readReleases, query: vi.spyOn(runner, "queryRelease"), mutation: vi.spyOn(runner, "mutationRelease") };
    const released = () => ({ read: releases.read.mock.calls.length, query: releases.query.mock.calls.length, mutation: releases.mutation.mock.calls.length });
    // Every account operation with valid input, the mutations with valid keys: the admin's retained keys (whose answers
    // must not be released to another principal) and fresh ones (which must not create a record).
    const attempts = [
      ["session.describe", {}, undefined],
      ["account.list", {}, undefined],
      ["account.get", { accountId: second }, undefined],
      ["account.create", { kind: "human" }, KEY],
      ["account.disable", { accountId: second }, "d3-1a-disable"],
      ["account.create", { kind: "agent" }, "d3-1a-disabled-create"],
      ["account.disable", { accountId: former.principalId }, "d3-1a-disabled-disable"],
    ] as const;
    /** The disabled account's pinned cookie, resubmitted for every attempt: the exact unauthenticated refusal, no cookie set, nothing released or written. */
    const refusedEverywhere = async () => {
      const before = durable(), runs = released();
      for (const [operation, input, key] of attempts) {
        const reply = await asMember(operation, input, key);
        expect(reply.status, operation).toBe(401);
        expect(reply.body, operation).toEqual(refusal("invalid_credential"));
        expect(reply.headers["set-cookie"], operation).toBeUndefined();
      }
      expect(released()).toEqual(runs);
      expect(durable()).toEqual(before);
    };
    // The disabled account's cookie authenticates nothing: neither a read nor a keyed account mutation.
    await refusedEverywhere();
    // Its login fails as a wrong password does; whatever that reply does to the jar, the pinned cookie is presented again.
    const relogin = await member.login(email("second"));
    expect(relogin.status).toBe(401); expect(relogin.body).toEqual(wrong.body); expect(sessionSet(relogin)).toBeNull();
    await refusedEverywhere();
    expect(memberSessions()).toEqual([{ n: 0 }]);
    // Live-admin control: the admin keeps working on the same listener and reads the account as `disabled`.
    expect((await admin.operation("account.get", { accountId: second })).body).toMatchObject({ account: { accountId: second, kind: "human", status: "disabled" } });
    const relisted = await admin.operation("account.list");
    expect(relisted.status).toBe(200);
    expect(relisted.body.items).toHaveLength(2);
    expect(relisted.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ accountId: former.principalId, kind: "human", status: "active" }),
      expect.objectContaining({ accountId: second, kind: "human", status: "disabled" }),
    ]));
    // The disabled account stays a disabled human with its history; the admin's grant is the only grant.
    expect(f.rows("SELECT count(*) n FROM remote_principals WHERE kind='owner'")).toEqual([{ n: 0 }]);
    expect(f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants")).toEqual([{ account_id: former.principalId, role: "admin", scope_kind: "installation", project_id: null }]);
  });
});

/**
 * D3-1b with the real provider and the real shared role operations: project
 * roles are granted and revoked only by role.grant and role.revoke, the
 * installation admin role by admin_role.grant, and a grant is live authority
 * that its revoke takes away again, for a new request and for the replay of a
 * retained one. Nothing here writes a grant of its own.
 */
describe("D3-1b: project roles through the shared role operations", () => {
  it("from zero accounts: the operator makes the first human admin, its fresh cookie grants a project role that is live authority, and the revoke denies further access and replay", async () => {
    const f = await accountsFixture("none");
    const REVISION = /^[0-9a-f]{32}$/;
    const error = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ error: { category, status, reason, retry, effect } });
    const invisible = (effect: string | null) => error("not_found", 404, "resource_not_found", "none", effect);
    const ROLE_EVENTS = "SELECT event_type,actor,json_extract(details_json,'$.accountId') account,json_extract(details_json,'$.role') role,json_extract(details_json,'$.projectId') project,json_extract(details_json,'$.authenticationMethod') method FROM controller_audit_events WHERE event_type IN ('admin_role.granted','admin_role.revoked','role.granted','role.revoked') ORDER BY id";
    expect(f.rows("SELECT count(*) n FROM remote_principals WHERE kind IN ('owner','human','agent')")).toEqual([{ n: 0 }]);
    expect(count(f.paths.databasePath, "account_grants")).toBe(0);

    // The trusted local operator, offline under the controller lock: two humans with nothing, one project, and then the
    // first human's installation admin role at the revision account.get reports. Only admin_role.grant writes it.
    const first = ((await f.account("create", "human")) as { account: { accountId: string } }).account.accountId;
    const member = ((await f.account("create", "human")) as { account: { accountId: string } }).account.accountId;
    const projectId = await f.project("Roles project");
    expect((await f.account("get", first)).account).toMatchObject({ accountId: first, kind: "human", status: "active", roles: { installation: [], projects: [] }, adminRevision: "0" });
    expect(count(f.paths.databasePath, "account_grants")).toBe(0);
    const promoted = await f.role("admin-role", "grant", first, "--expected-revision", "0");
    expect(promoted).toEqual({ projectId: null, accountId: first, role: "admin", granted: true, changed: true, revision: expect.stringMatching(REVISION) });
    expect((await f.account("get", first)).account).toMatchObject({ roles: { installation: ["admin"], projects: [] }, adminRevision: promoted.revision });
    expect(f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants")).toEqual([{ account_id: first, role: "admin", scope_kind: "installation", project_id: null }]);
    const operatorGrant = { event_type: "admin_role.granted", actor: OPERATOR_PRINCIPAL_ID, account: first, role: "admin", project: null, method: "local_lock" };
    expect(f.rows(ROLE_EVENTS)).toEqual([operatorGrant]);

    await f.start();
    await f.enroll(first, email("first")); await f.enroll(member, email("member"));
    const admin = f.browser(), human = f.browser();
    expect((await admin.login(email("first"))).status).toBe(200); expect((await human.login(email("member"))).status).toBe(200);
    // The member's session cookie, pinned: the same session is presented before the grant, under it and after its revoke.
    const memberCookie = human.cookie();
    expect(memberCookie).toMatch(/^__Secure-wtc\.session_token=[^;\s]+$/); expect(memberCookie).not.toBe(`${SESSION}unresolved`);
    const asMember = (id: string, input: unknown = {}, key?: string) =>
      human.send(`/api/operations/${id}`, input, { ...(key ? { "Idempotency-Key": key } : {}), Cookie: memberCookie }).reply;
    expect((await admin.operation("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: first } });
    expect((await asMember("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: member } });
    const thread = { projectId, title: "From the member", body: "Written under a granted project role." };
    const threads = () => f.rows("SELECT id,title,created_by FROM knowledge_threads WHERE project_id=? ORDER BY id", projectId);

    // Before any project role the project is invisible to the member: no data, no write, no reservation for its key.
    expect(await asMember("role.list", { projectId })).toMatchObject({ status: 404, body: invisible(null) });
    expect(await asMember("knowledge.create_thread", thread, "d3-1b-before")).toMatchObject({ status: 404, body: invisible("not_started") });
    expect(await asMember("account.list")).toMatchObject({ status: 403, body: error("forbidden", 403, "permission_denied", "none", null) });
    expect(threads()).toEqual([]);

    // The admin reads the project's roles and its revision, then grants operator to the member at that revision.
    const listed = await admin.operation("role.list", { projectId });
    expect(listed).toMatchObject({ status: 200, body: { projectId, revision: "0", items: [], nextCursor: null } });
    const change = { projectId, accountId: member, role: "operator", expectedRevision: "0" };
    const granted = await admin.operation("role.grant", change, { "Idempotency-Key": "d3-1b-grant" });
    expect(granted.status).toBe(200);
    expect(granted.body).toEqual({ projectId, accountId: member, role: "operator", granted: true, changed: true, revision: expect.stringMatching(REVISION) });
    const next = (granted.body as { revision: string }).revision;
    // The retained answer replays; at the old revision any other grant is a conflict before any write.
    expect(await admin.operation("role.grant", change, { "Idempotency-Key": "d3-1b-grant" })).toMatchObject({ status: 200, body: granted.body });
    expect(await admin.operation("role.grant", { ...change, role: "reader" }))
      .toMatchObject({ status: 409, body: error("conflict", 409, "role_revision_conflict", "none", "not_started") });
    expect(await admin.operation("role.list", { projectId })).toMatchObject({ status: 200,
      body: { projectId, revision: next, items: [{ accountId: member, kind: "human", status: "active", roles: ["operator"] }], nextCursor: null } });
    expect(f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY rowid")).toEqual([
      { account_id: first, role: "admin", scope_kind: "installation", project_id: null },
      { account_id: member, role: "operator", scope_kind: "project", project_id: projectId },
    ]);

    // The granted role is live authority for the member's existing session: a keyed write commits once and replays.
    const written = await asMember("knowledge.create_thread", thread, "d3-1b-thread");
    expect(written.status).toBe(200);
    expect(written.body).toMatchObject({ thread: { projectId, title: thread.title, body: thread.body, revision: 1, createdBy: member } });
    expect(await asMember("knowledge.create_thread", thread, "d3-1b-thread")).toMatchObject({ status: 200, body: written.body });
    expect(threads()).toEqual([{ id: (written.body as { thread: { id: string } }).thread.id, title: thread.title, created_by: member }]);
    // An operator cannot administer the project's roles: the project is visible, the permission is missing.
    expect(await asMember("role.list", { projectId })).toMatchObject({ status: 403, body: error("forbidden", 403, "permission_denied", "none", null) });
    expect(await asMember("role.grant", { ...change, role: "reader", expectedRevision: next }, "d3-1b-self"))
      .toMatchObject({ status: 403, body: error("forbidden", 403, "permission_denied", "none", "not_started") });

    // Role mutations need a fresh login: past the window the admin's revoke is refused before any write; reads still pass.
    const revoke = { projectId, accountId: member, role: "operator", expectedRevision: next };
    f.skew(FRESH_LOGIN_WINDOW_MS + 60_000);
    expect(await admin.operation("role.revoke", revoke, { "Idempotency-Key": "d3-1b-stale" }))
      .toMatchObject({ status: 403, body: error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started") });
    expect((await admin.operation("role.list", { projectId })).body).toMatchObject({ revision: next });
    f.skew(0);
    const revoked = await admin.operation("role.revoke", revoke, { "Idempotency-Key": "d3-1b-revoke" });
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual({ projectId, accountId: member, role: "operator", granted: false, changed: true, revision: expect.stringMatching(REVISION) });
    expect((revoked.body as { revision: string }).revision).not.toBe(next);

    // After the revoke the member's session still authenticates, but holds nothing on the project: a new write, the replay
    // of its retained write and the role read are all refused as for an invisible project, and nothing more is written.
    const records = () => f.rows("SELECT idempotency_key,state FROM operation_idempotency WHERE principal=? ORDER BY idempotency_key", `account:${member}`);
    expect(records()).toEqual([{ idempotency_key: "d3-1b-thread", state: "completed" }]);
    expect((await asMember("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: member } });
    expect(await asMember("knowledge.create_thread", thread, "d3-1b-thread")).toMatchObject({ status: 404, body: invisible("not_started") });
    expect(await asMember("knowledge.create_thread", { ...thread, title: "After the revoke" }, "d3-1b-after")).toMatchObject({ status: 404, body: invisible("not_started") });
    expect(await asMember("role.list", { projectId })).toMatchObject({ status: 404, body: invisible(null) });
    expect(threads()).toHaveLength(1);
    expect(records()).toEqual([{ idempotency_key: "d3-1b-thread", state: "completed" }]);

    // Every role change is in the audit with its author: the operator's grant of admin, then the admin's grant and revoke.
    expect(f.rows(ROLE_EVENTS)).toEqual([
      operatorGrant,
      { event_type: "role.granted", actor: first, account: member, role: "operator", project: projectId, method: "provider_session" },
      { event_type: "role.revoked", actor: first, account: member, role: "operator", project: projectId, method: "provider_session" },
    ]);
    expect(f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants")).toEqual([{ account_id: first, role: "admin", scope_kind: "installation", project_id: null }]);
    expect(f.rows("SELECT count(*) n FROM remote_principals WHERE kind='owner'")).toEqual([{ n: 0 }]);
  });
});
