import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAccountCommand, runRoleCommand, SessionDescribeError } from "@/cli/session-describe";
import { AdminSocketStartupError, listenAdminSocket, type AdminSocketServer } from "@/server/admin-socket";
import { authenticationAdminHandler } from "@/server/authentication-admin";
import { createControllerAuthentication, CONTROLLER_AUTHENTICATION_POLICY } from "@/server/bootstrap/authentication";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { configurationFixture } from "@/server/configuration-fixture";
import { acquireControllerLock } from "@/server/controller-lock";
import { EventStream } from "@/server/events";
import { createControllerServer } from "@/server/http-server";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { AuthenticationService, loadAuthenticationProvider, type AuthenticationProviderRuntime } from "@/server/modules/authentication";
import { OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import { assertCookieCapacity, assertCookieOrigin, assertCookieRequiredOrigin, createBoundaryDriver, type Reply } from "@/server/modules/operations/http-boundary-driver";
import { resolveAppPaths } from "@/server/paths";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { seedKnowledgeProject } from "./account-seeds";
import { HUMAN_PASSWORD, ORIGIN, PROVIDER_ENTRY, readCommitted } from "./fixture";

/**
 * D3-1e: the project reads of a human browser session, `project.list`,
 * `project.status` and `project.worktrees` on `/api/operations`, with the real
 * provider and the real production composition. They replace the retired
 * cookie route `/api/runtime/read` and its read application.
 *
 * Every account comes from account.create, every sign-in from account.enroll
 * and every project role from role.grant and role.revoke of the trusted local
 * operator (offline under the controller lock, or on the running controller's
 * private socket); nothing here writes a grant, a credential or a session of
 * its own. The registration's parent mapping is the one synthetic arrangement:
 * it is set offline under the lock as the mapping upgrade would, stamped from
 * the mapping clock, and each registration's stamp is the `mappingVersion` the
 * reads release. The one claim on a registration is written by the
 * store's own claim slot writer. The controller starts in the production
 * order (lock, store, account mode, startup policy, browser authentication,
 * operation retention, operations runtime, API listener, private socket); the
 * Git reader and the placement are doubles, Git gated where a test holds it.
 */
let peers = 60;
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
const SESSION = "__Secure-wtc.session_token=";
/** Written where only a leak could carry it to a caller: the environment, the claim's owner and reason, and an unlisted Git field. */
const SECRET = "sentinel-project-reads-environment-claim-git";
/**
 * The foreign claim's identifiers: a synthetic holder session over an agent token credential in the store's credential
 * grammar (`agent_token`: 36 lower-case hex digits and dashes) that no account holds. A reader holds neither
 * claims:manage nor runtime:administer, so no read releases any of them, the claim ID included.
 */
const FOREIGN_CLAIM = Object.freeze({ claimId: randomUUID(), holderSessionId: randomUUID(), credentialId: randomUUID() });
/** Everything no caller of these reads may receive. */
const UNRELEASED = Object.freeze([SECRET, FOREIGN_CLAIM.claimId, FOREIGN_CLAIM.holderSessionId, FOREIGN_CLAIM.credentialId]);
const releasesNothing = (seen: unknown) => { const text = JSON.stringify(seen); for (const value of UNRELEASED) expect(text).not.toContain(value); };
const HEAD = "c".repeat(40);
/** One discovered tree as the Git reader answers it, with a field the allowlist must drop. */
const tree = (path: string) => ({ path, branch: "main", head: HEAD, shortHead: "ccccccc", detached: false, locked: false, prunable: false, dirty: false, statusError: SECRET });
/** The same tree as `project.worktrees` releases it. */
const released = (path: string) => ({ path, branch: "main", head: HEAD, shortHead: "ccccccc", detached: false, locked: false, prunable: false, dirty: false });
const error = (category: string, status: number, reason: string, retry = "none", effect: string | null = null) => ({ error: { category, status, reason, retry, effect } });
/** A project the caller may not read and a project that does not exist: one answer. */
const hidden = error("not_found", 404, "resource_not_found");
const EMPTY = { items: [], nextCursor: null };
const PORTS = { alpha: 7461, beta: 7462, loose: 7463 } as const;
/** A claimed summary also carries the claim's pinned worktree (D3-4/D3-5); its holder needs claims:manage. */
const REGISTRATION_KEYS = ["claim", "claimWorktreePath", "mappingVersion", "name", "phase", "port", "registrationId", "worktreePath"];
const ROLE_EVENTS = "SELECT event_type,actor,json_extract(details_json,'$.accountId') account,json_extract(details_json,'$.role') role,json_extract(details_json,'$.projectId') project,json_extract(details_json,'$.authenticationMethod') method FROM controller_audit_events WHERE event_type IN ('role.granted','role.revoked') ORDER BY id";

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

async function projectsFixture() {
  const root = mkdtempSync(join(tmpdir(), "provider-project-reads-")); closes.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root });

  // The operator's offline setup under the controller lock: provider configuration, the next-start selection of
  // better-auth with nothing enrolled, two projects, three registrations and one foreign claim.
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
      await authenticationAdminHandler({ authentication, closeMcpSessions: async () => {}, disconnectEvents() {} })({ command: "mode set", value: "better-auth" });
      const p = seedKnowledgeProject(store, "Granted project").id, q = seedKnowledgeProject(store, "Other project").id;
      // The synthetic parent mapping, stamped with the mapping clock as the upgrade does; each stamp is kept as the expected mapping version.
      const database = ownedFixtureDatabase(store);
      const versions = {} as Record<keyof typeof PORTS, number>;
      const register = (name: keyof typeof PORTS, parent: string | null) => {
        const id = store.addProject({ name, repositoryPath: `/code/${name}`, port: PORTS[name], executable: "node", args: ["server.js"] }).id;
        database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
        database.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
        const stamped = database.prepare("SELECT mapping_version v,(SELECT value FROM project_mapping_clock WHERE singleton=1) clock FROM projects WHERE id=?").get(id) as { v: unknown; clock: unknown };
        // A stamped row: a positive version, the clock's current value, never the unstamped 0 that is released as null.
        if (!Number.isSafeInteger(stamped.v) || (stamped.v as number) < 1 || stamped.v !== stamped.clock) throw new Error(`Unexpected mapping stamp: ${JSON.stringify(stamped)}`);
        versions[name] = stamped.v as number;
        return id;
      };
      const alpha = register("alpha", p), beta = register("beta", q), loose = register("loose", null);
      configurationFixture(store, alpha).profile("default", { SECRET });
      // A foreign agent session claim through the store's claim slot writer (schema 61 retired the legacy reservation
      // writers); its holder, credential and reason are never released.
      const claimed = store.claimSlots().acquire({ registrationId: alpha, claimId: FOREIGN_CLAIM.claimId, worktreePath: "/code/alpha", reason: SECRET,
        holder: { id: FOREIGN_CLAIM.holderSessionId, generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: FOREIGN_CLAIM.credentialId, generation: 1 } },
        ttlMs: 1_800_000, now: Date.now() });
      if (claimed.outcome !== "acquired") throw new Error(`Fixture claim refused: ${claimed.outcome}`);
      return { installation, ids: { p, q, alpha, beta, loose }, versions };
    } finally { await undo.run(); }
  })();

  const logs = { lines: [] as string[], controller(message: string) { logs.lines.push(message); } };
  /** The Git reader double: every listing records its signal and waits on `hold` when a test sets it. */
  const git = {
    hold: undefined as undefined | ((path: string) => Promise<void>),
    signals: [] as AbortSignal[],
    listTrees: vi.fn(async (path: string, options: { signal: AbortSignal }): Promise<readonly unknown[]> => {
      git.signals.push(options.signal); await git.hold?.(path); return [tree(path)];
    }),
    worktreeDirty: vi.fn(async () => false),
  };
  const placement = { statusSummary: vi.fn(() => ({ phase: "stopped", worktreePath: null, startedAt: null, ownsProcess: false })) };
  /** Every reply a browser or machine caller received: bodies and headers. */
  const seen: unknown[] = [];
  let store: SqliteStateStore | undefined, owner: ReturnType<typeof createControllerAuthentication> | undefined;
  let runtime: AuthenticationProviderRuntime | undefined;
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
      const administration = createControllerAuthentication({ store: owned, authentication, dataDirectory: paths.dataDirectory, actor: "local-cli",
        loadProvider: async (input: Parameters<typeof loadAuthenticationProvider>[0]) => { runtime = await loadAuthenticationProvider(input); return runtime; } });
      undo.push(() => administration.dispose());
      owner = administration;
      expect(authentication.mode()).toBe("better-auth");
      await authentication.prepareAccountMode();
      await owned.admission.run(() => authentication.assertStartupPolicy());
      const browserAuthentication = await administration.prepareBrowserAuthentication({ origin: ORIGIN });
      const retention = await initializeOperationRetention({ store: owned, now: Date.now, logs, excludedRoots: [paths.knowledgeAttachmentDirectory] });
      if (!retention) throw new Error(`Operation retention is unavailable: ${JSON.stringify(logs.lines)}`);
      const privateSocket: { current?: AdminSocketServer } = {};
      const built = buildOperationsRuntime({ store: owned, activeMode: authentication.mode(), now: Date.now, logs, retention,
        eligibility: administration, provider: administration.operationSessionAuthority(), accountProvider: administration.accountProviderPort(), requestBudget: administration.requestBudget,
        projectReads: { placement, git },
        listeners: { api: () => http.server.listening, unix: () => privateSocket.current?.server.listening === true } });
      retention.fingerprintKey.fill(0);
      const http = createControllerServer({ service: {} as never, directoryBrowser: {} as never, events: new EventStream(),
        mcpStatus: () => ({} as never), webRoot: root, host: "127.0.0.1", port: 0, accessToken: "synthetic", authentication, admission: owned.admission,
        operations: built, publicOrigin: ORIGIN, browserAuthentication,
        operationsCookieBoundary: { origin: ORIGIN, cookieBytes: CONTROLLER_AUTHENTICATION_POLICY.limits.cookieBytes } });
      undo.push(() => http.close());
      // Shutdown fences new cookie work before the listener drains.
      undo.push(() => administration.stop());
      await new Promise<void>((resolve, reject) => { http.server.once("error", reject); http.server.listen(0, "127.0.0.1", () => { http.server.off("error", reject); resolve(); }); });
      const socket = await listenAdminSocket(paths.adminSocketPath, body => administration.execute(body), built).catch((error: unknown) => {
        if (error instanceof AdminSocketStartupError) undo.push(() => error.owner.close());
        throw error;
      });
      privateSocket.current = socket; undo.push(() => socket.close());
      server = http;
      running = undo;
    } catch (error) {
      server = undefined;
      await undo.run().catch(() => undefined);
      throw error;
    }
  };
  closes.push(async () => { const current = running; running = null; server = undefined; await current?.run(); });

  const driver = () => createBoundaryDriver({ kind: "api", localAddress: `127.0.0.${peers++}`, server: server!.server, close: () => server!.close(),
    legacyPath: "/api/auth/get-session", acceptedCredentials: ["cookie"] });
  const recorded = <T extends { reply: Promise<Reply> }>(sent: T): T => {
    sent.reply.then(reply => { seen.push({ body: reply.body, headers: reply.headers }); }, () => undefined);
    return sent;
  };
  /**
   * One browser with its own peer and session cookie on the real listener. The cookie is the one its last sign-in set;
   * a reply that deletes it (sign-out) does not clear it here, so every later request presents that same session again.
   */
  const browser = () => {
    const d = driver(); let cookie = `${SESSION}unresolved`;
    const headers = (extra: Record<string, string> = {}) => ({ Host: "controller.test", Origin: ORIGIN, "Content-Type": "application/json", Cookie: cookie, ...extra });
    const send = (path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
      recorded(d.send({ path, body: typeof body === "string" ? body : JSON.stringify(body), headers: headers(extra) }));
    const call = async (path: string, body: unknown = {}, extra: Record<string, string> = {}) => {
      const reply = await send(path, body, extra).reply;
      for (const line of reply.headers["set-cookie"] ?? []) if (line.startsWith(SESSION) && !line.startsWith(`${SESSION};`)) cookie = line.split(";")[0]!;
      return reply;
    };
    return {
      driver: d, send, call,
      read: (operation: string, input: unknown = {}, extra: Record<string, string> = {}) => call(`/api/operations/${operation}`, input, extra),
      start: (operation: string, input: unknown = {}) => send(`/api/operations/${operation}`, input),
      /** An operations request whose body never completes: it holds an initiating slot until it is destroyed. */
      slow: () => d.send({ slow: true, path: "/api/operations/project.list", headers: headers() }),
      /** The native session read: a completion request, never an initiating one. */
      session: () => recorded(d.send({ path: "/api/auth/get-session", method: "GET", body: "", headers: { Host: "controller.test", Cookie: cookie } })).reply,
      login: (address: string, password = HUMAN_PASSWORD) => call("/api/auth/sign-in/email", { email: address, password }),
      logout: () => call("/api/auth/sign-out", {}),
      cookie: () => cookie,
    };
  };
  /** A request with no browser context: no Cookie and no Origin header, and at most one bearer. */
  const machine = (operation: string, input: unknown = {}, bearer?: string) => recorded(driver().send({ path: `/api/operations/${operation}`, body: JSON.stringify(input),
    headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) } })).reply;

  /** The trusted local operator's `account` command, lock-first: offline under the lock, otherwise the private socket. */
  const account = async (...args: string[]) => {
    const lines: string[] = [], errors: string[] = [];
    await runAccountCommand([...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], { write: line => lines.push(line), reportError: line => errors.push(line) }, 2_000);
    if (errors.length || lines.length !== 1) throw new Error(`Unexpected account command output: ${JSON.stringify({ lines, errors })}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  /** The trusted local operator's `role` command, lock-first (D3-1b). */
  const role = async (...args: string[]) => {
    const lines: string[] = [], errors: string[] = [];
    await runRoleCommand("role", [...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], { write: line => lines.push(line), reportError: line => errors.push(line) }, 2_000);
    if (errors.length || lines.length !== 1) throw new Error(`Unexpected role command output: ${JSON.stringify({ lines, errors })}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  /** The operator's `account enroll|recover` (D3-1d): the JSON object on a pipe; the receipt it printed, or the refusal. */
  const operator = async (verb: "enroll" | "recover", accountId: string, body: Record<string, unknown>): Promise<{ answer: unknown } | { refused: unknown }> => {
    const lines: string[] = [], errors: string[] = [];
    const input = Readable.from([Buffer.from(JSON.stringify(body), "utf8")]);
    try {
      await runAccountCommand([verb, accountId, "--input-stdin", "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
        { write: line => lines.push(line), reportError: line => errors.push(line) }, undefined, { input });
    } catch (error) {
      if (!(error instanceof SessionDescribeError) || lines.length || errors.length) throw error;
      return { refused: error.error };
    }
    if (lines.length + errors.length !== 1) throw new Error(`Unexpected account ${verb} output: ${JSON.stringify({ lines, errors })}`);
    return lines.length ? { answer: JSON.parse(lines[0]!) as unknown } : { refused: (JSON.parse(errors[0]!) as { error: unknown }).error };
  };
  /** A receipt of this account's provider operation, or the fixture fails. */
  const receipt = (reply: { answer: unknown } | { refused: unknown }, accountId: string) => {
    expect(reply).toEqual({ answer: { accountId, revision: expect.stringMatching(/^[0-9a-f]{32}$/) } });
  };
  /** A human account with nothing: no role, token or enrollment (account.create). */
  const create = async () => ((await account("create", "human")) as { account: { accountId: string } }).account.accountId;
  /** Enrolls each account (account.enroll), signs it in on its own browser and checks the session's positive control. */
  const signIn = async (accounts: readonly string[]) => {
    const clients: Array<ReturnType<typeof browser>> = [];
    for (const accountId of accounts) {
      const address = `reader-${accountId.slice(0, 8)}@fixture.invalid`;
      receipt(await operator("enroll", accountId, { email: address, name: "Reader", password: HUMAN_PASSWORD }), accountId);
      const client = browser();
      expect((await client.login(address)).status).toBe(200);
      expect(client.cookie()).toMatch(/^__Secure-wtc\.session_token=[^;\s]+$/); expect(client.cookie()).not.toBe(`${SESSION}unresolved`);
      expect((await client.read("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId } });
      clients.push(client);
    }
    return clients;
  };
  const revision = async (projectId: string) => ((await role("list", projectId)) as { revision: string }).revision;
  /** role.grant of the operator at the revision role.list reports. */
  const grant = async (projectId: string, accountId: string, name = "reader") => {
    const answer = await role("grant", projectId, accountId, name, "--expected-revision", await revision(projectId));
    expect(answer).toMatchObject({ projectId, accountId, role: name, granted: true, changed: true });
    return answer;
  };
  /** role.revoke of the operator at the revision role.list reports. */
  const revoke = async (projectId: string, accountId: string, name = "reader") => {
    const answer = await role("revoke", projectId, accountId, name, "--expected-revision", await revision(projectId));
    expect(answer).toMatchObject({ projectId, accountId, role: name, granted: false, changed: true });
    return answer;
  };
  /** One provider-table statement on the provider's own connection, in a real borrow of the provider storage. */
  const providerSql = async (statement: string, parameters: unknown[] = []) => {
    const storage = store!.authenticationProviderStorage(), connection = storage.createProviderConnection();
    try { await storage.borrow(async () => { connection.prepare(statement).run(parameters as never); }); } finally { connection.close(); }
  };
  const rows = (sql: string, ...values: unknown[]) => readCommitted(paths.databasePath, db => db.prepare(sql).all(...values));
  return { ...setup, paths, git, placement, seen, start, browser, machine, account, role, operator, receipt, create, signIn, revision, grant, revoke, providerSql, rows,
    store: () => store!, owner: () => owner!, runtime: () => { if (!runtime) throw new Error("The provider is not loaded."); return runtime; } };
}
type Fixture = Awaited<ReturnType<typeof projectsFixture>>;
type Client = Awaited<ReturnType<Fixture["signIn"]>>[number];

/** Waits until a held request reached the gate; a request that settles first fails the test instead of hanging it. */
async function reached(entered: Promise<void>, held: { reply: Promise<Reply> }) {
  const early = held.reply.then(reply => { throw new Error(`The held request settled first: ${reply.status} ${JSON.stringify(reply.body)}`); });
  early.catch(() => undefined);
  await Promise.race([entered, early]);
}

/** A provider-session refusal: the session no longer authenticates, and nothing else is in the body. */
function unauthenticated(reply: Reply) {
  expect(reply.status).toBe(401);
  expect(Object.keys(reply.body)).toEqual(["error"]);
  expect(reply.body.error).toMatchObject({ category: "unauthenticated", status: 401, retry: "reauthenticate" });
}

/** The granted project's own list item: its one registration with the mapping version the fixture stamped, a foreign claim, nothing of another project. */
function grantedItem(f: Fixture) {
  return { projectId: f.ids.p, name: "Granted project", status: "active", registrationsTruncated: false,
    registrations: [expect.objectContaining({ registrationId: f.ids.alpha, name: "alpha", port: PORTS.alpha, phase: "stopped", claim: "other", claimWorktreePath: "/code/alpha", mappingVersion: f.versions.alpha })] };
}

describe("D3-1e: provider session project reads on /api/operations", () => {
  it("zero grants read nothing; a reader sees only its granted project; hidden equals missing; no secret is released; the revoke ends it", async () => {
    const f = await projectsFixture();
    const reader = await f.create(), bystander = await f.create();
    expect(f.rows("SELECT count(*) n FROM account_grants")).toEqual([{ n: 0 }]);
    await f.start();
    const [r, b] = await f.signIn([reader, bystander]) as [Client, Client];
    const missing = randomUUID();

    // No role: an empty list and, for each project-addressed read, the same answer as for a project that does not exist.
    for (const client of [r, b]) {
      const listed = await client.read("project.list");
      expect(listed.status).toBe(200); expect(listed.body).toEqual(EMPTY);
      expect(listed.headers["cache-control"]).toBe("no-store"); expect(listed.headers["set-cookie"]).toBeUndefined();
      for (const operation of ["project.status", "project.worktrees"]) {
        const refused = await client.read(operation, { projectId: f.ids.p }), absent = await client.read(operation, { projectId: missing });
        expect(refused, operation).toMatchObject({ status: 404, body: hidden });
        expect([absent.status, absent.body], operation).toEqual([refused.status, refused.body]);
      }
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();

    // The operator grants reader on one project to one account: live authority for its existing session.
    await f.grant(f.ids.p, reader);
    expect(f.rows("SELECT account_id,role,scope_kind,project_id FROM account_grants")).toEqual([{ account_id: reader, role: "reader", scope_kind: "project", project_id: f.ids.p }]);
    const listed = await r.read("project.list");
    expect(listed.status).toBe(200);
    // Only the granted project: neither the other project nor the parentless registration, which only full authority sees.
    expect(listed.body).toEqual({ items: [grantedItem(f)], nextCursor: null });
    expect(Object.keys((listed.body.items[0].registrations as object[])[0]!).sort()).toEqual(REGISTRATION_KEYS);
    const status = await r.read("project.status", { projectId: f.ids.p });
    expect(status).toMatchObject({ status: 200, body: { projectId: f.ids.p, name: "Granted project", status: "active", revision: 1, writable: false, compact: false, registrationsTruncated: false } });
    expect(status.headers["cache-control"]).toBe("no-store"); expect(status.headers["set-cookie"]).toBeUndefined();
    const detail = (status.body.registrations as Array<Record<string, unknown>>)[0]!;
    // A reader holds config:read, so the launch command is released; it holds no claims:manage, so not who holds the claim.
    expect(detail).toMatchObject({ registrationId: f.ids.alpha, claim: "other", mappingVersion: f.versions.alpha, launch: { executable: "node", args: ["server.js"] } });
    // The registration's mapping stamp, never the project's Knowledge revision.
    expect(f.versions.alpha).not.toBe(status.body.revision);
    expect(f.rows("SELECT mapping_version v FROM projects WHERE id=?", f.ids.alpha)).toEqual([{ v: f.versions.alpha }]);
    expect(Object.keys(detail).sort()).toEqual([...REGISTRATION_KEYS, "launch", "managedServer", "selectedWorktreePath", "startedAt"].sort());
    const trees = await r.read("project.worktrees", { projectId: f.ids.p });
    expect(trees.status).toBe(200);
    expect(trees.body).toEqual({ projectId: f.ids.p, registrations: [{ registrationId: f.ids.alpha, discovery: "complete", worktrees: [released("/code/alpha")], worktreesTruncated: false }], registrationsTruncated: false });
    expect(f.git.listTrees).toHaveBeenCalledTimes(1); expect(f.git.listTrees.mock.calls[0]![0]).toBe("/code/alpha");
    // The other project stays hidden from the reader, as a missing one; the bystander still reads nothing.
    for (const operation of ["project.status", "project.worktrees"]) {
      const other = await r.read(operation, { projectId: f.ids.q }), absent = await r.read(operation, { projectId: missing });
      expect(other, operation).toMatchObject({ status: 404, body: hidden }); expect([absent.status, absent.body]).toEqual([other.status, other.body]);
      expect(await b.read(operation, { projectId: f.ids.p }), operation).toMatchObject({ status: 404, body: hidden });
    }
    expect((await b.read("project.list")).body).toEqual(EMPTY);
    expect(f.git.listTrees).toHaveBeenCalledTimes(1);
    // Strict input on the same surface: an extra field, and a query string that names no operation.
    expect(await r.read("project.status", { projectId: f.ids.p, extra: 1 })).toMatchObject({ status: 400, body: error("invalid_request", 400, "unexpected_input") });
    expect(await r.call("/api/operations/project.list?role=manager", {})).toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found") });
    // Nothing a caller received holds the environment, the claim's owner or reason, or the unlisted Git field.
    releasesNothing(f.seen);

    // The operator revokes the role: the session still authenticates, and the project is hidden again.
    await f.revoke(f.ids.p, reader);
    expect((await r.read("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: reader } });
    expect((await r.read("project.list")).body).toEqual(EMPTY);
    for (const operation of ["project.status", "project.worktrees"]) expect(await r.read(operation, { projectId: f.ids.p }), operation).toMatchObject({ status: 404, body: hidden });
    expect(f.git.listTrees).toHaveBeenCalledTimes(1);
    expect(f.rows("SELECT count(*) n FROM account_grants")).toEqual([{ n: 0 }]);
    expect(f.rows(ROLE_EVENTS)).toEqual([
      { event_type: "role.granted", actor: OPERATOR_PRINCIPAL_ID, account: reader, role: "reader", project: f.ids.p, method: "local_socket" },
      { event_type: "role.revoked", actor: OPERATOR_PRINCIPAL_ID, account: reader, role: "reader", project: f.ids.p, method: "local_socket" },
    ]);
    releasesNothing(f.seen);
  });

  it.each(["revoke", "disable", "logout", "expiry", "subject-revoke", "recovery", "factor-reset"] as const)(
    "releases nothing after %s while Git discovery is held, and the next request is refused too", async reason => {
      const f = await projectsFixture();
      const affected = await f.create(), control = await f.create();
      await f.start();
      const [a, c] = await f.signIn([affected, control]) as [Client, Client];
      await f.grant(f.ids.p, affected); await f.grant(f.ids.p, control);
      // Positive control before the hold: the affected reader's discovery is released.
      expect((await a.read("project.worktrees", { projectId: f.ids.p })).body).toMatchObject({ registrations: [{ worktrees: [released("/code/alpha")] }] });
      const entered = gate(), resume = gate();
      f.git.hold = async () => { entered.open(); await resume.promise; };
      const held = a.start("project.worktrees", { projectId: f.ids.p });
      try {
        await reached(entered.promise, held);
        // Discovery holds no core admission: the change below commits while the read waits.
        expect(f.store().admissionSnapshot().coreActive).toBe(0);
        const past = new Date(Date.now() - 60_000).toISOString(), subjects = "SELECT subject FROM authentication_provider_subjects WHERE principal_id=?";
        if (reason === "revoke") await f.revoke(f.ids.p, affected);
        if (reason === "disable") expect((await f.account("disable", affected)).account).toMatchObject({ accountId: affected, kind: "human", status: "disabled" });
        if (reason === "logout") expect((await a.logout()).status).toBe(200);
        if (reason === "expiry") await f.providerSql(`UPDATE authentication_ba_session SET "expiresAt"=? WHERE "userId" IN (${subjects})`, [past, affected]);
        if (reason === "subject-revoke") await f.providerSql("UPDATE authentication_provider_subjects SET status='revoked',revoked_at=? WHERE principal_id=?", [new Date().toISOString(), affected]);
        if (reason === "recovery") f.receipt(await f.operator("recover", affected, { newPassword: "replacement-project-reads-1" }), affected);
        if (reason === "factor-reset") f.receipt(await f.operator("recover", affected, { newPassword: "replacement-project-reads-2", factors: "reset" }), affected);
      } finally { resume.open(); }
      const late = await held.reply;
      f.git.hold = undefined;
      if (reason === "revoke") expect(late).toMatchObject({ status: 404, body: hidden });
      else unauthenticated(late);
      expect(JSON.stringify(late.body)).not.toContain("/code/alpha");
      // No stale answer either: the next request with the same session is refused before any discovery.
      const calls = f.git.listTrees.mock.calls.length;
      const again = await a.read("project.worktrees", { projectId: f.ids.p });
      if (reason === "revoke") expect(again).toMatchObject({ status: 404, body: hidden }); else unauthenticated(again);
      expect(f.git.listTrees).toHaveBeenCalledTimes(calls);
      // Control: the other reader, untouched by the change, still has its own discovery released.
      expect(await c.read("project.worktrees", { projectId: f.ids.p })).toMatchObject({ status: 200, body: { registrations: [{ registrationId: f.ids.alpha, worktrees: [released("/code/alpha")] }] } });
      releasesNothing(f.seen);
    });

  it("decides on the current grant after provider authentication waits for its admitted delivery check", async () => {
    const f = await projectsFixture();
    const reader = await f.create();
    await f.start();
    const [r] = await f.signIn([reader]) as [Client];
    await f.grant(f.ids.p, reader);
    expect((await r.read("project.status", { projectId: f.ids.p })).status).toBe(200);
    const entered = gate(), resume = gate(), runtime = f.runtime(), resolve = runtime.resolveRequest.bind(runtime);
    vi.spyOn(runtime, "resolveRequest").mockImplementationOnce((...args) => {
      const work = resolve(...args);
      return { settled: work.settled, result: work.result.then(async value => { expect(value).not.toBeNull(); entered.open(); await resume.promise; return value; }) };
    });
    const held = r.start("project.status", { projectId: f.ids.p });
    try {
      await reached(entered.promise, held);
      await f.revoke(f.ids.p, reader);
    } finally { resume.open(); }
    expect(await held.reply).toMatchObject({ status: 404, body: hidden });
    expect((await r.read("session.describe")).body).toMatchObject({ actor: { kind: "human", accountId: reader } });
  });

  it("re-decides after a real provider borrow and a revoke queued ahead of the read's re-admission", async () => {
    const f = await projectsFixture();
    const reader = await f.create();
    await f.start();
    const [r] = await f.signIn([reader]) as [Client];
    await f.grant(f.ids.p, reader);
    const expectedRevision = await f.revision(f.ids.p);
    const entered = gate(), resume = gate(), borrowed = gate(), release = gate();
    f.git.hold = async () => { entered.open(); await resume.promise; };
    const store = f.store(), held = r.start("project.worktrees", { projectId: f.ids.p });
    let borrow: Promise<unknown> | undefined, revoked: Promise<unknown> | undefined;
    try {
      await reached(entered.promise, held);
      borrow = store.authenticationProviderStorage().borrow(async () => { borrowed.open(); await release.promise; });
      await borrowed.promise;
      // The revoke through the store's own role transaction, as role.revoke commits it: one core phase, queued behind the borrow.
      revoked = store.admission.run(() => store.roleAdministration().change({ accountId: reader, projectId: f.ids.p, role: "reader", grant: false, expectedRevision,
        protectLastAdmin: false, at: new Date().toISOString(), author: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" } }));
      await vi.waitFor(() => expect(store.admissionSnapshot().queuedCore).toBe(1));
      // Discovery ends; the read's release phase queues behind the revoke.
      resume.open(); await vi.waitFor(() => expect(store.admissionSnapshot().queuedCore).toBe(2));
      release.open(); await borrow;
      expect(await revoked).toMatchObject({ changed: true });
    } finally { resume.open(); release.open(); await Promise.allSettled([borrow, revoked]); f.git.hold = undefined; }
    expect(await held.reply).toMatchObject({ status: 404, body: hidden });
    expect(f.rows("SELECT count(*) n FROM account_grants")).toEqual([{ n: 0 }]);
    expect((await r.read("project.list")).body).toEqual(EMPTY);
  });

  it("keeps a cancelled discovery's initiating slot until its provider work settles, aborts its Git read and releases nothing", async () => {
    const f = await projectsFixture();
    const reader = await f.create();
    await f.start();
    const [r] = await f.signIn([reader]) as [Client];
    await f.grant(f.ids.p, reader);
    const budget = f.owner().requestBudget, policy = CONTROLLER_AUTHENTICATION_POLICY;
    // Cookie operations requests are initiating: they never use the slots reserved for completions.
    const initiating = policy.maxInFlight - policy.limits.reservedCompletionSlots;
    expect([policy.maxInFlight, policy.limits.reservedCompletionSlots, initiating]).toEqual([16, 4, 12]);
    await vi.waitFor(() => expect(budget.active).toBe(0));
    const entered = gate(), resume = gate(), providerWork = gate();
    f.git.hold = async () => { entered.open(); await resume.promise; };
    // The held request's real provider resolution, whose settlement is delayed: the slot's owner joins it.
    const runtime = f.runtime(), resolve = runtime.resolveRequest.bind(runtime);
    vi.spyOn(runtime, "resolveRequest").mockImplementationOnce((...args) => {
      const work = resolve(...args);
      return { result: work.result, settled: work.settled.then(() => providerWork.promise) };
    });
    const held = r.start("project.worktrees", { projectId: f.ids.p });
    const slow: Array<ReturnType<Client["slow"]>> = [];
    try {
      await reached(entered.promise, held);
      expect(budget.active).toBe(1);
      for (let i = 1; i < initiating; i++) slow.push(r.slow());
      await vi.waitFor(() => expect(budget.active).toBe(initiating));
      const overflow = await r.read("project.list");
      assertCookieCapacity(overflow); expect(overflow.body).toEqual(error("busy", 503, "listener_capacity", "retry"));
      // The reserved completion slots stay open: the native session read still answers with the same session.
      const session = await r.session();
      expect(session.status).toBe(200); expect(JSON.stringify(session.body)).toContain(reader);
      await vi.waitFor(() => expect(budget.active).toBe(initiating));
      // The caller leaves: no reply, and the shared Git read is told to stop.
      held.call.destroy();
      await expect(held.reply).rejects.toMatchObject({ code: "ECONNRESET" });
      await vi.waitFor(() => expect(f.git.signals[0]!.aborted).toBe(true));
      // Its slot is still owned while its provider work is unsettled.
      await vi.waitFor(() => expect(budget.active).toBe(initiating));
      assertCookieCapacity(await r.read("project.list"));
      providerWork.open();
      await vi.waitFor(() => expect(budget.active).toBe(initiating - 1));
      expect((await r.read("project.list")).body).toEqual({ items: [grantedItem(f)], nextCursor: null });
    } finally {
      providerWork.open(); resume.open();
      for (const each of slow) each.call.destroy();
      await Promise.allSettled([held.reply, ...slow.map(each => each.reply)]);
    }
    await vi.waitFor(() => expect(budget.active).toBe(0));
    f.git.hold = undefined;
    // The abandoned listing answered late into nothing; nothing was cached, so the next read discovers again.
    expect(f.git.listTrees).toHaveBeenCalledTimes(1);
    expect(await r.read("project.worktrees", { projectId: f.ids.p })).toMatchObject({ status: 200, body: { registrations: [{ worktrees: [released("/code/alpha")] }] } });
    expect(f.git.listTrees).toHaveBeenCalledTimes(2);
  });

  it("applies the cookie boundary to project reads: origin, authority, cookie, credentials, method, strict JSON and body bound; the retired route is closed", async () => {
    const f = await projectsFixture();
    const reader = await f.create();
    await f.start();
    const [r] = await f.signIn([reader]) as [Client];
    await f.grant(f.ids.p, reader);
    // Positive control: the same request shape reads the granted project.
    const ok = await r.read("project.list");
    expect(ok.status).toBe(200); expect(ok.body).toEqual({ items: [grantedItem(f)], nextCursor: null });
    expect(ok.headers["cache-control"]).toBe("no-store"); expect(ok.headers["set-cookie"]).toBeUndefined();
    const route = "/api/operations/project.list";
    const foreign = await r.read("project.list", {}, { Origin: "https://foreign.invalid" });
    assertCookieOrigin(foreign); expect(foreign.body).toEqual(error("forbidden", 403, "origin_forbidden"));
    assertCookieRequiredOrigin(await r.driver.send({ path: route, body: "{}", headers: { Host: "controller.test", "Content-Type": "application/json", Cookie: r.cookie() } }).reply);
    expect(await r.read("project.list", {}, { "Sec-Fetch-Site": "cross-site" })).toMatchObject({ status: 403, body: error("forbidden", 403, "origin_forbidden") });
    expect(await r.read("project.list", {}, { Host: "foreign.invalid" })).toMatchObject({ status: 400, body: error("invalid_request", 400, "invalid_authority") });
    expect(await r.read("project.list", {}, { Cookie: `${r.cookie()}; ${r.cookie()}` })).toMatchObject({ status: 400, body: { error: { category: "invalid_request", status: 400 } } });
    expect(await r.call(route, '{"limit":1,"limit":2}')).toMatchObject({ status: 400, body: { error: { category: "invalid_request", status: 400 } } });
    expect(await r.call(route, JSON.stringify({ limit: 1, padding: "x".repeat(70 * 1024) }))).toMatchObject({ status: 413, body: { error: { category: "payload_too_large", status: 413 } } });
    expect(await r.driver.send({ path: route, method: "GET", body: "", headers: { Host: "controller.test", Cookie: r.cookie() } }).reply)
      .toMatchObject({ status: 400, body: error("invalid_request", 400, "method_not_allowed") });
    // A bearer is no browser session: the installation token alone, and together with the cookie.
    expect(await f.machine("project.list", {}, f.installation)).toMatchObject({ status: 401, body: error("unauthenticated", 401, "installation_token_in_account_mode", "reauthenticate") });
    expect(await r.read("project.list", {}, { Authorization: `Bearer ${f.installation}` })).toMatchObject({ status: 401, body: { error: { category: "unauthenticated", reason: "mixed_credentials" } } });
    // The retired cookie read route serves nothing: the browser surface's closed denial.
    const retired = await r.call("/api/runtime/read", { operation: "list-projects" });
    expect(retired.status).toBe(401); expect(retired.body).toEqual({ code: "invalid_credential" });
    expect(f.git.listTrees).not.toHaveBeenCalled();
    // Negative control: after all refusals the session still reads its project.
    expect((await r.read("project.list")).body).toEqual({ items: [grantedItem(f)], nextCursor: null });
    releasesNothing(f.seen);
  });
});

/**
 * D3-2b: a provider session's Knowledge content moved from the legacy cookie
 * route `/api/knowledge` (legacy memberships) to `/api/operations/knowledge.*`
 * under the project role from role.grant. Two humans, each with a role on one
 * project, see only their own project's content; reads of the other project
 * are the same answer as a missing project; the role decides writes. The
 * retired legacy route (D3-3b) answers an authenticated cookie with the
 * browser adapter's unknown-route refusal and any other request with a
 * credential failure, so it reads and writes nothing.
 */
describe("D3-2b: provider session Knowledge content on /api/operations", () => {
  it("keeps two humans and projects isolated: filtered discovery, counts, search and history, role ceilings, and the retired cookie route", async () => {
    const f = await projectsFixture();
    const reader = await f.create(), operator = await f.create();
    await f.start();
    const [r, o] = await f.signIn([reader, operator]) as [Client, Client];
    const task = { projectId: f.ids.q, title: "visible needle", description: "human content" };
    const forbidden = error("forbidden", 403, "permission_denied", "none", "not_started");
    const tasks = () => f.rows("SELECT id,project_id,created_by FROM knowledge_tasks ORDER BY id");

    // No role: the project and its content are invisible, and nothing is written.
    expect(await o.read("knowledge.create_task", task, { "Idempotency-Key": "d3-2b-before" })).toMatchObject({ status: 404, body: error("not_found", 404, "resource_not_found", "none", "not_started") });
    expect(await r.read("knowledge.tasks", { projectId: f.ids.p })).toMatchObject({ status: 404, body: hidden });
    expect(tasks()).toEqual([]);

    await f.grant(f.ids.p, reader); await f.grant(f.ids.q, operator, "operator");
    const made = await o.read("knowledge.create_task", task, { "Idempotency-Key": "d3-2b-task" });
    expect(made).toMatchObject({ status: 200, body: { value: { projectId: f.ids.q, title: task.title, revision: 1, createdBy: operator } } });
    const id = (made.body as { value: { id: string } }).value.id;
    expect(await o.read("knowledge.create_task", task, { "Idempotency-Key": "d3-2b-task" })).toMatchObject({ status: 200, body: made.body });
    expect(await r.read("knowledge.tasks", { projectId: f.ids.p })).toMatchObject({ status: 200, body: { total: 0, counts: { all: 0 }, items: [] } });
    expect(await o.read("knowledge.search", { projectId: f.ids.q, query: "needle" })).toMatchObject({ status: 200, body: { items: [{ id, projectId: f.ids.q }] } });
    expect(await o.read("knowledge.tasks", { projectId: f.ids.q, query: "needle" })).toMatchObject({ status: 200, body: { total: 1, counts: { all: 1, active: 1 }, items: [{ id }] } });
    expect(await o.read("knowledge.history", { projectId: f.ids.q, recordKind: "task", recordId: id })).toMatchObject({ status: 200,
      body: { items: [expect.objectContaining({ principalId: operator, authenticationMethod: "provider_session" })] } });
    for (const [client, own, other] of [[r, f.ids.p, f.ids.q], [o, f.ids.q, f.ids.p]] as const) {
      expect(await client.read("project.list")).toMatchObject({ status: 200, body: { items: [{ projectId: own }], nextCursor: null } });
      for (const [operation, input] of [["knowledge.tasks", { projectId: other, query: "needle" }], ["knowledge.task", { projectId: other, taskId: id }],
        ["knowledge.history", { projectId: other, recordKind: "task", recordId: id }], ["knowledge.search", { projectId: other, query: "needle" }]] as const) {
        expect(await client.read(operation, input), operation).toMatchObject({ status: 404, body: hidden });
      }
    }

    // Role ceilings: the reader does not write its own project, and the operator narrowed to reader writes no more.
    expect(await r.read("knowledge.create_task", { ...task, projectId: f.ids.p }, { "Idempotency-Key": "d3-2b-reader" })).toMatchObject({ status: 403, body: forbidden });
    await f.revoke(f.ids.q, operator, "operator"); await f.grant(f.ids.q, operator);
    expect(await o.read("knowledge.create_task", task, { "Idempotency-Key": "d3-2b-narrowed" })).toMatchObject({ status: 403, body: forbidden });
    expect(await o.read("knowledge.task", { projectId: f.ids.q, taskId: id })).toMatchObject({ status: 200, body: { id, projectId: f.ids.q } });
    expect(tasks()).toEqual([{ id, project_id: f.ids.q, created_by: operator }]);

    // The retired cookie route (D3-3b): the unknown-route refusal for an authenticated cookie, a credential failure otherwise.
    const retired = { operation: "tasks", input: { projectId: f.ids.q } };
    for (const client of [r, o]) expect(await client.call("/api/knowledge", retired)).toMatchObject({ status: 401, body: { code: "invalid_credential" } });
    expect(await f.browser().call("/api/knowledge", retired)).toMatchObject({ status: 401, body: { code: "invalid_credential" } });
    expect((await o.logout()).status).toBe(200);
    expect(await o.call("/api/knowledge", retired)).toMatchObject({ status: 401, body: { code: "invalid_credential" } });
    unauthenticated(await o.read("knowledge.task", { projectId: f.ids.q, taskId: id }));
    expect(tasks()).toHaveLength(1);
  });
});
