import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAccountCommand } from "@/cli/session-describe";
import { authenticationAdminHandler } from "@/server/authentication-admin";
import { createControllerAuthentication, CONTROLLER_AUTHENTICATION_POLICY } from "@/server/bootstrap/authentication";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { EventStream } from "@/server/events";
import { createControllerServer } from "@/server/http-server";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { AuthenticationService } from "@/server/modules/authentication";
import { KnowledgeService } from "@/server/modules/knowledge";
import { createBoundaryDriver, operationRoute } from "@/server/modules/operations/http-boundary-driver";
import { resolveAppPaths } from "@/server/paths";
import { upgradedFormerOwner } from "./account-seeds";
import { count, HUMAN_PASSWORD, ORIGIN, PROVIDER_ENTRY, readCommitted } from "./fixture";

/**
 * D3-1a with the real provider, the real explicit upgrade and the real shared
 * account operations: better-auth no longer depends on an owner, an admin or
 * an enrollment; the first human comes from account.create; a former single
 * owner becomes a human with installation admin only through the upgrade; and
 * account.disable ends that account's sessions, also for a request already
 * past its runner. Nothing here writes a grant, a credential or a session of
 * its own.
 */
let peers = 40;
const closes: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const gate = () => { let open!: () => void; const promise = new Promise<void>(resolve => { open = resolve; }); return { promise, open }; };
const email = (name: string) => `${name}@fixture.invalid`;
const SESSION = "__Secure-wtc.session_token=";

async function accountsFixture(seed: "none" | "former-owner") {
  const root = mkdtempSync(join(tmpdir(), "accounts-provider-")); closes.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(root);
  const former = seed === "former-owner" ? await upgradedFormerOwner(paths.databasePath) : null;
  let store = new SqliteStateStore(paths.databasePath);
  const setup = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
  const installation = setup.generateToken("fixture").token; setup.setMode("token", "fixture");
  let authentication = new AuthenticationService(store);
  let administration = createControllerAuthentication({ store, authentication, dataDirectory: paths.dataDirectory, actor: "local-cli" });
  const entry = join(root, "provider.mjs"); writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(PROVIDER_ENTRY)};`, { mode: 0o600 });
  await administration.execute({ command: "auth-provider", action: "configure", input: { module: entry, origin: ORIGIN, signingSecret: { kind: "generate" } } });
  if (former) await administration.execute({ command: "auth-provider", action: "enroll", principalId: former.principalId, input: { email: email("former"), name: "Former owner", password: HUMAN_PASSWORD } });
  const modeSet = await authenticationAdminHandler({ authentication, closeMcpSessions: async () => {}, disconnectEvents() {} })({ command: "mode set", value: "better-auth" });
  const status = await administration.execute({ command: "auth-provider", action: "status" });
  await administration.dispose(); await store.closeAfterDrain();

  // The restart: the configured better-auth mode becomes active.
  let server: ReturnType<typeof createControllerServer> | undefined;
  let operations: ReturnType<typeof buildOperationsRuntime> | undefined;
  const start = async () => {
    store = new SqliteStateStore(paths.databasePath, undefined, { admission: "strict" });
    authentication = await store.admission.run(() => new AuthenticationService(store));
    administration = createControllerAuthentication({ store, authentication, dataDirectory: paths.dataDirectory, actor: "local-cli" });
    const built = buildOperationsRuntime({ store, activeMode: authentication.mode(), now: () => Date.now(), logs: { controller() {} },
      eligibility: administration, provider: administration.operationSessionAuthority(),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
      requestBudget: administration.requestBudget, listeners: { api: () => http.server.listening } });
    operations = built;
    const options: Parameters<typeof createControllerServer>[0] = { service: {} as never, directoryBrowser: {} as never, events: new EventStream(),
      mcpStatus: () => ({} as never), webRoot: root, host: "127.0.0.1", port: 0, accessToken: "synthetic", authentication, admission: store.admission,
      operations: built, publicOrigin: ORIGIN, operationsCookieBoundary: { origin: ORIGIN, cookieBytes: CONTROLLER_AUTHENTICATION_POLICY.limits.cookieBytes } };
    const http = createControllerServer(options);
    await new Promise<void>(resolve => http.server.listen(0, "127.0.0.1", resolve));
    server = http;
    options.browserAuthentication = await administration.prepareBrowserAuthentication({ origin: ORIGIN, knowledge: new KnowledgeService(store, administration.identity) });
  };
  const stop = async () => { administration.stop(); await server?.close(); await administration.dispose(); await store.closeAfterDrain(); server = undefined; };
  closes.push(async () => { if (server) await stop(); });

  const driver = () => createBoundaryDriver({ kind: "api", localAddress: `127.0.0.${peers++}`, server: server!.server, close: () => server!.close(),
    legacyPath: "/api/auth/get-session", acceptedCredentials: ["cookie"] });
  /** One browser with its own cookie jar on the real listener. */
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
  /** The trusted local operator's offline `account` command, lock-first under the controller lock. */
  const account = async (...args: string[]) => {
    const lines: string[] = [], errors: string[] = [];
    await runAccountCommand([...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], { write: line => lines.push(line), reportError: line => errors.push(line) }, 2_000);
    if (errors.length || lines.length !== 1) throw new Error(`Unexpected account command output: ${JSON.stringify({ lines, errors })}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  const enroll = (principalId: string, address: string) => administration.execute({ command: "auth-provider", action: "enroll", principalId,
    input: { email: address, name: "Fixture human", password: HUMAN_PASSWORD } });
  return { root, paths, former, installation, status, modeSet, start, stop, browser, account, enroll,
    store: () => store, operations: () => operations!, rows: (sql: string, ...values: unknown[]) => readCommitted(paths.databasePath, db => db.prepare(sql).all(...values)) };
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
    expect((await nobody.login(email("first"))).status).toBe(401);
    expect((await nobody.operation("session.describe")).status).toBe(401);
    // The installation token is no credential in better-auth mode; nothing signs anyone up.
    expect((await nobody.operation("account.list", {}, { Cookie: "", Authorization: `Bearer ${f.installation}` })).status).toBeGreaterThanOrEqual(400);
    expect((await nobody.call("/api/auth/sign-up/email", { email: email("first"), password: HUMAN_PASSWORD, name: "Signup" })).status).toBeGreaterThanOrEqual(400);
    expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0);
    await f.stop();

    // The trusted local operator creates the first human: an account with no role, token or enrollment.
    const created = await f.account("create", "human") as { account: { accountId: string; kind: string; enrollment: unknown; tokens: unknown[] } };
    expect(created.account).toMatchObject({ kind: "human", status: "active", tokens: [] });
    const first = created.account.accountId;
    expect(count(f.paths.databasePath, "account_grants")).toBe(0);
    expect(f.rows("SELECT event_type FROM controller_audit_events WHERE event_type='account.created'")).toHaveLength(1);

    await f.start();
    await f.enroll(first, email("first"));
    const human = f.browser();
    expect((await human.login(email("first"))).status).toBe(200);
    expect((await human.operation("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: first }, mode: "better-auth" });
    // No implicit authority: the first human is not an admin.
    const denied = await human.operation("account.list");
    expect(denied.status).toBe(403); expect(denied.body).not.toHaveProperty("items");
    expect((await human.operation("account.create", { kind: "human" })).status).toBe(403);
    expect(count(f.paths.databasePath, "account_grants")).toBe(0);
    expect(f.rows("SELECT kind,count(*) n FROM remote_principals WHERE kind IN ('owner','human','agent') GROUP BY kind")).toEqual([{ kind: "human", n: 1 }]);
  });

  it("gives a former single owner installation admin only through the explicit upgrade, and disable ends a held session", async () => {
    const f = await accountsFixture("former-owner"), former = f.former!;
    // The upgrade, not a fixture write, converted the owner and granted admin; its owner session is revoked.
    expect(f.rows("SELECT id,kind,status FROM remote_principals WHERE id=?", former.principalId)).toEqual([{ id: former.principalId, kind: "human", status: "active" }]);
    expect(f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants")).toEqual([{ account_id: former.principalId, role: "admin", scope_kind: "installation", project_id: null }]);
    expect(f.rows("SELECT kind,status FROM principal_credentials WHERE principal_id=?", former.principalId)).toEqual([{ kind: "owner_session", status: "revoked" }]);
    expect(f.modeSet).toMatchObject({ configuredMode: "better-auth" });

    await f.start();
    const admin = f.browser();
    expect((await admin.login(email("former"))).status).toBe(200);
    expect((await admin.operation("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: former.principalId } });
    const listed = await admin.operation("account.list");
    expect(listed.status).toBe(200);
    expect(listed.body.items).toEqual([expect.objectContaining({ accountId: former.principalId, kind: "human", status: "active", enrollment: "active" })]);
    expect((await admin.operation("account.get", { accountId: former.principalId })).body).toMatchObject({ account: { roles: { installation: ["admin"] } } });
    // The retired owner session authenticates nothing.
    expect((await f.browser().operation("session.describe", {}, { Cookie: "", Authorization: `Bearer ${former.ownerSession}` })).status).toBeGreaterThanOrEqual(400);

    const created = await admin.operation("account.create", { kind: "human" }, { "Idempotency-Key": "d3-1a-second-human" });
    expect(created.status).toBe(200);
    const second = (created.body as { account: { accountId: string } }).account.accountId;
    await f.enroll(second, email("second"));
    const member = f.browser();
    expect((await member.login(email("second"))).status).toBe(200);
    expect((await member.operation("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: second } });
    expect((await member.operation("account.list")).status).toBe(403);
    // The last active admin cannot disable itself over the API.
    expect((await admin.operation("account.disable", { accountId: former.principalId }, { "Idempotency-Key": "d3-1a-self" })).status).toBe(409);

    // A request of the second human already past its runner waits; the admin disables that account meanwhile.
    const operations = f.operations(); if (!operations.supported) throw new Error("supported runtime required");
    const runner = operations.runner, readRelease = runner.readRelease.bind(runner), entered = gate(), release = gate();
    let held = false;
    vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, input, options) => {
      if (!held && operation.id === "session.describe") {
        held = true;
        if (operation.kind === "stream") throw new Error("read required");
        const prior = await runner.run(operation, context, input); expect(prior.ok).toBe(true);
        entered.open(); await release.promise;
      }
      return readRelease(operation, context, input, options);
    });
    const pending = member.send(); await entered.promise;
    let disabled;
    try { disabled = await admin.operation("account.disable", { accountId: second }, { "Idempotency-Key": "d3-1a-disable" }); }
    finally { release.open(); }
    expect(disabled.status).toBe(200);
    expect(disabled.body).toMatchObject({ account: { accountId: second, kind: "human", status: "disabled" }, changed: true });
    const late = await pending.reply;
    expect(late.status).toBeGreaterThanOrEqual(400); expect(late.body).not.toHaveProperty("actor");
    // Stale cookie, replay and a fresh login of the disabled account are all refused.
    const stale = await member.operation("session.describe");
    expect(stale.status).toBe(401); expect(stale.body.error).toMatchObject({ category: "unauthenticated", reason: "invalid_credential" });
    expect((await member.login(email("second"))).status).not.toBe(200);
    expect((await member.operation("session.describe")).status).toBe(401);
    expect(f.rows("SELECT count(*) n FROM authentication_ba_session s JOIN authentication_provider_subjects m ON m.subject=s.userId WHERE m.principal_id=?", second)).toEqual([{ n: 0 }]);
    // The admin keeps working; the disabled account stays a disabled human with its history.
    expect((await admin.operation("account.get", { accountId: second })).body).toMatchObject({ account: { accountId: second, status: "disabled" } });
    expect(f.rows("SELECT count(*) n FROM remote_principals WHERE kind='owner'")).toEqual([{ n: 0 }]);
  });
});
