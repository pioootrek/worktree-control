// test-tier: heavy (network listeners, SQLite stores)
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as locks from "../server/controller-lock";
import * as stores from "../server/sqlite-store";
import { listenAdminSocket } from "../server/admin-socket";
import { AuthenticationRequestBudget } from "../server/bootstrap/authentication-request-budget";
import { initializeOperationRetention } from "../server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "../server/bootstrap/operations-runtime";
import { resolveAppPaths } from "../server/paths";
import { ownedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import { runKnowledgeOperationCommand } from "./knowledge-operations";
import { runKnowledgeCommand } from "./knowledge-management";
import { answersKnowledgeRequest } from "./session-describe";

const RealStore = stores.SqliteStateStore;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });

function fixture(mode = "token") {
  const root = mkdtempSync(join(tmpdir(), "cli-knowledge-ops-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const store = new RealStore(paths.databasePath);
  store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: mode as "token" }, "fixture", "fixture");
  const now = new Date().toISOString();
  store.saveKnowledgeProject({ id: "project-a", name: "Alpha", status: "active", revision: 1, createdAt: now, updatedAt: now }, "fixture");
  store.close();
  const lines: string[] = [], errors: string[] = [];
  const output = { write: (line: string) => { lines.push(line); }, reportError: (line: string) => { errors.push(line); } };
  const dirs = ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
  return { root, paths, lines, errors, output, dirs, run: (args: string[]) => runKnowledgeOperationCommand([...args, ...dirs], output) };
}
type Fixture = ReturnType<typeof fixture>;

const options = (store: stores.SqliteStateStore, mode: string) => ({ store, activeMode: mode, now: Date.now,
  logs: { controller: vi.fn() }, projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } }, requestBudget: new AuthenticationRequestBudget(16, 4), provider: null,
  eligibility: { controllerEligible: () => true, providerSessionEligible: () => false }, listeners: { unix: () => true, api: () => true, worker: () => true, mcp: () => true } });

/** A controller owning the lock, with its real admin socket over a retained composition. */
async function controller(f: Fixture) {
  const lock = locks.acquireControllerLock(f.paths.controllerLockPath);
  cleanup.push(() => lock.release());
  const store = new RealStore(f.paths.databasePath);
  cleanup.push(() => store.closeAfterDrain());
  const retention = await initializeOperationRetention({ store, now: Date.now, logs: { controller: vi.fn() } });
  const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...options(store, "token"), retention }));
  cleanup.push(() => server.close());
  return store;
}

/** Holds the lock with a fake socket that answers every request with `answer` (or destroys it). */
async function fakeController(f: Fixture, answer: () => { status: number; body: unknown } | "destroy") {
  const lock = locks.acquireControllerLock(f.paths.controllerLockPath);
  cleanup.push(() => lock.release());
  const requests: Array<{ url: string | undefined; key: string | string[] | undefined; body: string }> = [];
  const fake = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", chunk => chunks.push(chunk as Buffer));
    request.on("end", () => {
      requests.push({ url: request.url, key: request.headers["idempotency-key"], body: Buffer.concat(chunks).toString("utf8") });
      const next = answer();
      if (next === "destroy") { response.socket?.destroy(); return; }
      response.writeHead(next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(next.body));
    });
  });
  await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
  cleanup.push(() => new Promise<void>(resolve => fake.close(() => resolve())));
  return requests;
}

const tasks = (f: Fixture) => {
  const store = new RealStore(f.paths.databasePath);
  try {
    const db = ownedFixtureDatabase(store);
    return db.prepare("SELECT t.title, t.created_by, h.principal_id, h.authentication_method FROM knowledge_tasks t JOIN knowledge_history h ON h.record_id=t.id AND h.record_kind='task' ORDER BY t.title").all();
  } finally { store.close(); }
};
const createTask = (title: string) => ["create_task", "--json", JSON.stringify({ projectId: "project-a", title, description: "Written by the operator." })];
/**
 * The one refusal of a command: written inside the admitted phase that
 * established it (`reportError`) or returned and thrown; never both.
 */
async function refusalOf(f: Fixture, args: string[]): Promise<unknown> {
  const before = f.errors.length;
  let thrown: unknown;
  try { await f.run(args); } catch (error) { thrown = (error as { error?: unknown }).error ?? error; }
  const written = f.errors.splice(before).map(line => JSON.parse(line).error);
  expect(written.length + (thrown === undefined ? 0 : 1)).toBe(1);
  return thrown ?? written[0];
}
const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };

describe("knowledge <name> offline under the controller lock (D3-2b)", () => {
  it.each(["open", "token", "better-auth"])("%s: an unkeyed write runs as the local operator; a keyed one is refused before any effect; reads release the same DTO", async mode => {
    const f = fixture(mode);
    await f.run(createTask("Offline task"));
    expect(f.errors).toEqual([]);
    const written = JSON.parse(f.lines.pop()!);
    expect(written).toEqual({ value: expect.objectContaining({ projectId: "project-a", title: "Offline task", createdBy: "operator", revision: 1 }) });
    // The offline answer is exactly what the socket decoder accepts for this request.
    expect(answersKnowledgeRequest("create_task", { projectId: "project-a", title: "Offline task", description: "Written by the operator." }, written)).toBe(true);
    await f.run([...createTask("Keyed offline task"), "--idempotency-key", "k-1"]);
    expect(f.errors.map(line => JSON.parse(line))).toEqual([{ error: { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" } }]);
    expect(f.lines).toEqual([]);
    await f.run(["task", "--json", JSON.stringify({ projectId: "project-a", taskId: written.value.id })]);
    const read = JSON.parse(f.lines.pop()!);
    expect(read).toEqual(written.value);
    expect(answersKnowledgeRequest("task", { projectId: "project-a", taskId: written.value.id }, read)).toBe(true);
    await f.run(["history", "--json", JSON.stringify({ projectId: "project-a", recordKind: "task", recordId: written.value.id })]);
    expect(JSON.parse(f.lines.pop()!).items).toEqual([expect.objectContaining({ operation: "created", principalId: "operator", authenticationMethod: "local_lock" })]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    expect(tasks(f)).toEqual([{ title: "Offline task", created_by: "operator", principal_id: "operator", authentication_method: "local_lock" }]);
  });

  it("an embedded legacy key and a missing record are the operation's own refusals", async () => {
    const f = fixture();
    expect(await refusalOf(f, ["create_task", "--json", JSON.stringify({ projectId: "project-a", title: "T", description: "D", idempotencyKey: "legacy" })]))
      .toMatchObject({ category: "invalid_request", status: 400 });
    expect(await refusalOf(f, ["create_task", "--json", JSON.stringify({ projectId: "project-a", title: "T", description: "D", createdBy: "someone" })]))
      .toMatchObject({ category: "invalid_request", status: 400 });
    expect(await refusalOf(f, ["task", "--json", JSON.stringify({ projectId: "project-a", taskId: "missing" })]))
      .toMatchObject({ category: "not_found", status: 404, effect: null });
    expect(f.lines).toEqual([]); expect(tasks(f)).toEqual([]);
  });
});

/** `value` with every string equal to `from` replaced by `to`, at any depth. */
function replaced(value: unknown, from: string, to: unknown): unknown {
  if (value === from) return to;
  if (Array.isArray(value)) return value.map(item => replaced(item, from, to));
  if (value !== null && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, replaced(item, from, to)]));
  return value;
}

describe("knowledge <name> answers of real stores (D3-2b)", () => {
  it("accepts each family's real answer only for its own request, project and record", async () => {
    const f = fixture();
    const last = () => JSON.parse(f.lines.pop()!) as Record<string, unknown>;
    const P = "project-a";
    await f.run(["create_thread", "--json", JSON.stringify({ projectId: P, title: "Thread", body: "Body" })]);
    const threadId = (last().thread as { id: string }).id;
    const memoryInput = { projectId: P, title: "Memory", body: "Body", category: "note", tags: ["tag"], legacyId: null, sources: [{ kind: "thread", id: threadId, revision: 1 }] };
    await f.run(["create_memory", "--json", JSON.stringify(memoryInput)]);
    const created = last();
    const memoryId = (created.value as { id: string }).id;
    const reads = [
      ["memory", { projectId: P, memoryId }, "memoryId"],
      ["thread", { projectId: P, threadId }, "threadId"],
      ["relations", { projectId: P, recordId: memoryId, recordKind: "memory" }, null],
    ] as const;
    const answers: Array<[name: Parameters<typeof answersKnowledgeRequest>[0], input: Record<string, unknown>, answer: Record<string, unknown>, record: string | null]> = [
      ["create_memory", memoryInput, created, null],
    ];
    for (const [name, input, record] of reads) {
      await f.run([name, "--json", JSON.stringify(input)]);
      answers.push([name, input, last(), record]);
    }
    expect(f.errors).toEqual([]);
    for (const [name, input, answer, record] of answers) {
      expect(answersKnowledgeRequest(name, input, answer), name).toBe(true);
      // Another project in the request: every slot resolves there, so no row of project-a can be its answer.
      if (name !== "relations") expect(answersKnowledgeRequest(name, { ...input, projectId: "project-b" }, answer), name).toBe(false);
      // Another record in the request.
      if (record !== null) expect(answersKnowledgeRequest(name, { ...input, [record]: "other-record" }, answer), name).toBe(false);
      if (name === "relations") continue;
      // Tampered fields: the row moved to another project, an unlisted top-level field, a field of the wrong type.
      const moved = replaced(answer, P, "project-b");
      expect(JSON.stringify(moved), name).not.toBe(JSON.stringify(answer));
      expect(answersKnowledgeRequest(name, input, moved), name).toBe(false);
      expect(answersKnowledgeRequest(name, input, { ...answer, unlisted: true }), name).toBe(false);
      expect(answersKnowledgeRequest(name, input, replaced(answer, name === "thread" ? threadId : memoryId, 42)), name).toBe(false);
      // Invalid input: the operation's own parse refuses it, so nothing can answer it.
      expect(answersKnowledgeRequest(name, { ...input, unknownField: 1 }, answer), name).toBe(false);
    }

    // Through a socket that answers with the real memory: printed for its own request, refused for another record.
    const memory = answers[1]![2];
    const requests = await fakeController(f, () => ({ status: 200, body: memory }));
    await expect(f.run(["memory", "--json", JSON.stringify({ projectId: P, memoryId: "other-record" })]))
      .rejects.toMatchObject({ error: { category: "unavailable", reason: "admin_invalid_response", effect: null } });
    expect(f.lines).toEqual([]);
    await f.run(["memory", "--json", JSON.stringify({ projectId: P, memoryId })]);
    expect(last()).toEqual(memory);
    expect(requests.map(request => request.url)).toEqual(["/api/operations/knowledge.memory", "/api/operations/knowledge.memory"]);
  });
});

describe("knowledge <name> through the private socket (D3-2b)", () => {
  it("the key is the header, a replay is the same DTO, a changed request conflicts, and nothing runs offline", async () => {
    const f = fixture();
    const store = await controller(f);
    const open = vi.spyOn(RealStore, "open");
    await f.run([...createTask("Socket task"), "--idempotency-key", "k-1"]);
    await f.run([...createTask("Socket task"), "--idempotency-key", "k-1"]);
    const [first, replay] = f.lines.splice(0).map(line => JSON.parse(line));
    expect(replay).toEqual(first);
    expect(first.value).toMatchObject({ title: "Socket task", createdBy: "operator" });
    await expect(f.run([...createTask("Changed"), "--idempotency-key", "k-1"]))
      .rejects.toMatchObject({ error: { category: "conflict", status: 409, reason: "idempotency_conflict", effect: "not_started" } });
    await f.run(["tasks", "--json", JSON.stringify({ projectId: "project-a" })]);
    expect(JSON.parse(f.lines.pop()!).items).toEqual([expect.objectContaining({ id: first.value.id })]);
    // A key that cannot be framed as a header is refused before anything is submitted.
    await expect(f.run([...createTask("Bad key"), "--idempotency-key", "not a key"])).rejects.toMatchObject({ error: { reason: "invalid_idempotency_key", effect: "not_started" } });
    expect(open).not.toHaveBeenCalled(); expect(f.errors).toEqual([]);
    expect(await store.admission.run(() => ownedFixtureDatabase(store).prepare(
      "SELECT t.created_by, h.principal_id, h.authentication_method FROM knowledge_tasks t JOIN knowledge_history h ON h.record_id=t.id AND h.record_kind='task'").all()))
      .toEqual([{ created_by: "operator", principal_id: "operator", authentication_method: "local_socket" }]);
  });

  it("sends exactly the input to the operation's path, never echoes a wrong answer and never retries or falls back offline", async () => {
    const f = fixture();
    const at = new Date().toISOString();
    const other = { id: "task-2", projectId: "project-a", title: "Other", status: "open", priority: "next", revision: 1, createdBy: "operator", createdAt: at, updatedAt: at, description: "D" };
    let next: { status: number; body: unknown } | "destroy" = { status: 200, body: other };
    const requests = await fakeController(f, () => next);
    const open = vi.spyOn(RealStore, "open");
    // A read answered for another record: an invalid response, not printed.
    await expect(f.run(["task", "--json", JSON.stringify({ projectId: "project-a", taskId: "task-1" })]))
      .rejects.toMatchObject({ error: { category: "unavailable", reason: "admin_invalid_response", effect: null } });
    expect(requests.splice(0)).toEqual([{ url: "/api/operations/knowledge.task", key: undefined, body: JSON.stringify({ projectId: "project-a", taskId: "task-1" }) }]);
    // A write answered with another write's DTO, a legacy envelope or a broken socket: an unknown outcome, sent once.
    for (const answer of [{ status: 200, body: { value: other, replayed: true } }, { status: 200, body: { value: { ...other, revision: 2 } } }, "destroy" as const]) {
      next = answer;
      await expect(f.run([...createTask("Other"), "--idempotency-key", "k-2"])).rejects.toMatchObject({ error: unknown });
      expect(requests.splice(0)).toEqual([{ url: "/api/operations/knowledge.create_task", key: "k-2", body: JSON.stringify({ projectId: "project-a", title: "Other", description: "Written by the operator." }) }]);
    }
    // A mutation refusal decodes with its effect.
    next = { status: 409, body: { error: { category: "conflict", status: 409, reason: "project_archived", retry: "none", effect: "not_started" } } };
    await expect(f.run(createTask("Archived"))).rejects.toMatchObject({ error: { reason: "project_archived", effect: "not_started" } });
    expect(f.lines).toEqual([]); expect(open).not.toHaveBeenCalled();
  });

  it("a missing socket under a held lock is not_started for a write and never an offline fallback", async () => {
    const f = fixture();
    const lock = locks.acquireControllerLock(f.paths.controllerLockPath);
    cleanup.push(() => lock.release());
    const open = vi.spyOn(RealStore, "open");
    await expect(f.run(createTask("No socket"))).rejects.toMatchObject({ error: { category: "unavailable", reason: "admin_socket_missing", effect: "not_started" } });
    await expect(f.run(["tasks", "--json", JSON.stringify({ projectId: "project-a" })])).rejects.toMatchObject({ error: { reason: "admin_socket_missing", effect: null } });
    expect(open).not.toHaveBeenCalled();
  });
});

describe("removed and legacy Knowledge commands (D3-2b)", () => {
  it("never reach /api/knowledge for a moved or removed name", async () => {
    const f = fixture();
    const fetch = vi.spyOn(globalThis, "fetch");
    for (const name of ["project", "projects", "create_task", "search", "create_thread"]) {
      await expect(runKnowledgeCommand([name, "--json", "{}"], f.paths), name).rejects.toThrow(/was removed|operations surface/);
    }
    await expect(f.run(["projects"])).rejects.toThrow("knowledge projects was removed. Use: projects list");
    expect(fetch).not.toHaveBeenCalled();
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });
});
