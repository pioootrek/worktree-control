// test-tier: heavy (network listeners, durable SQLite stores)
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runBackupCommand } from "@/cli/backup-commands";
import { listenAdminSocket } from "@/server/admin-socket";
import { backupOwnerPermitted, backupPorts } from "@/server/bootstrap/backups";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { acquireControllerLock } from "@/server/controller-lock";
import { BackupOperations, backupPolicySchema, remoteBackupPolicySchema, RestoreOperations, type RemoteBackupTransport } from "@/server/modules/backups";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { BACKUP_TOOLS } from "@/server/transports/backup-expectations-fixture";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { BACKUP_VERIFICATION_EXTENSION_MS } from "@/server/transports/runtime-limits";
import { backupMutationIds, backupOperationIds, RESTORE_CONFIRMATION, type BackupOperationId } from "@/shared/contracts/backup-operations";
import { BACKUP_OVERVIEW_BYTES, type BackupResult } from "@/shared/contracts/backup-results";
import type { PublicOperationError } from "@/shared/contracts/operations";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import type { BackupOperationPorts } from "./backup-ports";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { deferred } from "./runner-fixture";

/**
 * The installation backups (D3-11) as a caller sees them: the API listener
 * (bearer and provider cookie), `/mcp/operations`, the admin socket, the CLI
 * and the worker listener, through the real composition, ports, copies,
 * restore requests, store and retention. Only the replacement of the database
 * after the drain is a stub. Every text is synthetic.
 *
 * Covered elsewhere: every decision (`backups.test.ts`), the copies and their
 * records (`modules/backups`), the replacement itself (`tests/integration`).
 */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account) => { database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account); },
};
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.restoreAllMocks();
});

const ORIGIN = "https://controller.test";
const MISSING = "99999999-0000-4000-8000-000000000009", MISSING_COPY = `backup-${MISSING}`;
const REPOSITORY = "s3:FAKE_REPOSITORY", DESTINATION = "a".repeat(64), SNAPSHOT = "b".repeat(64);

/** How long an accepted restore waits for an answer that never leaves (`RESTORE_ANSWER_MS`). */
const RESTORE_ANSWER_MS = 60_000;

type Listener = "api" | "worker" | "mcp" | "unix";
const callers = ["api", "mcp", "unix"] as const;
interface Answer { status: number; body: unknown }
interface Credentials { secret?: string; cookie?: string; key?: string }
const refusal = (category: string, status: number, reason: string, effect: string | null, retry = "none"): Answer =>
  ({ status, body: { error: answer(category, status, reason, retry, effect) } });
const effectOf = (operation: string) => backupMutationIds.some(id => id === operation) ? "not_started" : null;
const denied = (operation: string) => refusal("forbidden", 403, "permission_denied", effectOf(operation));
const restoreInput = (backupId: string) => ({ backupId, confirmation: RESTORE_CONFIRMATION });

interface Setup {
  uiActions?: ("create" | "restore")[];
  remote?: boolean;
  /** Replaces ports, for an adapter that is slow or breaks its contract. */
  ports?: (real: BackupOperationPorts) => Partial<BackupOperationPorts>;
}

async function world(mode: Mode, { uiActions = ["create", "restore"], remote = false, ports }: Setup = {}) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  mkdirSync(f.paths.stateDirectory, { recursive: true, mode: 0o700 });
  const directory = join(f.root, "copies");
  const printed: unknown[] = [];
  const consoles = (["log", "info", "warn", "error", "debug"] as const).map(method => vi.spyOn(console, method).mockImplementation((...args) => { printed.push(...args.map(String)); }));
  cleanups.push(() => { for (const spy of consoles) spy.mockRestore(); });

  const upload = vi.fn(async () => ({ snapshotId: SNAPSHOT }));
  const transport: RemoteBackupTransport = { destinationId: DESTINATION, policy: remoteBackupPolicySchema.parse({ attemptLimit: 1 }), upload, close: async () => {} };
  /** What the server did, in order: a restore's answer left it, the controller entered maintenance, the restart began. */
  const events: string[] = [], state = { maintenance: false };
  const estimate = vi.fn(() => f.store.backupEstimateBytes());
  const backups = new BackupOperations(backupPolicySchema.parse({ directory, uiActions }), {
    source: f.store, databasePath: f.paths.databasePath, attachmentDirectory: f.paths.knowledgeAttachmentDirectory, applicationVersion: "1.2.3",
    estimateBytes: estimate, permitted: backupOwnerPermitted(f.store, () => mode), maintenance: () => state.maintenance, manageSchedule: false, clock: () => f.clock.now,
    admission: f.store.admission, ...(remote ? { remoteTransport: transport } : {}),
  });
  cleanups.push(() => backups.close());
  const refused = vi.fn(), failure = vi.fn(), restart = vi.fn(async () => { events.push("restart"); });
  const restores = new RestoreOperations(backups, f.paths.databasePath, f.paths.knowledgeAttachmentDirectory, {
    authentication: () => f.store.getAuthenticationPolicy(), executionMode: () => mode, enterMaintenance: () => { state.maintenance = true; events.push("maintenance"); }, restart, refused, failure,
  });
  cleanups.push(() => { expect(failure).not.toHaveBeenCalled(); });
  const hooks: { beforeLaunch?: () => Promise<unknown> } = {};
  const real = backupPorts(backups, restores);
  /** The timers of the accepted restores, oldest first; `overdue` ends the wait of the next one without waiting for it. */
  const waits: (() => void)[] = [], accept = restores.accept.bind(restores), timer = globalThis.setTimeout;
  vi.spyOn(restores, "accept").mockImplementation(async (...args) => {
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((action: () => void, delay?: number, ...rest: unknown[]) => {
      if (delay !== RESTORE_ANSWER_MS) return timer(action, delay, ...rest as []);
      waits.push(action);
      return timer(() => undefined, 0);
    }) as typeof setTimeout);
    try { return await accept(...args); } finally { spy.mockRestore(); }
  });
  const overdue = () => { const wait = waits.shift(); if (!wait) throw new Error("no accepted restore waits"); wait(); };
  const composed = buildOperationsRuntime({ ...f.runtimeOptions(), backups: {
    ports: { ...real, ...ports?.(real) },
    launchRestore: operationId => { if (hooks.beforeLaunch) void hooks.beforeLaunch().then(() => restores.launch(operationId)); else restores.launch(operationId); },
  } });
  if (!composed.supported) throw new Error("expected a supported mode");
  const sessions = new Map<string, VerifiedProviderSession>();
  const runtime: OperationsHttpRuntime = {
    ...composed,
    resolveSession: headers => {
      const session = sessions.get((headers.get("cookie") ?? "").slice(`${SESSION_COOKIE}=`.length));
      return { result: Promise.resolve(session ? { session } : null), settled: Promise.resolve() } as unknown as ReturnType<typeof composed.resolveSession>;
    },
  };
  const servers = {} as Record<Exclude<Listener, "unix">, HttpServer>;
  for (const listener of ["api", "worker", "mcp"] as const) {
    const adapter = listener === "mcp" ? createOperationsMcp({ runtime })
      : createOperationsHttp({ runtime, listener, ...(listener === "api" ? { cookieBoundary: { origin: ORIGIN, cookieBytes: 8192 } } : {}) });
    const server = servers[listener] = createServer((request: IncomingMessage, response: ServerResponse) => { void adapter.handle(request, response); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  }
  const lock = acquireControllerLock(f.paths.controllerLockPath);
  cleanups.push(() => lock.release());
  const socket = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), runtime);
  cleanups.push(() => socket.close());
  // Node reports it when the whole answer was handed over, before any listener of the transport hears of it.
  const own = new Set<unknown>([...Object.values(servers), socket.server]);
  const finished = (message: unknown) => {
    const { server, request } = message as { server: unknown; request: IncomingMessage & { restoring?: boolean } };
    if (own.has(server) && request.headers["x-fixture-restore"]) events.push("answered");
  };
  subscribe("http.server.response.finish", finished);
  cleanups.push(() => { unsubscribe("http.server.response.finish", finished); });

  /** Everything any listener ever answered. */
  const answered: string[] = [];
  /** The path, body and headers of one operation on a listener. */
  const message = (listener: Listener, operation: BackupOperationId, input: object, { secret, cookie, key }: Credentials) => {
    const restore: Record<string, string> = operation === "backup.restore" ? { "X-Fixture-Restore": "1" } : {};
    const headers: Record<string, string> = { "Content-Type": "application/json", ...restore, ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      ...(cookie ? { Host: "controller.test", Cookie: `${SESSION_COOKIE}=${cookie}`, Origin: ORIGIN } : {}) };
    if (listener === "mcp") {
      const params = { name: operation.replace(".", "_"), arguments: { ...input, ...(key === undefined ? {} : { idempotencyKey: key }) } };
      return { path: "/mcp/operations", headers: { ...headers, Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/call", params }) };
    }
    return { path: `/api/operations/${operation}`, headers: { ...headers, ...(key === undefined ? {} : { "Idempotency-Key": key }) }, body: JSON.stringify(input) };
  };
  const target = (listener: Listener) => listener === "unix" ? { socketPath: f.paths.adminSocketPath } : { host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port };
  const open = (listener: Listener, { path, headers, body }: { path: string; headers: Record<string, string>; body: string }) => {
    let request!: ClientRequest;
    const reply = new Promise<Answer>((resolve, reject) => {
      request = httpRequest({ ...target(listener), agent: false, path, method: "POST", headers }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try {
            const text = Buffer.concat(chunks).toString("utf8"), parsed = JSON.parse(text || "null") as unknown;
            expect(response.headers["cache-control"], `${listener} ${path}`).toBe("no-store");
            answered.push(text);
            resolve({ status: response.statusCode!, body: parsed });
          } catch (cause) { reject(cause); }
        });
      });
      request.on("error", reject); request.end(body);
    });
    reply.catch(() => undefined);
    return { request, reply };
  };
  /** A tool reply mapped to the status and body the API gives for the same outcome. */
  const mapped = (listener: Listener, reply: Answer): Answer => {
    if (listener !== "mcp" || reply.status !== 200) return reply;
    const { error, result } = reply.body as { error?: { data: PublicOperationError }; result?: { isError?: boolean; structuredContent: { error?: PublicOperationError } } };
    if (error) return { status: error.data.status, body: { error: error.data } };
    return { status: result!.isError ? result!.structuredContent.error!.status : 200, body: result!.structuredContent };
  };
  const start = (listener: Listener, operation: BackupOperationId, input: object, credentials: Credentials = {}) => {
    const { request, reply } = open(listener, message(listener, operation, input, credentials)), answer = reply.then(raw => mapped(listener, raw));
    answer.catch(() => undefined);
    return { request, reply: answer };
  };
  const call = (listener: Listener, operation: BackupOperationId, input: object, credentials: Credentials = {}) => start(listener, operation, input, credentials).reply;
  const ok = async <N extends BackupOperationId>(listener: Listener, operation: N, input: object, credentials: Credentials = {}) => {
    const reply = await call(listener, operation, input, credentials);
    if (reply.status !== 200) throw new Error(`${listener} ${operation}: ${JSON.stringify(reply.body)}`);
    return reply.body as BackupResult<N>;
  };
  const tools = async (credentials: Credentials) => {
    const { headers } = message("mcp", "backup.overview", {}, credentials);
    const reply = await open("mcp", { path: "/mcp/operations", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }) }).reply;
    return (reply.body as { result: { tools: { name: string; annotations?: object; inputSchema: { properties: object } }[] } }).result.tools;
  };

  /** Full authority on a listener: the installation token in token mode, nobody in particular in open mode. */
  const full = (listener: Listener, key?: string): Credentials => ({ ...(mode === "token" && listener !== "unix" ? { secret: f.installationSecret } : {}), ...(key === undefined ? {} : { key }) });
  const human = async (id: string, ...roles: [role: string, projectId: string][]) => {
    const { session } = await f.human(id, roles);
    sessions.set(`c-${id}`, session);
    return { cookie: `c-${id}` };
  };
  const admin = async (id: string) => {
    const credentials = await human(id);
    await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW)); });
    return credentials;
  };
  const agent = async (id: string, ...roles: [role: string, projectId: string][]) => { await f.agent(id, roles); return { secret: f.agents.get(id)! }; };
  /** Standard output, parsed, and the lines of standard error. */
  const cli = async (...args: string[]) => {
    const lines: string[] = [], notes: string[] = [];
    await runBackupCommand([...args, "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory],
      { write: line => { lines.push(line); }, reportError: line => { throw new Error(line); } }, line => { notes.push(line); });
    return { value: JSON.parse(lines.join("\n")) as Record<string, unknown>, notes };
  };
  /** One finished copy of the installation, made by the operator. */
  const copy = async () => {
    const { backupId, operationId } = await ok("unix", "backup.create", {});
    await backups.drain();
    expect(await ok("unix", "backup.status", { operationId })).toMatchObject({ state: "succeeded" });
    return backupId;
  };
  const receipts = () => f.admitted(() => f.database.prepare("SELECT * FROM operation_idempotency WHERE operation_id LIKE 'backup.%' ORDER BY idempotency_key").all() as Record<string, unknown>[]);
  /** Every file of the copies, their records and the restore requests, with its size. */
  const files = () => [directory, backups.recordDirectory, `${f.paths.databasePath}.restore-requests`].flatMap(root => existsSync(root)
    ? readdirSync(root, { recursive: true, withFileTypes: true }).map(entry => { const path = join(entry.parentPath, entry.name); return `${path} ${entry.isFile() ? statSync(path).size : "directory"}`; }) : []).sort();
  /** Long enough for a launch that must not happen: it needs one admitted phase. */
  const quiet = async () => { for (let turn = 0; turn < 5; turn++) { await new Promise(resolve => setTimeout(resolve, 10)); await f.admitted(() => undefined); } };
  /** The durable record of the last accepted restore. */
  const handoff = () => (JSON.parse(readFileSync(join(backups.recordDirectory, "handoff.json"), "utf8")) as { payload: { operationId: string; state: string } }).payload;
  /** The wait may include the check of the copy, a process of its own that takes most of a second. */
  const restarted = async () => { await vi.waitFor(() => { expect(restart).toHaveBeenCalled(); }, { timeout: 10_000 }); await quiet(); };
  /** No answer, log line or receipt, beside its own key and principal columns, may hold a host path, a credential, the repository or a request's key. */
  const nothingLeaked = async (...keys: string[]) => {
    const kept = (await receipts()).map(({ idempotency_key: key, principal, ...rest }) => { void key; void principal; return rest; });
    const text = JSON.stringify([answered, f.logs.lines, printed, kept]);
    for (const secret of [f.root, REPOSITORY, "local-admin", "installation:", f.installationSecret, ...f.agents.values(), ...keys]) expect(text, secret).not.toContain(secret);
  };
  return { f, directory, backups, restores, overdue, restart, refused, events, state, hooks, upload, estimate, message, target, start, call, ok, tools, full, human, admin, agent, cli, copy, receipts, files, quiet, handoff, restarted, nothingLeaked };
}
type World = Awaited<ReturnType<typeof world>>;

/** Holds the first `count` restores open after their durable acceptance and before their answer; `lost` ones then fail. */
function heldAnswers(count: number, lost: readonly number[] = []) {
  const holds = Array.from({ length: count }, () => ({ accepted: deferred(), release: deferred() }));
  cleanups.push(() => { for (const { release } of holds) release.resolve(); });
  let turn = 0;
  const ports = (real: BackupOperationPorts): Partial<BackupOperationPorts> => ({
    async restore(...args) {
      const value = await real.restore(...args), own = turn++, hold = holds[own];
      if (hold) { hold.accepted.resolve(); await hold.release.promise; }
      if (lost.includes(own)) throw new Error("EIO FAKE_CAUSE");
      return value;
    },
  });
  return { holds: holds.map(({ accepted, release }) => ({ accepted: accepted.promise, release: () => { release.resolve(); } })), ports };
}
function heldAnswer() {
  const { holds: [hold], ports } = heldAnswers(1);
  return { ...hold!, ports };
}
/** Holds the check of a whole copy, as a large one would. */
function heldVerification(w: World) {
  const release = deferred(), verify = w.backups.catalog.verifyAsync.bind(w.backups.catalog);
  cleanups.push(() => { release.resolve(); });
  const spy = vi.spyOn(w.backups.catalog, "verifyAsync").mockImplementation(async (id, signal) => { await release.promise; return verify(id, signal); });
  return { spy, release: () => { spy.mockRestore(); release.resolve(); } };
}

describe("installation backups on the mounted transports (D3-11)", () => {
  it("lists nine tools, none of which takes a path, and serves the rebind and the worker's calls nowhere", async () => {
    const w = await world("open"), listed = (await w.tools({})).filter(tool => tool.name.startsWith("backup_"));
    expect(listed.map(tool => tool.name)).toEqual(BACKUP_TOOLS);
    for (const tool of listed) expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/path/i);
    expect(listed.filter(tool => "idempotencyKey" in tool.inputSchema.properties).map(tool => tool.name)).toEqual(["backup_create", "backup_remote_retry", "backup_remote_reupload", "backup_restore", "backup_status"]);
    expect(listed.filter(tool => tool.annotations).map(tool => [tool.name, tool.annotations])).toEqual([["backup_restore", { destructiveHint: true }]]);
    const rebind = { from: DESTINATION, targetConfigPath: "/FAKE/restic.json", generation: 1 };
    for (const listener of ["api", "unix", "worker"] as const) expect(await w.call(listener, "backup.remote_rebind", rebind), listener).toEqual(refusal("not_found", 404, "operation_not_found", null));
    expect((await w.call("mcp", "backup.remote_rebind", rebind)).status).toBeGreaterThanOrEqual(400);
    for (const operation of backupOperationIds) expect(await w.call("worker", operation, {}), operation).toEqual(refusal("not_found", 404, "operation_not_found", null));
    const accounts = await world("better-auth");
    expect((await accounts.tools(await accounts.agent("rob", ["reader", "project-a"]))).filter(tool => tool.name.startsWith("backup_"))).toEqual(listed);
  });

  it.each(["open", "token"] as const)("%s: one request under one key on every listener, one answer to each read, and nothing of the host in them", async mode => {
    const w = await world(mode), created = await w.ok("api", "backup.create", {}, w.full("api", "nightly-1"));
    expect(created).toMatchObject({ state: "queued", error: null });
    await w.backups.drain();
    // Full authority is one principal: a lost answer is found again from wherever it asks.
    for (const listener of callers) {
      expect((await w.ok(listener, "backup.create", {}, w.full(listener, "nightly-1"))).operationId, listener).toBe(created.operationId);
      for (const wanted of [{ operationId: created.operationId }, { idempotencyKey: "nightly-1", request: "create" }]) {
        expect(await w.ok(listener, "backup.status", wanted, w.full(listener)), listener).toMatchObject({ kind: "create", operationId: created.operationId, state: "succeeded" });
      }
      for (const wanted of [{ operationId: MISSING }, { idempotencyKey: "nightly-1", request: "restore" }, { idempotencyKey: "nightly-2", request: "create" }]) {
        expect(await w.call(listener, "backup.status", wanted, w.full(listener)), listener).toEqual(refusal("not_found", 404, "backup_not_found", null));
      }
    }
    expect(await w.call("api", "backup.create", { destinationId: "default" }, w.full("api", "nightly-1"))).toEqual(refusal("conflict", 409, "idempotency_conflict", "not_started"));
    for (const [operation, input] of [["backup.overview", {}], ["backup.preview", { backupId: created.backupId }], ["backup.monitor", {}], ["backup.remote_status", {}]] as const) {
      const answers = [];
      for (const listener of callers) answers.push(await w.ok(listener, operation, input, w.full(listener)));
      for (const answer of answers) expect(answer, operation).toEqual(answers[0]);
    }
    expect(await w.ok("api", "backup.overview", {}, w.full("api"))).toMatchObject({ policy: { destinations: [{ id: "default" }], networkActions: ["create", "restore"] }, copies: [{ id: created.backupId, verification: "verified" }], operations: [{ operationId: created.operationId }] });
    expect(await w.ok("api", "backup.preview", { backupId: created.backupId }, w.full("api"))).toMatchObject({ backup: { id: created.backupId }, applicationVersion: "1.2.3", scope: "entire-installation" });
    for (const [operation, input] of [["backup.remote_reupload", { backupId: created.backupId }], ["backup.remote_retry", { backupId: created.backupId, generation: 1 }]] as const) {
      for (const listener of callers) expect(await w.call(listener, operation, input, w.full(listener)), operation).toEqual(refusal("conflict", 409, "remote_backup_not_configured", "not_started"));
    }
    expect((await w.receipts()).map(record => record.state)).toEqual(["completed", "completed"]);
    await w.nothingLeaked("nightly-1");
  }, 30_000);

  it("better-auth: only an administrator reaches the backups; every other account is refused before anything is read or written", async () => {
    const w = await world("better-auth"), ada = await w.admin("ada"), before = w.files();
    const inputs: Partial<Record<BackupOperationId, object>> = {
      "backup.overview": {}, "backup.create": {}, "backup.preview": { backupId: MISSING_COPY }, "backup.restore": restoreInput(MISSING_COPY), "backup.status": { operationId: MISSING },
      "backup.monitor": {}, "backup.remote_status": {}, "backup.remote_reupload": { backupId: MISSING_COPY }, "backup.remote_retry": { backupId: MISSING_COPY, generation: 1 },
    };
    const humans = [await w.human("mia", ["maintainer", "project-a"]), await w.human("sam")], agents = [await w.agent("olaf", ["operator", "project-a"], ["secrets", "project-a"]), await w.agent("rob")];
    for (const [id, input] of Object.entries(inputs)) {
      const operation = id as BackupOperationId;
      for (const human of humans) expect(await w.call("api", operation, input, human), operation).toEqual(denied(operation));
      for (const listener of ["api", "mcp"] as const) {
        for (const agent of agents) expect(await w.call(listener, operation, input, agent), `${listener} ${operation}`).toEqual(denied(operation));
        expect(await w.call(listener, operation, input), `${listener} ${operation}`).toEqual(refusal("unauthenticated", 401, "credential_required", null, "reauthenticate"));
      }
    }
    expect(w.files()).toEqual(before); expect(await w.receipts()).toEqual([]);

    // Each administrator sees every request by its ID, and by key only its own.
    const bob = await w.admin("bob"), { operationId, backupId } = await w.ok("api", "backup.create", {}, { ...ada, key: "ada-1" });
    await w.backups.drain();
    expect(await w.ok("api", "backup.status", { operationId }, bob)).toMatchObject({ state: "succeeded" });
    expect(await w.ok("api", "backup.status", { idempotencyKey: "ada-1", request: "create" }, ada)).toMatchObject({ operationId });
    const missing = await w.call("api", "backup.status", { idempotencyKey: "ada-2", request: "create" }, bob);
    expect(missing).toEqual(refusal("not_found", 404, "backup_not_found", null));
    expect(await w.call("api", "backup.status", { idempotencyKey: "ada-1", request: "create" }, bob)).toEqual(missing);
    expect(await w.ok("api", "backup.preview", { backupId }, ada)).toMatchObject({ backup: { id: backupId } });
    await w.nothingLeaked("ada-1", "account:");
  }, 30_000);

  it("better-auth: an accepted copy whose administrator loses the role before it starts is not made", async () => {
    const w = await world("better-auth"), ada = await w.admin("ada"), gate = deferred();
    cleanups.push(() => { gate.resolve(); });
    w.backups.enqueueExport("gate", 1, () => gate.promise, () => {});
    const { operationId, backupId } = await w.ok("api", "backup.create", {}, ada);
    await w.f.revoke("ada");
    gate.resolve(); await w.backups.drain();
    expect(await w.ok("unix", "backup.status", { operationId })).toMatchObject({ state: "failed", error: "backup_failed" });
    expect(existsSync(join(w.directory, backupId))).toBe(false);
    await w.nothingLeaked();
  });

  it("better-auth: a role lost between the commit and the answer withholds the answer, and the accepted restore is refused when it is overdue", async () => {
    const role: { lose?: () => Promise<void> } = {};
    const w = await world("better-auth", { ports: real => ({
      async restore(...args) { const value = await real.restore(...args); await role.lose?.(); return value; },
    }) });
    const ada = await w.admin("ada"), backupId = await w.copy();
    role.lose = () => w.f.revoke("ada");
    expect(await w.call("api", "backup.restore", restoreInput(backupId), { ...ada, key: "restore-1" })).toEqual(refusal("forbidden", 403, "permission_denied", "committed"));
    // A refusal names no request, so it starts none and ends none.
    await w.quiet();
    expect(w.refused).not.toHaveBeenCalled(); expect(w.handoff()).toMatchObject({ state: "requested", actor: { backupId } });
    w.overdue();
    await vi.waitFor(() => { expect(w.refused).toHaveBeenCalledOnce(); });
    const [operationId, reason] = w.refused.mock.calls[0] as [string, string];
    expect(reason).toBe("backup_forbidden");
    expect(await w.ok("unix", "backup.status", { operationId })).toMatchObject({ kind: "restore", backupId, state: "failed" });
    expect(w.restart).not.toHaveBeenCalled(); expect(w.state.maintenance).toBe(false);
    // The controller goes on, also with another restore.
    await w.copy();
    await w.ok("unix", "backup.restore", restoreInput(backupId));
    await w.restarted();
    expect(w.restart).toHaveBeenCalledOnce();
    await w.nothingLeaked("restore-1");
  });

  it("better-auth: a role lost after the answer refuses the launch, and the controller keeps serving", async () => {
    const w = await world("better-auth"), ada = await w.admin("ada"), backupId = await w.copy();
    w.hooks.beforeLaunch = () => w.f.revoke("ada");
    const accepted = await w.ok("api", "backup.restore", restoreInput(backupId), ada);
    expect(accepted).toMatchObject({ backupId, state: "requested" });
    await vi.waitFor(() => { expect(w.refused.mock.calls).toEqual([[accepted.operationId, "backup_forbidden"]]); });
    expect(w.events).toEqual(["answered"]);
    expect(await w.ok("unix", "backup.status", { operationId: accepted.operationId })).toMatchObject({ state: "failed" });
    await w.copy();
  });
});

describe("a host path (D3-11)", () => {
  it("is refused to the installation token and to an administrator on HTTP and MCP before anything is written", async () => {
    for (const mode of ["token", "better-auth"] as const) {
      const w = await world(mode), path = join(w.f.root, "FAKE_TARGET"), before = w.files();
      const network: [Listener, Credentials][] = mode === "token" ? [["api", w.full("api", "path-1")], ["mcp", w.full("mcp", "path-1")]] : [["api", { ...await w.admin("ada"), key: "path-1" }]];
      for (const [listener, credentials] of network) {
        expect(await w.call(listener, "backup.create", { path }, credentials), listener).toEqual(refusal("forbidden", 403, "backup_path_not_permitted", "not_started"));
        expect(await w.call(listener, "backup.restore", { path, confirmation: RESTORE_CONFIRMATION }, credentials), listener).toEqual(refusal("forbidden", 403, "backup_path_not_permitted", "not_started"));
      }
      await w.quiet();
      expect(existsSync(path)).toBe(false); expect(w.files()).toEqual(before); expect(await w.receipts()).toEqual([]); expect(w.restart).not.toHaveBeenCalled();
      await w.nothingLeaked("path-1", "FAKE_TARGET");
    }
  });

  it("from the operator on the socket makes a copy there; a restore from it needs the controller stopped", async () => {
    const w = await world("token"), path = join(w.f.root, "operator-copy");
    const { value } = await w.cli("create", path, "--idempotency-key", "path-1");
    await w.backups.drain();
    expect(readdirSync(path).sort()).toEqual(["attachments", "manifest.json", "state.sqlite3"]);
    expect((await w.cli("status", String(value.operationId))).value).toMatchObject({ kind: "create", state: "succeeded" });
    expect((await w.ok("unix", "backup.overview", {})).copies).toEqual([]);
    expect(await w.call("unix", "backup.restore", { path, confirmation: RESTORE_CONFIRMATION })).toEqual(refusal("conflict", 409, "backup_offline_required", "not_started"));
    await w.quiet();
    expect(w.events).toEqual(["answered"]); expect(w.state.maintenance).toBe(false);
    await w.nothingLeaked("path-1", "operator-copy");
  });
});

describe("what the operator allows over the network (--backup-ui-actions)", () => {
  it.each([[[]], [["create"]], [["restore"]]] as ("create" | "restore")[][][])("with %j gates the network alone, and never the preview", async uiActions => {
    const w = await world("token", { uiActions, remote: true }), backupId = await w.copy();
    const policy = (action: "create" | "restore") => uiActions.includes(action) ? null : refusal("conflict", 409, "backup_policy", "not_started");
    expect((await w.ok("api", "backup.overview", {}, w.full("api"))).policy.networkActions).toEqual(uiActions);
    for (const listener of callers) expect(await w.ok(listener, "backup.preview", { backupId }, w.full(listener))).toMatchObject({ backup: { id: backupId } });
    for (const [operation, input, action] of [["backup.create", {}, "create"], ["backup.remote_reupload", { backupId }, "create"], ["backup.remote_retry", { backupId, generation: 1 }, "create"], ["backup.restore", restoreInput(backupId), "restore"]] as const) {
      const refused = policy(action);
      if (refused) {
        for (const listener of ["api", "mcp"] as const) expect(await w.call(listener, operation, input, w.full(listener)), `${listener} ${operation}`).toEqual(refused);
        if (operation !== "backup.restore") await w.ok("unix", operation, input);
      } else if (operation !== "backup.restore") for (const listener of ["api", "mcp"] as const) await w.ok(listener, operation, input, w.full(listener));
      await w.backups.drain();
    }
    await w.quiet();
    expect(w.restart).not.toHaveBeenCalled();
    // The operator on the socket is limited by neither.
    await w.ok(uiActions.includes("restore") ? "api" : "unix", "backup.restore", restoreInput(backupId), w.full(uiActions.includes("restore") ? "api" : "unix"));
    await w.restarted();
    expect(w.restart).toHaveBeenCalledOnce();
  }, 30_000);
});

describe("the answer to a restore and its launch", () => {
  it.each(callers)("%s: the whole answer leaves before maintenance, and a repetition starts nothing more", async listener => {
    const w = await world("token"), backupId = await w.copy(), credentials = w.full(listener, "restore-1");
    const accepted = await w.ok(listener, "backup.restore", restoreInput(backupId), credentials);
    expect(accepted).toEqual({ operationId: expect.any(String), backupId, state: "requested", createdAt: expect.any(String) });
    await w.restarted();
    expect(w.events).toEqual(["answered", "maintenance", "restart"]);
    expect(await w.ok(listener, "backup.restore", restoreInput(backupId), credentials)).toEqual(accepted);
    for (const wanted of [{ operationId: accepted.operationId }, { idempotencyKey: "restore-1", request: "restore" }]) {
      expect(await w.ok(listener, "backup.status", wanted, w.full(listener))).toEqual({ ...accepted, kind: "restore", state: "maintenance" });
    }
    // Nothing new starts beside it.
    expect(await w.call(listener, "backup.create", {}, w.full(listener))).toEqual(refusal("busy", 503, "backup_busy", "not_started", "retry"));
    expect(await w.call(listener, "backup.restore", restoreInput(backupId), w.full(listener, "restore-2"))).toEqual(refusal("busy", 503, "backup_busy", "not_started", "retry"));
    await w.quiet();
    expect(w.restart).toHaveBeenCalledOnce();
    await w.nothingLeaked("restore-1", "restore-2");
  }, 30_000);

  const departures = callers.flatMap(listener => (["hangs up", "resets the connection"] as const).map(how => [listener, how] as const));
  it.each(departures)("%s: a caller who %s after the acceptance and before the answer still starts it, once", async (listener, how) => {
    const held = heldAnswer(), w = await world("token", { ports: held.ports }), backupId = await w.copy();
    const { request, reply } = w.start(listener, "backup.restore", restoreInput(backupId), w.full(listener, "restore-1"));
    await held.accepted;
    // A unix socket has no reset; there the connection only ends.
    if (how === "hangs up" || listener === "unix") request.destroy(); else request.socket!.resetAndDestroy();
    await expect(reply).rejects.toThrow();
    await w.quiet();
    expect(w.events).toEqual([]);
    held.release();
    // No answer was given, so none has settled: the restore starts when it is overdue.
    await w.quiet();
    expect(w.events).toEqual([]); expect(w.handoff().state).toBe("requested");
    w.overdue();
    await w.restarted();
    expect(w.events).toEqual(["maintenance", "restart"]);
    // The key finds what became of it.
    expect(await w.ok(listener, "backup.status", { idempotencyKey: "restore-1", request: "restore" }, w.full(listener))).toMatchObject({ kind: "restore", backupId, state: "maintenance" });
    await w.quiet();
    expect(w.restart).toHaveBeenCalledOnce();
  }, 30_000);

  it.each(callers)("%s: a caller who reads late still gets the whole answer, and holds nothing up", async listener => {
    const w = await world("token"), backupId = await w.copy(), { path, headers, body } = w.message(listener, "backup.restore", restoreInput(backupId), w.full(listener));
    const socket = connect(listener === "unix" ? { path: w.f.paths.adminSocketPath } : w.target(listener) as { host: string; port: number });
    cleanups.push(() => { socket.destroy(); });
    socket.pause();
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write(`POST ${path} HTTP/1.1\r\n${Object.entries({ Host: "127.0.0.1", ...headers, "Content-Length": Buffer.byteLength(body), Connection: "close" }).map(([name, value]) => `${name}: ${value}\r\n`).join("")}\r\n${body}`);
    await w.restarted();
    expect(w.events).toEqual(["answered", "maintenance", "restart"]);
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => { socket.on("data", (chunk: Buffer) => { chunks.push(chunk); }); socket.once("end", resolve); socket.once("error", reject); socket.resume(); });
    const text = Buffer.concat(chunks).toString("utf8");
    expect(text).toMatch(/^HTTP\/1\.1 200 /); expect(text).toContain(backupId); expect(text).toMatch(/requested/);
  }, 30_000);

  it.each(callers)("%s: a caller who leaves while the copy is checked has requested nothing", async listener => {
    const w = await world("token"), backupId = await w.copy(), before = w.files(), check = heldVerification(w);
    const { request, reply } = w.start(listener, "backup.restore", restoreInput(backupId), w.full(listener, "restore-1"));
    await vi.waitFor(() => { expect(check.spy).toHaveBeenCalledOnce(); });
    request.destroy();
    await expect(reply).rejects.toThrow();
    await w.quiet();
    check.release();
    await vi.waitFor(async () => { expect(await w.receipts()).toEqual([]); });
    await w.quiet();
    expect(w.events).toEqual([]); expect(w.files().filter(line => !line.includes(".restore-requests"))).toEqual(before);
    expect(await w.call(listener, "backup.status", { idempotencyKey: "restore-1", request: "restore" }, w.full(listener))).toEqual(refusal("not_found", 404, "backup_not_found", null));
    await w.ok(listener, "backup.restore", restoreInput(backupId), w.full(listener, "restore-1"));
    await w.restarted();
    expect(w.restart).toHaveBeenCalledOnce();
  }, 30_000);

  it.each(callers)("%s: a refused request beside it does not start the accepted restore before its own answer", async listener => {
    const held = heldAnswer(), w = await world("token", { ports: held.ports }), backupId = await w.copy();
    const first = w.start(listener, "backup.restore", restoreInput(backupId), w.full(listener, "restore-1"));
    await held.accepted;
    const others: [object, Credentials, Answer | null][] = [
      [restoreInput(backupId), w.full(listener, "restore-2"), refusal("busy", 503, "backup_busy", "not_started", "retry")],
      [restoreInput(backupId), w.full(listener, "restore-1"), refusal("conflict", 409, "request_in_progress", "not_started")],
      [{ backupId, confirmation: "yes" }, w.full(listener), null],
    ];
    for (const [input, credentials, expected] of others) {
      const reply = await w.call(listener, "backup.restore", input, credentials).catch(() => null);
      if (expected) expect(reply).toEqual(expected);
      await w.quiet();
      expect(w.state.maintenance, JSON.stringify(input)).toBe(false);
    }
    w.events.length = 0;
    held.release();
    expect(await first.reply).toMatchObject({ status: 200, body: { state: "requested" } });
    await w.restarted();
    expect(w.events).toEqual(["answered", "maintenance", "restart"]);
  }, 30_000);

  it.each(callers)("%s: the late refusal of an overdue restore does not start the newer one accepted since", async listener => {
    const { holds: [first, second], ports } = heldAnswers(2, [0]), w = await world("token", { ports }), backupId = await w.copy();
    const lost = w.start(listener, "backup.restore", restoreInput(backupId), w.full(listener, "restore-1"));
    await first!.accepted;
    const ended = w.handoff().operationId;
    // Overdue, and refused where it decides again: the controller goes on and accepts the next one.
    const decision = vi.spyOn(w.backups, "permitted").mockReturnValueOnce(false);
    w.overdue();
    await vi.waitFor(() => { expect(w.refused.mock.calls).toEqual([[ended, "backup_forbidden"]]); });
    decision.mockRestore();
    const newer = w.start(listener, "backup.restore", restoreInput(backupId), w.full(listener, "restore-2"));
    await second!.accepted;
    const accepted = w.handoff();
    expect(accepted).toMatchObject({ state: "requested" }); expect(accepted.operationId).not.toBe(ended);
    first!.release();
    expect(await lost.reply).toMatchObject({ body: { error: { category: "outcome_unknown", effect: "unknown" } } });
    await w.quiet();
    expect(w.events).toEqual(["answered"]); expect(w.handoff()).toEqual(accepted); expect(w.restart).not.toHaveBeenCalled();
    second!.release();
    expect(await newer.reply).toMatchObject({ status: 200, body: { operationId: accepted.operationId, state: "requested" } });
    await w.restarted();
    expect(w.events).toEqual(["answered", "answered", "maintenance", "restart"]); expect(w.restart).toHaveBeenCalledOnce();
    // The wait of the newer one ended with its answer.
    w.overdue(); await w.quiet();
    expect(w.restart).toHaveBeenCalledOnce();
    await w.nothingLeaked("FAKE_CAUSE", "restore-1", "restore-2");
  }, 30_000);

  it("better-auth: a request of somebody without the permission, or of another administrator, does not start it either", async () => {
    const held = heldAnswer(), w = await world("better-auth", { ports: held.ports }), ada = await w.admin("ada"), bob = await w.admin("bob"), rob = await w.agent("rob", ["maintainer", "project-a"]);
    const backupId = await w.copy(), first = w.start("api", "backup.restore", restoreInput(backupId), { ...ada, key: "restore-1" });
    await held.accepted;
    for (const listener of ["api", "mcp"] as const) expect(await w.call(listener, "backup.restore", restoreInput(backupId), rob), listener).toEqual(denied("backup.restore"));
    expect(await w.call("api", "backup.restore", restoreInput(backupId))).toMatchObject({ status: 401 });
    expect(await w.call("api", "backup.restore", restoreInput(backupId), { ...bob, key: "restore-1" })).toEqual(refusal("busy", 503, "backup_busy", "not_started", "retry"));
    await w.quiet();
    expect(w.state.maintenance).toBe(false);
    w.events.length = 0;
    held.release();
    expect(await first.reply).toMatchObject({ status: 200, body: { state: "requested" } });
    await w.restarted();
    expect(w.events).toEqual(["answered", "maintenance", "restart"]); expect(w.restart).toHaveBeenCalledOnce();
  }, 30_000);

  it("a refused restore starts nothing and leaves no request", async () => {
    const w = await world("token"), backupId = await w.copy(), damaged = await w.copy(), unreadable = await w.copy();
    writeFileSync(join(w.directory, damaged, "state.sqlite3"), "FAKE_DATABASE", { mode: 0o600 });
    writeFileSync(join(w.directory, unreadable, "manifest.json"), "FAKE_MANIFEST", { mode: 0o600 });
    for (const listener of callers) {
      expect(await w.call(listener, "backup.restore", restoreInput(MISSING_COPY), w.full(listener)), listener).toEqual(refusal("not_found", 404, "backup_not_found", "not_started"));
      expect(await w.call(listener, "backup.restore", restoreInput(damaged), w.full(listener)), listener).toEqual(refusal("unavailable", 503, "backup_failed", "not_started"));
      expect(await w.call(listener, "backup.restore", restoreInput(unreadable), w.full(listener)), listener).toEqual(refusal("conflict", 409, "backup_invalid", "not_started"));
      expect((await w.call(listener, "backup.restore", { backupId, confirmation: "yes" }, w.full(listener))).status, listener).toBeGreaterThanOrEqual(400);
    }
    await w.quiet();
    expect(w.state.maintenance).toBe(false); expect(w.restart).not.toHaveBeenCalled(); expect(w.refused).not.toHaveBeenCalled();
    expect(existsSync(join(w.backups.recordDirectory, "handoff.json"))).toBe(false); expect(w.files().filter(line => /restore-requests\/.*json/.test(line))).toEqual([]);
    await w.nothingLeaked("FAKE_DATABASE", "FAKE_MANIFEST");
  }, 30_000);
});

describe("the check of a whole copy", () => {
  it.each(callers)("%s: a preview takes as long as the operator may allow a check, beside other requests, and leaves nothing behind", async listener => {
    const w = await world("token"), backupId = await w.copy(), before = w.files(), receipts = await w.receipts();
    let check = heldVerification(w);
    const pending = w.start(listener, "backup.preview", { backupId }, w.full(listener));
    await vi.waitFor(() => { expect(check.spy).toHaveBeenCalledOnce(); });
    expect(await w.ok(listener, "backup.monitor", {}, w.full(listener))).toMatchObject({ format: 1 });
    expect(await w.call(listener, "backup.preview", { backupId }, w.full(listener))).toEqual(refusal("busy", 503, "backup_busy", null, "retry"));
    // Beyond the ordinary ten seconds, within the extension.
    w.f.clock.now += BACKUP_VERIFICATION_EXTENSION_MS;
    check.release();
    expect(await pending.reply).toMatchObject({ status: 200, body: { backup: { id: backupId } } });
    check = heldVerification(w);
    const late = w.start(listener, "backup.preview", { backupId }, w.full(listener));
    await vi.waitFor(() => { expect(check.spy).toHaveBeenCalledOnce(); });
    w.f.clock.now += BACKUP_VERIFICATION_EXTENSION_MS + 11_000;
    check.release();
    expect(await late.reply).toMatchObject({ status: 503, body: { error: { category: "unavailable", reason: "release_timed_out", effect: null } } });
    expect(w.files()).toEqual(before); expect(await w.receipts()).toEqual(receipts); expect(existsSync(`${w.f.paths.databasePath}.restore-requests`)).toBe(false);
  }, 30_000);

  it.each(callers)("%s: a restore has the same time; past it, it has requested nothing", async listener => {
    const w = await world("token"), backupId = await w.copy();
    let check = heldVerification(w);
    const late = w.start(listener, "backup.restore", restoreInput(backupId), w.full(listener));
    await vi.waitFor(() => { expect(check.spy).toHaveBeenCalledOnce(); });
    w.f.clock.now += BACKUP_VERIFICATION_EXTENSION_MS + 11_000;
    check.release();
    expect(await late.reply).toMatchObject({ status: 503, body: { error: { reason: "release_timed_out", effect: "not_started" } } });
    await w.quiet();
    expect(w.state.maintenance).toBe(false);
    check = heldVerification(w);
    const pending = w.start(listener, "backup.restore", restoreInput(backupId), w.full(listener));
    await vi.waitFor(() => { expect(check.spy).toHaveBeenCalledOnce(); });
    expect((await w.ok(listener, "backup.overview", {}, w.full(listener))).copies).toHaveLength(1);
    w.f.clock.now += BACKUP_VERIFICATION_EXTENSION_MS;
    check.release();
    expect(await pending.reply).toMatchObject({ status: 200, body: { state: "requested" } });
    await w.restarted();
    expect(w.restart).toHaveBeenCalledOnce();
  }, 30_000);
});

describe("failures and their evidence", () => {
  it.each(callers)("%s: an answer lost after the commit is unknown, and status by the same key tells the outcome", async listener => {
    const w = await world("token", { ports: real => ({
      create(...args) { real.create(...args); throw new Error("EIO FAKE_CAUSE"); },
      async restore(...args) { await real.restore(...args); throw new Error("EIO FAKE_CAUSE"); },
    }) });
    const unknown = { body: { error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } } };
    expect(await w.call(listener, "backup.create", {}, w.full(listener, "create-1"))).toMatchObject(unknown);
    await w.backups.drain();
    const status = await w.ok(listener, "backup.status", { idempotencyKey: "create-1", request: "create" }, w.full(listener));
    expect(status).toMatchObject({ kind: "create", state: "succeeded" });
    expect(await w.call(listener, "backup.create", {}, w.full(listener, "create-1"))).toMatchObject(unknown);
    // Accepted is accepted: the restore starts although nobody learned of it, once its answer is overdue and not before.
    expect(await w.call(listener, "backup.restore", restoreInput(status.backupId!), w.full(listener, "restore-1"))).toMatchObject(unknown);
    await w.quiet();
    expect(w.events).toEqual(["answered"]);
    expect(await w.ok(listener, "backup.status", { idempotencyKey: "restore-1", request: "restore" }, w.full(listener))).toMatchObject({ kind: "restore", state: "requested" });
    w.overdue();
    await w.restarted();
    expect(w.events).toEqual(["answered", "maintenance", "restart"]);
    expect(await w.ok(listener, "backup.status", { idempotencyKey: "restore-1", request: "restore" }, w.full(listener))).toMatchObject({ kind: "restore", state: "maintenance" });
    expect((await w.ok(listener, "backup.overview", {}, w.full(listener))).copies).toHaveLength(1);
    await w.nothingLeaked("FAKE_CAUSE", "EIO", "create-1", "restore-1");
  }, 30_000);

  it("gives the numbers of a limit and nothing of the host", async () => {
    const w = await world("token"), maximum = w.backups.policy.maxBytes;
    w.estimate.mockReturnValueOnce(maximum + 1);
    const { operationId } = await w.ok("api", "backup.create", {}, w.full("api"));
    await w.backups.drain();
    const limit = { reason: "catalog_bytes", current: 0, required: maximum + 1, maximum };
    for (const listener of callers) {
      expect(await w.ok(listener, "backup.status", { operationId }, w.full(listener))).toMatchObject({ state: "failed", error: "backup_limit", limit });
      expect((await w.ok(listener, "backup.overview", {}, w.full(listener))).operations[0]).toMatchObject({ operationId, limit });
    }
    const gate = deferred();
    cleanups.push(() => { gate.resolve(); });
    for (let index = 0; index < w.backups.policy.queueLimit; index++) w.backups.enqueueExport(`gate-${index}`, 1, () => gate.promise, () => {});
    for (const listener of callers) expect(await w.call(listener, "backup.create", {}, w.full(listener))).toEqual(refusal("conflict", 409, "backup_limit_queue", "not_started"));
    gate.resolve(); await w.backups.drain();
    await w.nothingLeaked();
  }, 30_000);

  it("shows a failed transfer without its cause or repository, and retries it once per generation", async () => {
    const w = await world("token", { remote: true });
    w.upload.mockRejectedValueOnce(new Error(`${REPOSITORY}: FAKE_PASSWORD refused`));
    const backupId = await w.copy();
    await w.backups.drain();
    for (const listener of callers) {
      expect(await w.ok(listener, "backup.remote_status", {}, w.full(listener))).toMatchObject({ enabled: true, pending: 1, error: "remote_failed", destinationId: DESTINATION, transfers: [{ backupId, state: "failed", retryGeneration: 0, error: "remote_failed" }] });
    }
    expect(await w.call("api", "backup.remote_retry", { backupId, generation: 3 }, w.full("api"))).toEqual(refusal("conflict", 409, "backup_invalid", "not_started"));
    expect(await w.call("api", "backup.remote_retry", { backupId: MISSING_COPY, generation: 1 }, w.full("api"))).toEqual(refusal("not_found", 404, "backup_not_found", "not_started"));
    const retry = () => w.ok("api", "backup.remote_retry", { backupId, generation: 1 }, w.full("api", "retry-1"));
    const accepted = await retry();
    expect(accepted).toMatchObject({ backupId, retryGeneration: 1 });
    await w.backups.drain();
    expect(await retry()).toEqual(accepted);
    expect(w.upload).toHaveBeenCalledTimes(2);
    expect(await w.ok("mcp", "backup.remote_status", {}, w.full("mcp"))).toMatchObject({ pending: 0, error: null, lastConfirmed: { backupId, snapshotId: SNAPSHOT } });
    await w.nothingLeaked("FAKE_PASSWORD", "retry-1");
  }, 30_000);

  it("delivers the largest overview, above the ordinary response, on every listener", async () => {
    const id = (index: number) => `11111111-0000-4000-8000-${String(index).padStart(12, "0")}`, at = iso(NOW);
    const w = await world("token", { ports: real => ({ overview: () => ({ ...real.overview(),
      copies: Array.from({ length: 1024 }, (_, index) => ({ id: `backup-${id(index)}`, createdAt: at, sizeBytes: Number.MAX_SAFE_INTEGER, compatibility: "unsupported" as const, verification: "unverified" as const, protected: false })),
      operations: Array.from({ length: 50 }, (_, index) => ({ operationId: id(index), backupId: `backup-${id(index)}`, state: "failed" as const, createdAt: at, finishedAt: at, error: "backup_limit" as const, limit: { reason: "filesystem_space" as const, current: 0, required: Number.MAX_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER } })),
    }) }) });
    const answers = [];
    for (const listener of callers) answers.push(await w.ok(listener, "backup.overview", {}, w.full(listener)));
    const bytes = Buffer.byteLength(JSON.stringify(answers[0]));
    expect(bytes).toBeLessThan(BACKUP_OVERVIEW_BYTES); expect(bytes).toBeGreaterThan(200_000); expect(OPERATIONS_HTTP_LIMITS.operationResponseBytes["backup.overview"]).toBe(BACKUP_OVERVIEW_BYTES);
    expect(answers[0]!.copies).toHaveLength(1024);
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });
});

it("the CLI makes, finds, previews and restores a copy through the running controller, and finds a request again by its generated key (D3-11)", async () => {
  const w = await world("better-auth"), created = await w.cli("create");
  expect(created.notes).toEqual([expect.stringMatching(/^Idempotency key: [0-9a-f-]{36}$/)]);
  await w.backups.drain();
  const key = created.notes[0]!.slice("Idempotency key: ".length), backupId = String(created.value.backupId);
  expect((await w.cli("status", "--idempotency-key", key, "--request", "create")).value).toMatchObject({ operationId: created.value.operationId, state: "succeeded" });
  expect((await w.cli("overview")).value).toMatchObject({ copies: [{ id: backupId }] });
  expect((await w.cli("preview", backupId)).value).toMatchObject({ backup: { id: backupId } });
  expect((await w.cli("remote", "status")).value).toMatchObject({ enabled: false });
  const rebind = w.cli("remote", "rebind", "--from", DESTINATION, "--target-config", join(w.f.root, "restic.json"), "--generation", "1");
  await expect(rebind).rejects.toMatchObject({ error: { category: "conflict", reason: "backup_offline_required", effect: "not_started" } });
  const restored = await w.cli("restore", backupId, "--confirm", RESTORE_CONFIRMATION, "--idempotency-key", "restore-1");
  expect(restored).toMatchObject({ value: { backupId, state: "requested" }, notes: [] });
  await w.restarted();
  expect(w.restart).toHaveBeenCalledOnce();
  expect((await w.cli("status", "--idempotency-key", "restore-1", "--request", "restore")).value).toMatchObject({ kind: "restore", state: "maintenance" });
  await w.nothingLeaked(key, "restore-1");
});
