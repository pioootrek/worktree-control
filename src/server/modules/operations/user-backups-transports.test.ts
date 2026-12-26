// test-tier: heavy (network listeners, durable SQLite stores)
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runUserBackupCommand } from "@/cli/user-backup-commands";
import { listenAdminSocket } from "@/server/admin-socket";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { scheduleOwnerRefusal, userBackupPorts } from "@/server/bootstrap/user-backups";
import { acquireControllerLock } from "@/server/controller-lock";
import { BackupOperations, backupPolicySchema, UserSchedules, userBackupPolicySchema } from "@/server/modules/backups";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { USER_BACKUP_TOOLS } from "@/server/transports/user-backup-expectations-fixture";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { userBackupMutationIds, userBackupOperationIds, type UserBackupOperationId } from "@/shared/contracts/user-backup-operations";
import { USER_BACKUP_OVERVIEW_BYTES, USER_EXPORT_ARTIFACT_BYTES, type UserBackupResult } from "@/shared/contracts/user-backup-results";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import type { UserBackupOperationPorts } from "./user-backup-ports";

/**
 * The seven export schedule operations (D3-10) as a caller sees them: the API
 * listener (bearer and provider cookie), `/mcp/operations`, the admin socket,
 * the CLI and the worker listener, through the real composition, ports,
 * schedules, files, store and retention. Every text is synthetic.
 *
 * Covered elsewhere: every decision (`user-backups.test.ts`), the runs, the
 * ledger and its migration (`modules/backups/user-schedules.test.ts`) and the
 * recovery of files (`modules/backups/user-export-recovery.test.ts`).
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
const CONTENT = "FAKE_DISCUSSION_CONTENT", MISSING = "99999999-0000-4000-8000-000000000009";
const settings = { projectId: "project-a", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 5, retainDays: 30 } as const;

type Listener = "api" | "worker" | "mcp" | "unix";
interface Answer { status: number; body: unknown }
interface Credentials { secret?: string; cookie?: string; key?: string }
const refusal = (category: string, status: number, reason: string, effect: string | null, retry = "none"): Answer =>
  ({ status, body: { error: answer(category, status, reason, retry, effect) } });
const effectOf = (operation: string) => userBackupMutationIds.some(id => id === operation) ? "not_started" : null;
const masked = (operation: string) => refusal("not_found", 404, "resource_not_found", effectOf(operation));
const denied = (operation: string) => refusal("forbidden", 403, "permission_denied", effectOf(operation));

async function world(mode: Mode, overrides: Partial<UserBackupOperationPorts> = {}) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  mkdirSync(f.paths.stateDirectory, { recursive: true, mode: 0o700 });
  const directory = join(f.root, "exports");
  await f.agent("writer");
  /** Discussions of a project, written as rows: this suite exports them and never writes them. */
  const discuss = (projectId: string, bodies: string[]) => f.admitted(() => {
    const insert = f.database.prepare("INSERT INTO knowledge_threads VALUES (?,?,?,?,1,'writer',?,?)");
    bodies.forEach((body, index) => insert.run(`${projectId}-${String(index).padStart(4, "0")}`, projectId, "Topic", body, iso(NOW), iso(NOW)));
  });
  await discuss("project-a", [CONTENT]);

  const printed: unknown[] = [];
  const consoles = (["log", "info", "warn", "error", "debug"] as const).map(method => vi.spyOn(console, method).mockImplementation((...args) => { printed.push(...args.map(String)); }));
  cleanups.push(() => { for (const spy of consoles) spy.mockRestore(); });
  const clock = () => f.clock.now;
  const backups = new BackupOperations(backupPolicySchema.parse({ directory: join(f.root, "copies") }), {
    source: f.store, databasePath: f.paths.databasePath, attachmentDirectory: f.paths.knowledgeAttachmentDirectory, applicationVersion: "test",
    estimateBytes: () => f.store.backupEstimateBytes(), permitted: () => false, maintenance: () => false, manageSchedule: false, clock, admission: f.store.admission,
  });
  cleanups.push(() => backups.close());
  const policy = userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: ["project-a", "project-b"], targets: [{ id: "local", directory }], minIntervalSeconds: 60 });
  const schedules = await f.admitted(() => new UserSchedules(policy, backups, {
    refusal: scheduleOwnerRefusal(f.store, () => mode), exportDiscussions: (projectId, bytes) => f.store.exportUserDiscussions(projectId, bytes), clock,
  }));
  cleanups.push(() => schedules.close());

  const composed = buildOperationsRuntime({ ...f.runtimeOptions(), userBackups: { ...userBackupPorts(f.store, schedules), ...overrides } });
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

  /** Everything any listener ever answered, except the successful `user_backup.artifact`. */
  const answered: string[] = [];
  const send = (listener: Listener, path: string, body: unknown, { secret, cookie, key }: Credentials, headers: Record<string, string> = {}, content = false) =>
    new Promise<Answer>((resolve, reject) => {
      const target = listener === "unix" ? { socketPath: f.paths.adminSocketPath } : { host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port };
      const call = httpRequest({ ...target, agent: false, path, method: "POST", headers: {
        "Content-Type": "application/json", ...headers,
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        ...(cookie ? { Host: "controller.test", Cookie: `${SESSION_COOKIE}=${cookie}`, Origin: ORIGIN } : {}),
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try {
            const text = Buffer.concat(chunks).toString("utf8"), parsed = JSON.parse(text || "null") as unknown;
            expect(response.headers["cache-control"], `${listener} ${path}`).toBe("no-store");
            if (!(content && text.includes("\"threads\""))) answered.push(text);
            resolve({ status: response.statusCode!, body: parsed });
          } catch (cause) { reject(cause); }
        });
      });
      call.on("error", reject); call.end(JSON.stringify(body));
    });
  const rpc = (method: string, params: object, credentials: Credentials = {}, content = false) =>
    send("mcp", "/mcp/operations", { jsonrpc: "2.0", id: 9, method, params }, credentials, { Accept: "application/json, text/event-stream" }, content);
  /** One operation on a listener; a tool reply is mapped to the status and body the API gives for the same outcome. */
  const call = async (listener: Listener, operation: UserBackupOperationId, input: object, credentials: Credentials = {}): Promise<Answer> => {
    const content = operation === "user_backup.artifact";
    if (listener !== "mcp") return send(listener, `/api/operations/${operation}`, input, credentials, {}, content);
    const { key, ...caller } = credentials;
    const reply = await rpc("tools/call", { name: operation.replace(".", "_"), arguments: { ...input, ...(key === undefined ? {} : { idempotencyKey: key }) } }, caller, content);
    if (reply.status !== 200) return reply;
    const { error, result } = reply.body as { error?: { data: PublicOperationError }; result?: { isError?: boolean; structuredContent: { error?: PublicOperationError } } };
    if (error) return { status: error.data.status, body: { error: error.data } };
    return { status: result!.isError ? result!.structuredContent.error!.status : 200, body: result!.structuredContent };
  };
  const ok = async <N extends UserBackupOperationId>(listener: Listener, operation: N, input: object, credentials: Credentials = {}) => {
    const reply = await call(listener, operation, input, credentials);
    if (reply.status !== 200) throw new Error(`${listener} ${operation}: ${JSON.stringify(reply.body)}`);
    return reply.body as UserBackupResult<N>;
  };

  /** A human account behind a provider cookie. */
  const human = async (id: string, ...roles: [role: string, projectId: string][]) => {
    const { session } = await f.human(id, roles);
    sessions.set(`c-${id}`, session);
    return { cookie: `c-${id}` };
  };
  const admin = async () => {
    const credentials = await human("ada");
    await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('ada','admin','installation',NULL,?)").run(iso(NOW)); });
    return credentials;
  };
  const agent = async (id: string, ...roles: [role: string, projectId: string][]) => { await f.agent(id, roles); return { secret: f.agents.get(id)! }; };
  const cli = async <N extends UserBackupOperationId>(operation: N, input: object, ...flags: string[]) => {
    const lines: string[] = [];
    await runUserBackupCommand([operation, "--input-stdin", ...flags, "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory],
      { write: line => { lines.push(line); }, reportError: line => { throw new Error(line); } }, (async function* () { yield JSON.stringify(input); })());
    return JSON.parse(lines.join("\n")) as UserBackupResult<N>;
  };
  /** The next interval passes: every due schedule runs to its end. */
  const run = async () => { f.clock.now += 60_000; await f.admitted(() => schedules.tick()); await backups.drain(); };
  const files = () => existsSync(directory) ? readdirSync(directory).sort() : [];
  const receipts = () => f.admitted(() => f.database.prepare("SELECT * FROM operation_idempotency WHERE operation_id LIKE 'user_%' ORDER BY idempotency_key").all() as Record<string, unknown>[]);
  /** No answer, log line or receipt may hold content, a host path or a credential. */
  const nothingLeaked = async () => {
    const text = JSON.stringify([answered, f.logs.lines, printed, await receipts()]);
    for (const secret of [CONTENT, f.root, "user-export-", f.installationSecret, ...f.agents.values()]) expect(text).not.toContain(secret);
  };
  return { f, directory, schedules, discuss, send, rpc, call, ok, human, admin, agent, cli, run, files, receipts, nothingLeaked };
}
type World = Awaited<ReturnType<typeof world>>;
const own = async (w: World, credentials: Credentials) => (await w.ok("api", "user_backup.overview", {}, credentials)).schedules;

describe("export schedules on the mounted transports (D3-10)", () => {
  it("lists the seven tools to full authority and to an account alike, with a key for the two writes", async () => {
    const tools = async (w: World, credentials: Credentials) => ((await w.rpc("tools/list", {}, credentials)).body as {
      result: { tools: { name: string; annotations?: object; inputSchema: { additionalProperties: boolean; properties: object } }[] };
    }).result.tools;
    const ofExports = (tool: { name: string }) => tool.name.startsWith("user_");
    const all = await tools(await world("open"), {}), listed = all.filter(ofExports);
    expect(listed.map(tool => tool.name)).toEqual(USER_BACKUP_TOOLS);
    expect(listed.filter(tool => "idempotencyKey" in tool.inputSchema.properties).map(tool => tool.name)).toEqual(["user_backup_save", "user_export_recovery_cleanup"]);
    // The only destructive hints of the whole catalogue.
    expect(all.filter(tool => tool.annotations).map(tool => [tool.name, tool.annotations])).toEqual(["backup_restore", "storage_cache_delete", "user_export_recovery_cleanup"].map(name => [name, { destructiveHint: true }]));
    expect(listed.every(tool => tool.inputSchema.additionalProperties === false)).toBe(true);
    const w = await world("better-auth");
    expect((await tools(w, await w.agent("rob", ["reader", "project-a"]))).filter(ofExports)).toEqual(listed);
  });

  it("better-auth: an account makes, runs and reads its own schedule; to another account it does not exist", async () => {
    const w = await world("better-auth"), mia = await w.human("mia", ["maintainer", "project-a"]), max = await w.human("max", ["maintainer", "project-a"]);
    const created = await w.ok("api", "user_backup.save", settings, { ...mia, key: "k-1" }), { scheduleId } = created;
    expect(created).toEqual({ scheduleId: expect.any(String), projectId: "project-a", version: 1 });
    // The answer was lost: the same key returns the same schedule. Another key makes another one.
    expect(await w.ok("api", "user_backup.save", settings, { ...mia, key: "k-1" })).toEqual(created);
    const second = await w.ok("api", "user_backup.save", settings, { ...mia, key: "k-2" });
    expect(second.scheduleId).not.toBe(scheduleId);
    expect(await w.ok("api", "user_backup.save", { ...settings, enabled: false, scheduleId: second.scheduleId, expectedVersion: 1 }, mia)).toMatchObject({ version: 2 });
    expect(await w.call("api", "user_backup.save", { ...settings, scheduleId: second.scheduleId, expectedVersion: 1 }, mia)).toEqual(refusal("conflict", 409, "user_backup_changed", "not_started"));
    await w.run();

    const overview = await w.ok("api", "user_backup.overview", {}, mia);
    expect(overview).toMatchObject({ projects: [{ projectId: "project-a", name: "project-a" }], targets: ["local"], remainingSchedules: 2, busy: false });
    expect(overview.schedules.map(each => [each.scheduleId, each.version, each.own, each.owner, each.suspended])).toEqual([
      [scheduleId, 1, true, { kind: "account", accountId: "mia" }, null], [second.scheduleId, 2, true, { kind: "account", accountId: "mia" }, null]]);
    const { results } = await w.ok("api", "user_backup.status", { scheduleId }, mia), executionId = results[0].executionId;
    expect(results).toEqual([{ executionId, scheduleId, projectId: "project-a", version: 1, dueAt: expect.any(String), finishedAt: expect.any(String), state: "succeeded", reason: null, available: true }]);
    expect(await w.ok("api", "user_backup.artifact", { executionId }, mia)).toMatchObject({ executionId, scheduleId, data: { project: { id: "project-a" }, threads: [{ body: CONTENT }], replies: [] } });

    // The other account holds the same role on the same project.
    const foreign = { "user_backup.save": [{ ...settings, scheduleId, expectedVersion: 1 }, { ...settings, scheduleId: MISSING, expectedVersion: 1 }], "user_backup.artifact": [{ executionId }, { executionId: MISSING }] } as const;
    for (const operation of ["user_backup.save", "user_backup.artifact"] as const) {
      for (const input of foreign[operation]) expect(await w.call("api", operation, input, max), operation).toEqual(masked(operation));
    }
    // Its own key of the same name is its own request, never the other account's receipt.
    expect((await w.ok("api", "user_backup.save", settings, { ...max, key: "k-1" })).scheduleId).not.toBe(scheduleId);
    expect((await own(w, max)).map(each => each.owner)).toEqual([{ kind: "account", accountId: "max" }]);
    for (const input of [{}, { scheduleId }, { scheduleId: MISSING }]) expect(await w.ok("api", "user_backup.status", input, max)).toEqual({ results: [], nextCursor: null });
    for (const cursor of [executionId, MISSING]) expect(await w.call("api", "user_backup.status", { cursor }, max)).toEqual(refusal("invalid_request", 400, "invalid_cursor", null));
    await w.nothingLeaked();
  }, 30_000);

  it("better-auth: the local operator sees every schedule; its own is invisible to accounts, and an administrator recovers files without seeing whose they are", async () => {
    const w = await world("better-auth"), mia = await w.human("mia", ["maintainer", "project-a"]), ada = await w.admin();
    const mine = await w.ok("api", "user_backup.save", settings, mia), operators = await w.cli("user_backup.save", settings, "--idempotency-key", "cli-1");
    expect(await w.cli("user_backup.save", settings, "--idempotency-key", "cli-1")).toEqual(operators);
    await w.run();
    const all = await w.cli("user_backup.overview", {});
    expect(all.schedules.map(each => [each.scheduleId, each.own, each.owner])).toEqual([[mine.scheduleId, false, { kind: "account", accountId: "mia" }], [operators.scheduleId, true, { kind: "operator" }]]);
    expect((await own(w, mia)).map(each => each.scheduleId)).toEqual([mine.scheduleId]);
    const { results } = await w.cli("user_backup.status", {}), theirs = results.find(each => each.scheduleId === operators.scheduleId)!;
    expect(results).toHaveLength(2);
    expect(await w.call("api", "user_backup.artifact", { executionId: theirs.executionId }, mia)).toEqual(masked("user_backup.artifact"));

    // The administrator holds no project role: nothing of either schedule, and every file by its execution alone.
    expect(await own(w, ada)).toEqual([]);
    expect(await w.ok("api", "user_backup.status", {}, ada)).toEqual({ results: [], nextCursor: null });
    for (const { executionId } of results) expect(await w.call("api", "user_backup.artifact", { executionId }, ada)).toEqual(masked("user_backup.artifact"));
    expect(await w.call("api", "user_backup.save", { ...settings, scheduleId: mine.scheduleId, expectedVersion: 1 }, ada)).toEqual(masked("user_backup.save"));
    const listed = await w.ok("api", "user_export.recovery_list", {}, ada);
    expect(listed.items.map(item => item.executionId).sort()).toEqual(results.map(each => each.executionId).sort());
    expect(JSON.stringify(listed)).not.toMatch(/project-a|mia|operator/);
    for (const [operation, input] of [["user_export.recovery_list", {}], ["user_export.recovery_preview", { executionId: theirs.executionId }], ["user_export.recovery_cleanup", { executionId: theirs.executionId, confirmation: "0".repeat(64) }]] as const) {
      expect(await w.call("api", operation, input, mia), operation).toEqual(denied(operation));
    }

    const executionId = results.find(each => each.scheduleId === mine.scheduleId)!.executionId, preview = await w.ok("api", "user_export.recovery_preview", { executionId }, ada);
    expect(preview).toMatchObject({ executionId, state: "succeeded", eligible: true });
    const wrong = await w.call("api", "user_export.recovery_cleanup", { executionId, confirmation: "0".repeat(64) }, ada);
    expect(wrong).toMatchObject({ body: { error: { effect: "not_started" } } });
    expect(w.files()).toHaveLength(2);
    const cleaned = { executionId, bytes: preview.bytes }, clean = () => w.ok("api", "user_export.recovery_cleanup", { executionId, confirmation: preview.confirmation }, { ...ada, key: "clean-1" });
    expect(await clean()).toEqual(cleaned);
    expect(await clean()).toEqual(cleaned);
    expect(w.files()).toEqual([`user-export-${theirs.executionId}.json`]);
    expect(await w.call("api", "user_backup.artifact", { executionId }, mia)).toEqual(refusal("not_found", 404, "user_export_not_found", null));
    expect((await w.ok("api", "user_backup.status", {}, mia)).results).toMatchObject([{ executionId, state: "succeeded", available: false }]);
    await w.nothingLeaked();
  }, 30_000);

  it("better-auth: an agent owns no schedule under any role, on the API and MCP alike", async () => {
    const w = await world("better-auth"), mia = await w.human("mia", ["maintainer", "project-a"]);
    const { scheduleId } = await w.ok("api", "user_backup.save", settings, mia);
    await w.run();
    const { executionId } = (await w.ok("api", "user_backup.status", {}, mia)).results[0];
    const inputs: Record<UserBackupOperationId, object> = {
      "user_backup.overview": {}, "user_backup.save": settings, "user_backup.status": {}, "user_backup.artifact": { executionId },
      "user_export.recovery_list": {}, "user_export.recovery_preview": { executionId }, "user_export.recovery_cleanup": { executionId, confirmation: "0".repeat(64) },
    };
    const agents = [await w.agent("rob", ["reader", "project-a"]), await w.agent("olaf", ["operator", "project-a"], ["secrets", "project-a"])], stranger = await w.agent("sam");
    for (const listener of ["api", "mcp"] as const) {
      for (const operation of userBackupOperationIds) {
        expect(await w.call(listener, operation, inputs[operation]), `${listener} ${operation}`).toEqual(refusal("unauthenticated", 401, "credential_required", null, "reauthenticate"));
      }
      for (const agent of [...agents, stranger]) {
        expect(await w.call(listener, "user_backup.save", settings, agent)).toEqual(agent === stranger ? masked("user_backup.save") : denied("user_backup.save"));
        expect(await w.call(listener, "user_backup.save", { ...settings, scheduleId, expectedVersion: 1 }, agent)).toEqual(masked("user_backup.save"));
        expect(await w.call(listener, "user_backup.artifact", { executionId }, agent)).toEqual(masked("user_backup.artifact"));
        for (const operation of ["user_export.recovery_list", "user_export.recovery_preview", "user_export.recovery_cleanup"] as const) {
          expect(await w.call(listener, operation, inputs[operation], agent), `${listener} ${operation}`).toEqual(denied(operation));
        }
        expect(await w.ok(listener, "user_backup.overview", {}, agent)).toMatchObject({ projects: [], schedules: [] });
        expect(await w.ok(listener, "user_backup.status", {}, agent)).toEqual({ results: [], nextCursor: null });
      }
    }
    expect(await own(w, mia)).toHaveLength(1);
    await w.nothingLeaked();
  }, 30_000);

  it("better-auth: a lost role suspends the schedule at its next run, and only its owner's save starts it again", async () => {
    const w = await world("better-auth"), mia = await w.human("mia", ["maintainer", "project-a"]);
    const { scheduleId } = await w.ok("api", "user_backup.save", settings, mia);
    await w.f.revoke("mia");
    await w.run();
    expect(w.files()).toEqual([]);
    const { schedules: [suspended] } = await w.cli("user_backup.overview", {});
    expect(suspended).toMatchObject({ scheduleId, enabled: true, suspended: "permission_lost", nextAt: null, lastResult: { state: "denied", reason: "permission_lost" } });
    // Without the role the account no longer sees it; with the role it does, and nothing has started by itself.
    expect(await own(w, mia)).toEqual([]);
    await w.f.grant("mia", "maintainer", "project-a");
    await w.run();
    expect(w.files()).toEqual([]);
    expect(await own(w, mia)).toMatchObject([{ scheduleId, suspended: "permission_lost" }]);
    expect(await w.ok("api", "user_backup.save", { ...settings, scheduleId, expectedVersion: 1 }, mia)).toMatchObject({ version: 2 });
    await w.run();
    expect(w.files()).toHaveLength(1);
    expect(await own(w, mia)).toMatchObject([{ scheduleId, version: 2, suspended: null, lastResult: { state: "succeeded" } }]);
    // The operator may switch a schedule off, but not run it for an owner who may not export.
    await w.f.revoke("mia");
    expect(await w.call("unix", "user_backup.save", { ...settings, scheduleId, expectedVersion: 2 })).toEqual(refusal("conflict", 409, "schedule_owner_not_permitted", "not_started"));
    expect(await w.cli("user_backup.save", { ...settings, enabled: false, scheduleId, expectedVersion: 2 })).toMatchObject({ version: 3 });
    expect((await w.cli("user_backup.overview", {})).schedules).toMatchObject([{ scheduleId, enabled: false, owner: { kind: "account", accountId: "mia" } }]);
    await w.nothingLeaked();
  }, 30_000);

  it("better-auth: moves a schedule between two projects the account may export, and refuses the replay once one is lost", async () => {
    const w = await world("better-auth"), mia = await w.human("mia", ["maintainer", "project-a"]);
    const { scheduleId } = await w.ok("api", "user_backup.save", settings, mia);
    await w.run();
    const { executionId } = (await w.ok("api", "user_backup.status", {}, mia)).results[0];
    const move = () => w.call("api", "user_backup.save", { ...settings, projectId: "project-b", scheduleId, expectedVersion: 1 }, { ...mia, key: "move-1" });
    expect(await move()).toEqual(masked("user_backup.save"));
    await w.f.grant("mia", "operator", "project-b");
    expect(await move()).toEqual(denied("user_backup.save"));
    await w.f.revoke("mia");
    for (const projectId of ["project-a", "project-b"]) await w.f.grant("mia", "maintainer", projectId);
    const moved = { status: 200, body: { scheduleId, projectId: "project-b", version: 2 } };
    expect(await move()).toEqual(moved);
    expect(await move()).toEqual(moved);
    // The run it made before keeps its project: with the new project alone the account loses its file, and the receipt.
    await w.f.revoke("mia"); await w.f.grant("mia", "maintainer", "project-b");
    expect(await move()).toEqual(masked("user_backup.save"));
    expect(await w.call("api", "user_backup.artifact", { executionId }, mia)).toEqual(masked("user_backup.artifact"));
    expect(await own(w, mia)).toMatchObject([{ scheduleId, projectId: "project-b", version: 2, lastResult: null }]);
    await w.nothingLeaked();
  }, 30_000);

  it.each(["open", "token"] as const)("%s: the installation owns the schedules of every listener, and the CLI does what the API does", async mode => {
    const w = await world(mode), caller = mode === "token" ? { secret: w.f.installationSecret } : {};
    const credentials = (listener: Listener) => listener === "unix" ? {} : caller;
    const made: string[] = [];
    for (const listener of ["api", "mcp", "unix"] as const) {
      const created = await w.ok(listener, "user_backup.save", settings, { ...credentials(listener), key: `create-${listener}` });
      made.push(created.scheduleId);
      // The two network listeners share the installation's keys; the operator on the socket has its own.
      const other = listener === "api" ? "mcp" : listener === "mcp" ? "api" : "unix";
      expect(await w.ok(other, "user_backup.save", settings, { ...credentials(other), key: `create-${listener}` })).toEqual(created);
    }
    await w.run(); await w.run();
    for (const listener of ["api", "mcp", "unix"] as const) {
      const { schedules } = await w.ok(listener, "user_backup.overview", {}, credentials(listener));
      expect(schedules.map(each => [each.scheduleId, each.own, each.owner]), listener).toEqual(made.map(id => [id, true, { kind: "installation" }]));
    }
    expect(await w.cli("user_backup.overview", {})).toEqual((await w.call("api", "user_backup.overview", {}, caller)).body);
    const first = await w.cli("user_backup.status", { limit: 1 });
    expect(first).toEqual(await w.ok("api", "user_backup.status", { limit: 1 }, caller));
    const succeeded = (await w.ok("mcp", "user_backup.status", {}, caller)).results.find(each => each.state === "succeeded")!, target = { executionId: succeeded.executionId };
    const artifact = await w.ok("api", "user_backup.artifact", target, caller);
    expect(artifact.data.threads).toMatchObject([{ body: CONTENT }]);
    expect(await w.ok("mcp", "user_backup.artifact", target, caller)).toEqual(artifact);
    expect(await w.cli("user_backup.artifact", target)).toEqual(artifact);

    const preview = await w.cli("user_export.recovery_preview", target);
    expect(await w.ok("mcp", "user_export.recovery_preview", target, caller)).toEqual(preview);
    expect(await w.ok("api", "user_export.recovery_list", {}, caller)).toEqual(await w.cli("user_export.recovery_list", {}));
    expect(await w.cli("user_export.recovery_cleanup", { ...target, confirmation: preview.confirmation })).toEqual({ ...target, bytes: preview.bytes });
    expect(await w.call("mcp", "user_backup.artifact", target, caller)).toEqual(refusal("not_found", 404, "user_export_not_found", null));
    const receipts = await w.receipts();
    expect(receipts.map(record => record.state)).toEqual(receipts.map(() => "completed"));
    await w.nothingLeaked();
  }, 30_000);

  it("answers a missing, a damaged and a refused export with a fixed code, and names neither the file nor the cause", async () => {
    const w = await world("open");
    await w.ok("api", "user_backup.save", settings);
    await w.run();
    const { executionId } = (await w.ok("api", "user_backup.status", {})).results[0], path = join(w.directory, `user-export-${executionId}.json`), stored = readFileSync(path, "utf8");
    const everywhere = async (expected: Answer) => {
      for (const listener of ["api", "mcp", "unix"] as const) expect(await w.call(listener, "user_backup.artifact", { executionId }), listener).toEqual(expected);
    };
    writeFileSync(path, stored.replace(CONTENT, `${CONTENT}_2`), { mode: 0o600 });
    await everywhere(refusal("unavailable", 503, "user_backups_failed", null));
    renameSync(path, `${path}.moved`);
    await everywhere(refusal("not_found", 404, "user_export_not_found", null));
    for (const [change, reason] of [[{ targetId: "other" }, "user_backup_policy"], [{ projectId: "project-b", retainCount: 11 }, "user_backup_policy"]] as const) {
      expect(await w.call("api", "user_backup.save", { ...settings, ...change })).toEqual(refusal("conflict", 409, reason, "not_started"));
    }
    for (let index = 1; index < 4; index++) await w.ok("api", "user_backup.save", settings);
    expect(await w.ok("api", "user_backup.overview", {})).toMatchObject({ remainingSchedules: 0 });
    expect(await w.call("api", "user_backup.save", settings)).toEqual(refusal("conflict", 409, "user_backup_limit", "not_started"));
    await w.nothingLeaked();
  });

  it("delivers a file of 4 MiB on the API, the socket and MCP", async () => {
    const w = await world("open"), body = "\"\\\n".repeat(10_000);
    // Escapes double the text in the file and again in the MCP text block. The envelope of the file stays below its limit.
    const bodies = Array.from({ length: 69 }, () => body);
    await w.discuss("project-b", [...bodies, "x".repeat(USER_EXPORT_ARTIFACT_BYTES - 69 * 60_000 - 16_000)]);
    await w.ok("api", "user_backup.save", { ...settings, projectId: "project-b" });
    await w.run();
    const result = (await w.ok("api", "user_backup.status", {})).results[0];
    expect(result).toMatchObject({ state: "succeeded", available: true });
    const bytes = readFileSync(join(w.directory, `user-export-${result.executionId}.json`)).length;
    expect(bytes).toBeGreaterThan(USER_EXPORT_ARTIFACT_BYTES - 16_000); expect(bytes).toBeLessThanOrEqual(USER_EXPORT_ARTIFACT_BYTES);
    const answers = [];
    for (const listener of ["api", "unix", "mcp"] as const) answers.push(await w.ok(listener, "user_backup.artifact", { executionId: result.executionId }));
    answers.push(await w.cli("user_backup.artifact", { executionId: result.executionId }));
    expect(answers[0].data.threads.slice(0, 69).every(thread => thread.body === body)).toBe(true);
    for (const answer of answers) expect(JSON.stringify(answer) === JSON.stringify(answers[0])).toBe(true);
  }, 60_000);

  it("delivers the largest overview, above the ordinary response, on the API, the socket and MCP", async () => {
    const uuid = (index: number) => `11111111-0000-4000-8000-${String(index).padStart(12, "0")}`, at = iso(NOW), long = "p".repeat(160);
    const owner = { kind: "account" as const, accountId: "a".repeat(160) };
    const w = await world("open", { overview: () => ({
      policy: { enabled: true, minIntervalSeconds: 60, maxSchedules: 32, maxBytes: 1, timeoutSeconds: 30, queueLimit: 2, retainCount: 10, retainDays: 30 },
      projects: Array.from({ length: 256 }, () => ({ projectId: long, name: "界".repeat(160) })), targets: ["local"], remainingSchedules: 0, busy: false,
      schedules: Array.from({ length: 256 }, (_, index) => ({ ...settings, projectId: long, scheduleId: uuid(index), version: 1, owner, nextAt: at, suspended: null, reason: null, retention: "idle" as const,
        lastResult: { executionId: uuid(index), scheduleId: uuid(index), projectId: long, version: 1, dueAt: at, finishedAt: at, state: "succeeded" as const, reason: null, available: true } })),
    }) });
    const answers = [];
    for (const listener of ["api", "unix", "mcp"] as const) answers.push(await w.ok(listener, "user_backup.overview", {}));
    const bytes = Buffer.byteLength(JSON.stringify(answers[0]));
    expect(bytes).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.responseBytes); expect(bytes).toBeLessThan(USER_BACKUP_OVERVIEW_BYTES);
    expect(answers[0].schedules).toHaveLength(256);
    for (const answer of answers) expect(answer).toEqual(answers[0]);
  });

  it("the worker listener serves none of the seven, and the retired names are no operation", async () => {
    const w = await world("open");
    for (const operation of userBackupOperationIds) expect(await w.call("worker", operation, {}), operation).toEqual(refusal("not_found", 404, "operation_not_found", null));
    for (const name of ["user_backup.command", "user_backup.delete", "user-backups", "user_backup"]) expect(await w.send("api", `/api/operations/${name}`, {}, {}), name).toMatchObject({ status: 404 });
  });
});
