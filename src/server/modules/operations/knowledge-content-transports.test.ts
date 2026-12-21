// test-tier: heavy (network listeners, durable SQLite stores)
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { runKnowledgeOperationCommand } from "@/cli/knowledge-operations";
import { listenAdminSocket } from "@/server/admin-socket";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { acquireControllerLock } from "@/server/controller-lock";
import { importedRecordId } from "@/server/infrastructure/sqlite/knowledge-thread-presentation";
import type { KnowledgeOperationsMutationContext } from "@/server/modules/knowledge";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { createOperationsHttp, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import type { KnowledgeTaskContext } from "@/shared/contracts/knowledge-memory";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { EXPECTED_KNOWLEDGE_AGENT_TOOLS, EXPECTED_KNOWLEDGE_CONTENT_IDS } from "./knowledge-expectations-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture } from "./knowledge-writes-fixture";

/**
 * D3-2b cross-transport conformance of the 26 mounted Knowledge content
 * operations: the real composition (`buildOperationsRuntime`) over the real
 * SQLite store under strict admission, served by the real operations HTTP
 * adapter (API with the managed cookie boundary, and the worker listener), the
 * real operations MCP adapter, and the real admin socket that the operator CLI
 * (`knowledge <name>`) reaches while this suite holds the controller lock.
 * Callers: a maintainer with a provider session (cookie, API), an operator
 * agent (bearer on API and MCP), and the local operator (the CLI over the
 * socket, or a raw socket request).
 *
 * Covered: every operation with a valid input, its released DTO and its
 * author (result fields, history rows, retained records, notifications); one
 * key replayed across MCP and API, and across the CLI and the raw socket; the
 * replay refused after grant loss, reduced to a reader, and answered again
 * once restored; a foreign record answered exactly as a missing one, for the
 * operator too; the worker listener serving none of them. Restored from the
 * retired legacy suite (`src/server/knowledge-transports.test.ts` at
 * ffa0310c, lines 164 to 223) on the new routes: source attribution filtering
 * and pagination of `search`, and one supersession chain with fingerprint
 * parity across task context, both export formats and the export check, with
 * `includeSuperseded` described on MCP.
 *
 * Not covered here: body ceilings, carriage and ownership around the commit
 * point (`knowledge-writes-transports.test.ts`), refusal matrices per slot and
 * stale revisions (`knowledge-content-boundaries.test.ts`), approval
 * provenance (`knowledge-approval.test.ts`), the MCP display-time hold
 * (`knowledge-content-sqlite.test.ts`), offline CLI execution
 * (`knowledge-operations-cli.test.ts`) and the browser client.
 */

const P = "project-a", Q = "project-b";
const AT = iso(NOW);
const ORIGIN = "https://controller.test";
/** Project grants rows, written directly: no release command grants a project role yet. */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, AT),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.restoreAllMocks();
});

type Row = Record<string, unknown>;
type Reply = { status: number; body: Row };
/** One transport's answer: the released DTO, or the five public fields of its refusal. */
type Answer = { ok: true; value: unknown } | { ok: false; error: unknown };
type Caller = { secret: string } | { cookie: string };

const concealedRead: Answer = { ok: false, error: answer("not_found", 404, "resource_not_found", "none", null) };
const concealedWrite: Answer = { ok: false, error: answer("not_found", 404, "resource_not_found", "none", "not_started") };

/** The released DTO of a success; anything else fails with the refusal. */
function value(released: Answer): Row {
  if (!released.ok) throw new Error(`expected a release, got ${JSON.stringify(released.error)}`);
  return released.value as Row;
}
/** The retained value of a released write: exactly `{ value }`. */
function written<T = Row>(released: Answer): T {
  const body = value(released);
  expect(Object.keys(body)).toEqual(["value"]);
  return body.value as T;
}

async function world() {
  const f = await knowledgeFixture("better-auth", { humans: true, grants }); fixtures.push(f);
  const published: string[] = [];
  const composed = buildOperationsRuntime({ ...f.runtimeOptions(), knowledge: { changed: (projectId: string) => { published.push(projectId); } } });
  if (!composed.supported) throw new Error("expected a supported mode");
  type Session = Awaited<ReturnType<KnowledgeFixture["human"]>>["session"];
  const sessions = new Map<string, Session>();
  const runtime: OperationsHttpRuntime = {
    ...composed,
    // The provider's resolution of the managed cookie, controlled here; verification and revalidation stay real.
    resolveSession: headers => {
      const cookie = headers.get("cookie") ?? "", prefix = `${SESSION_COOKIE}=`;
      const session = cookie.startsWith(prefix) ? sessions.get(cookie.slice(prefix.length)) : undefined;
      return { result: Promise.resolve(session ? { session } : null), settled: Promise.resolve() } as unknown as ReturnType<typeof composed.resolveSession>;
    },
  };
  const ports = {} as Record<"api" | "worker" | "mcp", number>;
  const listen = async (name: keyof typeof ports, handler: (request: IncomingMessage, response: ServerResponse) => void) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    ports[name] = (server.address() as AddressInfo).port;
  };
  for (const listener of ["api", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime, listener, ...(listener === "api" ? { cookieBoundary: { origin: ORIGIN, cookieBytes: 8192 } } : {}) });
    await listen(listener, (request, response) => { void adapter.handle(request, response); });
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); });
  }
  const mcpAdapter = createOperationsMcp({ runtime });
  await listen("mcp", (request, response) => { void mcpAdapter.handle(request, response); });
  cleanups.push(async () => { mcpAdapter.stop(); await mcpAdapter.drain(); });
  // The controller's lock and private socket at the installation's own paths: the CLI finds a running owner.
  const lock = acquireControllerLock(f.paths.controllerLockPath);
  cleanups.push(() => lock.release());
  const adminSocket = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), runtime);
  cleanups.push(() => adminSocket.close());

  const send = (target: { port: number } | { socketPath: string }, path: string, body: string, headers: Record<string, string>) => new Promise<Reply>((resolve, reject) => {
    const call = httpRequest({ ...("socketPath" in target ? { socketPath: target.socketPath } : { host: "127.0.0.1", port: target.port }), path, method: "POST", headers }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Row }); } catch (cause) { reject(cause); }
      });
    });
    call.on("error", reject); call.end(body);
  });
  const headersOf = (caller: Caller | null, key?: string): Record<string, string> => ({
    "Content-Type": "application/json",
    ...(caller && "secret" in caller ? { Authorization: `Bearer ${caller.secret}` } : {}),
    ...(caller && "cookie" in caller ? { Host: "controller.test", Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${caller.cookie}` } : {}),
    ...(key !== undefined ? { "Idempotency-Key": key } : {}),
  });
  const decodeHttp = (reply: Reply): Answer => {
    if (reply.status === 200) return { ok: true, value: reply.body };
    expect((reply.body.error as Row | undefined)?.status).toBe(reply.status);
    return { ok: false, error: reply.body.error };
  };
  const path = (name: string) => `/api/operations/knowledge.${name}`;
  /** One operation on the API listener; `key` is the Idempotency-Key header. */
  const http = async (name: string, input: Row, caller: Caller, key?: string) =>
    decodeHttp(await send({ port: ports.api }, path(name), JSON.stringify(input), headersOf(caller, key)));
  const worker = async (name: string, input: Row, caller: Caller, key?: string) =>
    decodeHttp(await send({ port: ports.worker }, path(name), JSON.stringify(input), headersOf(caller, key)));
  /** One raw request on the private socket: the local operator, no credential. */
  const unix = async (name: string, input: Row, key?: string) =>
    decodeHttp(await send({ socketPath: f.paths.adminSocketPath }, path(name), JSON.stringify(input), headersOf(null, key)));
  let rpcId = 0;
  /** One `tools/call` of `knowledge_<name>`; `key` is the reserved idempotencyKey argument. */
  const mcp = async (name: string, input: Row, secret: string, key?: string): Promise<Answer> => {
    const message = { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: `knowledge_${name}`, arguments: key === undefined ? input : { ...input, idempotencyKey: key } } };
    const reply = await send({ port: ports.mcp }, "/mcp/operations", JSON.stringify(message),
      { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${secret}` });
    if (reply.status !== 200) return { ok: false, error: reply.body.error };
    const body = reply.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: Row } };
    if (body.error) return { ok: false, error: body.error.data };
    if (body.result?.isError) return { ok: false, error: body.result.structuredContent?.error };
    return { ok: true, value: body.result?.structuredContent };
  };
  /** `knowledge <name> --json INPUT` as the operator: exactly one printed DTO or one refusal. */
  const cli = async (name: string, input: Row, key?: string): Promise<Answer> => {
    const lines: string[] = [], errors: string[] = [];
    const args = [name, "--json", JSON.stringify(input), ...(key === undefined ? [] : ["--idempotency-key", key]),
      "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory];
    let thrown: unknown;
    try { await runKnowledgeOperationCommand(args, { write: line => { lines.push(line); }, reportError: line => { errors.push(line); } }); }
    catch (error) { thrown = error; }
    if (thrown === undefined && errors.length === 0) {
      expect(lines, name).toHaveLength(1);
      return { ok: true, value: JSON.parse(lines[0]!) };
    }
    expect(lines, name).toEqual([]);
    const refusals = [...errors.map(line => (JSON.parse(line) as { error: unknown }).error),
      ...(thrown === undefined ? [] : [(thrown as { error?: unknown }).error ?? thrown])];
    expect(refusals, name).toHaveLength(1);
    return { ok: false, error: refusals[0] };
  };
  /** The same request on API and MCP as an agent, and on the CLI as the operator: one answer. */
  const everywhere = async (name: string, input: Row, secret: string): Promise<Answer> => {
    const viaHttp = await http(name, input, { secret });
    expect(await mcp(name, input, secret), `${name} on MCP`).toEqual(viaHttp);
    expect(await cli(name, input), `${name} on the CLI`).toEqual(viaHttp);
    return viaHttp;
  };
  const client = async (secret: string) => {
    const c = new Client({ name: "knowledge-content", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${ports.mcp}/mcp/operations`), { requestInit: { headers: { Authorization: `Bearer ${secret}` } } }));
    return c;
  };
  const agent = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]>): Promise<{ secret: string }> => {
    await f.agent(id, roles);
    return { secret: f.agents.get(id)! };
  };
  /** A human with a fresh provider session behind cookie `c-<id>`. */
  const person = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]>): Promise<{ cookie: string }> => {
    const h = await f.human(id, roles);
    sessions.set(`c-${id}`, h.session);
    return { cookie: `c-${id}` };
  };
  /** History of project A as `kind operation principal method`, in write order. */
  const history = (projectId = P) => f.admitted(() => (f.database.prepare(
    "SELECT record_kind,operation,principal_id,authentication_method FROM knowledge_history WHERE project_id=? ORDER BY id").all(projectId) as Row[])
    .map(row => `${String(row.record_kind)} ${String(row.operation)} ${String(row.principal_id)} ${String(row.authentication_method)}`));
  return { f, published, http, worker, unix, mcp, cli, everywhere, client, agent, person, history };
}

describe("Knowledge content operations on HTTP, MCP and the operator CLI (D3-2b)", () => {
  it("runs all 26 with their released DTOs and authors, and replays one key across transports", async () => {
    const w = await world();
    const ada = await w.person("ada", [["maintainer", P]]);
    const bot = await w.agent("bot", [["operator", P]]);
    const used = new Set<string>();
    const write = <T = Row>(name: string, released: Answer): T => { used.add(name); return written<T>(released); };

    // The discussion every write hangs from: the separately mounted knowledge.create_thread.
    const thread = value(await w.http("create_thread", { projectId: P, title: "Release plan", body: "Ship the release." }, bot, "w-00")).thread as Row;
    const TH = thread.id as string;

    // create_reply on MCP; the same key on the API replays it.
    const replyInput = { projectId: P, threadId: TH, body: "  Looks ready.  " };
    const replied = await w.mcp("create_reply", replyInput, bot.secret, "w-01");
    const reply = write("create_reply", replied);
    const R = reply.id as string;
    expect(reply).toEqual({ id: R, projectId: P, threadId: TH, body: "Looks ready.", revision: 1, createdBy: "bot", createdAt: AT, updatedAt: AT });
    expect(await w.http("create_reply", replyInput, bot, "w-01")).toEqual(replied);

    // create_task by the operator CLI; the same key on the raw socket and the CLI replays it.
    const taskInput = { projectId: P, title: "Ship the release", description: "Deliver version 2.", priority: "next" };
    const tasked = await w.cli("create_task", taskInput, "w-02");
    const task = write("create_task", tasked);
    const T = task.id as string;
    expect(task).toEqual({ id: T, projectId: P, title: "Ship the release", description: "Deliver version 2.", status: "open", priority: "next", revision: 1,
      createdBy: OPERATOR_PRINCIPAL_ID, createdAt: AT, updatedAt: AT });
    expect(await w.unix("create_task", taskInput, "w-02")).toEqual(tasked);
    expect(await w.cli("create_task", taskInput, "w-02")).toEqual(tasked);

    // task_from_thread by the human on the API: a task and its derived_from relation.
    const derived = write<{ task: Row; relation: Row }>("task_from_thread",
      await w.http("task_from_thread", { projectId: P, threadId: TH, title: "Write the notes", description: "Summarize the thread." }, ada, "w-03"));
    const T2 = derived.task.id as string;
    expect(derived).toEqual({
      task: { id: T2, projectId: P, title: "Write the notes", description: "Summarize the thread.", status: "open", priority: "later", revision: 1,
        createdBy: "ada", createdAt: AT, updatedAt: AT },
      relation: { id: expect.any(String), projectId: P, type: "derived_from", sourceKind: "task", sourceId: T2, targetKind: "thread", targetId: TH, revision: 1,
        createdBy: "ada", createdAt: AT },
    });

    // update_task on the API; the same key on MCP replays it. The creator stays the operator.
    const updateInput = { projectId: P, taskId: T, expectedRevision: 1, title: "Ship the release", description: "Deliver version 2 today.", priority: "now", status: "in_progress" };
    const updatedAnswer = await w.http("update_task", updateInput, bot, "w-04");
    const updated = write("update_task", updatedAnswer);
    expect(updated).toEqual({ ...task, description: "Deliver version 2 today.", priority: "now", status: "in_progress", revision: 2 });
    expect(await w.mcp("update_task", updateInput, bot.secret, "w-04")).toEqual(updatedAnswer);

    // Memories: two decisions approved by the human, the first superseded by the operator; a note updated, archived and restored.
    const cite = { kind: "task", id: T, revision: 2 };
    const decision = (title: string, body: string) => ({ projectId: P, title, body, category: "decision", tags: ["release"], legacyId: null, sources: [cite] });
    const approval = { revision: 2, principalId: "ada", approvedAt: AT };
    const d1 = write("create_memory", await w.http("create_memory", decision("Release on Friday", "We release on Friday."), ada, "w-05"));
    const D1 = d1.id as string;
    expect(d1).toEqual({ id: D1, projectId: P, title: "Release on Friday", body: "We release on Friday.", category: "decision", tags: ["release"], legacyId: null,
      sources: [cite], status: "active", supersededBy: null, approval: null, revision: 1, createdBy: "ada", createdAt: AT, updatedAt: AT });
    const a1 = write("approve_memory", await w.http("approve_memory", { projectId: P, memoryId: D1, expectedRevision: 1 }, ada, "w-06"));
    expect(a1).toEqual({ ...d1, revision: 2, approval });
    const d2 = write("create_memory", await w.mcp("create_memory", decision("Release on Monday", "We move the rollout to Monday."), bot.secret, "w-07"));
    const D2 = d2.id as string;
    expect(d2).toMatchObject({ title: "Release on Monday", revision: 1, approval: null, createdBy: "bot" });
    const a2 = write("approve_memory", await w.http("approve_memory", { projectId: P, memoryId: D2, expectedRevision: 1 }, ada, "w-08"));
    expect(a2).toEqual({ ...d2, revision: 2, approval });
    const s1 = write("supersede_memory", await w.cli("supersede_memory", { projectId: P, memoryId: D1, expectedRevision: 2, replacementId: D2, replacementRevision: 2 }, "w-09"));
    expect(s1).toEqual({ ...a1, status: "superseded", supersededBy: { id: D2, revision: 2 }, revision: 3 });
    const note = { projectId: P, title: "Rollback notes", body: "Keep the previous build.", category: "note", tags: [], legacyId: "L-7", sources: [cite] };
    const n1 = write("create_memory", await w.mcp("create_memory", note, bot.secret, "w-10"));
    const N1 = n1.id as string;
    const n1u = write("update_memory", await w.http("update_memory", { ...note, memoryId: N1, expectedRevision: 1, body: "Keep the previous build for a day." }, bot, "w-11"));
    expect(n1u).toEqual({ ...n1, body: "Keep the previous build for a day.", revision: 2 });
    const archived = write("archive_memory", await w.cli("archive_memory", { projectId: P, memoryId: N1, expectedRevision: 2 }, "w-12"));
    expect(archived).toEqual({ ...n1u, status: "archived", revision: 3 });
    const restored = write("restore_memory", await w.mcp("restore_memory", { projectId: P, memoryId: N1, expectedRevision: 3 }, bot.secret, "w-13"));
    expect(restored).toEqual({ ...n1u, status: "active", revision: 4 });

    // update_task_state by the human: the server adds the format, revision, status and author.
    const state = {
      declaredBy: "Ada", changeNote: "Merged; deployment pending",
      outcome: { known: true, text: "Merged to main", sources: [{ kind: "reply", id: R, revision: 1 }] },
      blockers: [],
      nextStep: { known: true, action: "Schedule deployment", actor: "owner", sources: [{ kind: "memory", id: N1, revision: 4 }] },
      ownerDecision: { state: "recorded", decisionRef: { id: D2, revision: 2 } },
      delivery: { merge: { applies: false }, ci: { known: false, reason: "Not recorded" }, review: { applies: false }, evidence: { applies: false }, deploy: { applies: false } },
    };
    const stated = write<{ task: Row; state: Row }>("update_task_state", await w.http("update_task_state", { projectId: P, taskId: T, expectedRevision: 2, state }, ada, "w-14"));
    expect(stated).toEqual({ task: { ...updated, revision: 3 }, state: { ...state, formatVersion: 1, taskRevision: 3, statusAtWrite: "in_progress", writtenAt: AT,
      writtenBy: { principalId: "ada", authenticationMethod: "provider_session" } } });

    // Every effect once, attributed to its caller and method; replays wrote nothing and published nothing.
    const by = { bot: "bot agent_token", ada: "ada provider_session", operator: `${OPERATOR_PRINCIPAL_ID} local_socket` };
    expect(await w.history()).toEqual([
      `thread created ${by.bot}`, `reply created ${by.bot}`, `task created ${by.operator}`, `task created ${by.ada}`, `relation linked ${by.ada}`,
      `task updated ${by.bot}`, `memory created ${by.ada}`, `memory approved ${by.ada}`, `memory created ${by.bot}`, `memory approved ${by.ada}`,
      `memory superseded ${by.operator}`, `memory created ${by.bot}`, `memory updated ${by.bot}`, `memory archived ${by.operator}`, `memory updated ${by.bot}`,
      `task updated ${by.ada}`,
    ]);
    const principal = { bot: "account:bot", ada: "account:ada", operator: "operator" };
    expect(await w.f.records()).toEqual(([
      ["w-00", principal.bot], ["w-01", principal.bot], ["w-02", principal.operator], ["w-03", principal.ada], ["w-04", principal.bot],
      ["w-05", principal.ada], ["w-06", principal.ada], ["w-07", principal.bot], ["w-08", principal.ada], ["w-09", principal.operator],
      ["w-10", principal.bot], ["w-11", principal.bot], ["w-12", principal.operator], ["w-13", principal.bot], ["w-14", principal.ada],
    ] as const).map(([key, who]) => `${key} ${who} completed`));
    expect(w.published).toEqual(Array.from({ length: 15 }, () => P));
    expect(await w.f.legacyIdempotency()).toBe(0);

    // The fifteen reads: the same DTO for the agent on API and MCP and for the operator on the CLI.
    const read = async (name: string, input: Row): Promise<Row> => { used.add(name); return value(await w.everywhere(name, input, bot.secret)); };
    expect(await read("thread", { projectId: P, threadId: TH })).toEqual({ ...thread, presentation: expect.objectContaining({ replyCount: 1 }) });
    expect((await read("threads", { projectId: P })).items).toEqual([expect.objectContaining({ id: TH })]);
    expect(await read("reply", { projectId: P, replyId: R })).toEqual(reply);
    expect(await read("replies", { projectId: P, threadId: TH })).toMatchObject({ items: [reply], nextOffset: null });
    expect(await read("task", { projectId: P, taskId: T })).toEqual(stated.task);
    expect((await read("tasks", { projectId: P, status: "in_progress" })).items)
      .toEqual([expect.objectContaining({ id: T, revision: 3, createdBy: OPERATOR_PRINCIPAL_ID })]);
    expect((await read("relations", { projectId: P, recordKind: "thread", recordId: TH })).items)
      .toEqual([expect.objectContaining({ ...derived.relation, destination: expect.objectContaining({ kind: "task", id: T2 }) })]);
    const taskHistory = (await read("history", { projectId: P, recordKind: "task", recordId: T })).items as Row[];
    expect(taskHistory.map(item => `${String(item.revision)} ${String(item.operation)} ${String(item.principalId)} ${String(item.authenticationMethod)}`).sort())
      .toEqual([`1 created ${by.operator}`, `2 updated ${by.bot}`, `3 updated ${by.ada}`]);
    expect(((await read("memories", { projectId: P, includeInactive: true })).items as Row[]).map(item => item.id).sort()).toEqual([D1, D2, N1].sort());
    expect(await read("memory", { projectId: P, memoryId: D1 })).toEqual(s1);
    expect(((await read("search", { projectId: P, query: "Monday", kind: "memory" })).items as Row[]).map(hit => hit.id)).toEqual([D2]);
    const scope = { projectId: P, taskId: T, includeSuperseded: true };
    const context = await read("task_context", scope) as unknown as KnowledgeTaskContext;
    expect(context.decisions.map(item => item.id)).toEqual([D2]);
    expect(context.supersessionHistory?.chains).toEqual([{ decisionId: D2, predecessors: [expect.objectContaining({ id: D1, status: "superseded" })], truncated: false }]);
    expect(await read("check_context_export", { ...scope, fingerprint: context.fingerprint }))
      .toEqual({ current: true, fingerprint: context.fingerprint, generatedAt: context.generatedAt });
    const view = await read("task_state", { projectId: P, taskId: T });
    expect(view).toMatchObject({ state: stated.state, stateUnreadable: false });
    expect(view.replyThreadIds).toEqual([{ replyId: R, threadId: TH }]);
    // export_context needs knowledge:export: the human on the API and the operator agree; the operator agent is refused.
    used.add("export_context");
    const exportInput = { ...scope, format: "json" };
    const exported = await w.http("export_context", exportInput, ada);
    expect(await w.cli("export_context", exportInput)).toEqual(exported);
    expect(JSON.parse(value(exported).content as string)).toEqual(context);
    expect(value(exported).fingerprint).toBe(context.fingerprint);
    expect(await w.mcp("export_context", exportInput, bot.secret)).toEqual({ ok: false, error: answer("forbidden", 403, "permission_denied", "none", null) });

    expect(await w.history()).toHaveLength(16);
    expect(w.published).toHaveLength(15);
    // Content operations only: the attachment family (D3-2c) has its own suites.
    expect([...used].map(name => `knowledge.${name}`).sort()).toEqual([...EXPECTED_KNOWLEDGE_CONTENT_IDS]);
  });

  it("refuses a replay after grant loss on either transport, and answers it again once the grant is back", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    const raw = { projectId: P, title: "Ship", description: "Deliver it." };
    const first = await w.mcp("create_task", raw, bot.secret, "g-1");
    const task = written(first);
    expect(task).toMatchObject({ projectId: P, title: "Ship", createdBy: "bot", revision: 1 });
    expect(await w.http("create_task", raw, bot, "g-1")).toEqual(first);
    expect(await w.http("create_task", { ...raw, title: "Changed" }, bot, "g-1"))
      .toMatchObject({ ok: false, error: { category: "conflict", status: 409, reason: "idempotency_conflict", effect: "not_started" } });
    // Revoked: the replay and a read are concealed on both transports.
    await w.f.revoke("bot");
    expect(await w.http("create_task", raw, bot, "g-1")).toEqual(concealedWrite);
    expect(await w.mcp("create_task", raw, bot.secret, "g-1")).toEqual(concealedWrite);
    expect(await w.mcp("task", { projectId: P, taskId: task.id }, bot.secret)).toEqual(concealedRead);
    // A reader reads the task, but may not replay the write.
    await w.f.grant("bot", "reader", P);
    expect(await w.mcp("create_task", raw, bot.secret, "g-1")).toEqual({ ok: false, error: answer("forbidden", 403, "permission_denied", "none", "not_started") });
    expect(value(await w.http("task", { projectId: P, taskId: task.id }, bot))).toEqual(task);
    // Restored: the retained result, with no second effect.
    await w.f.grant("bot", "operator", P);
    expect(await w.http("create_task", raw, bot, "g-1")).toEqual(first);
    expect(await w.f.records()).toEqual(["g-1 account:bot completed"]);
    expect(await w.history()).toEqual(["task created bot agent_token"]);
    expect(w.published).toEqual([P]);
  });

  it("answers a foreign record exactly as a missing one on every transport, even for the operator, and the worker serves none", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    const stranger = await w.agent("stranger", [["operator", Q]]);
    const foreign = written(await w.http("create_task", { projectId: Q, title: "Elsewhere", description: "Project B." }, stranger)).id as string;
    for (const taskId of [foreign, "missing-1"]) {
      expect(await w.everywhere("task", { projectId: P, taskId }, bot.secret), taskId).toEqual(concealedRead);
      expect(await w.everywhere("history", { projectId: P, recordKind: "task", recordId: taskId }, bot.secret), taskId).toEqual(concealedRead);
      const update = { projectId: P, taskId, expectedRevision: 1, title: "Moved", description: "Moved here.", priority: "now", status: "open" };
      expect(await w.http("update_task", update, bot), taskId).toEqual(concealedWrite);
      expect(await w.mcp("update_task", update, bot.secret), taskId).toEqual(concealedWrite);
      expect(await w.cli("update_task", update), taskId).toEqual(concealedWrite);
    }
    // The other project itself is concealed from a caller without a grant there; its own operator agent reads it.
    expect(await w.http("task", { projectId: Q, taskId: foreign }, bot)).toEqual(concealedRead);
    expect(await w.mcp("task", { projectId: Q, taskId: foreign }, bot.secret)).toEqual(concealedRead);
    expect(value(await w.mcp("task", { projectId: Q, taskId: foreign }, stranger.secret))).toMatchObject({ id: foreign, projectId: Q, createdBy: "stranger" });
    // The worker listener serves no content operation, read or write, with or without a key.
    const unserved: Answer = { ok: false, error: answer("not_found", 404, "operation_not_found", "none", null) };
    expect(await w.worker("task", { projectId: Q, taskId: foreign }, stranger)).toEqual(unserved);
    expect(await w.worker("create_task", { projectId: Q, title: "Worker", description: "Not here." }, stranger, "k-worker")).toEqual(unserved);
    expect(await w.history(Q)).toEqual(["task created stranger agent_token"]);
    expect(await w.history()).toEqual([]);
    expect(await w.f.records()).toEqual([]);
    expect(w.published).toEqual([Q]);
  });
});

describe("Knowledge content checks restored from the retired legacy transport suite (D3-2b)", () => {
  it("filters search by Hub source attribution with the same pages on HTTP, MCP and the operator CLI, and conceals another project", async () => {
    const w = await world();
    const bot = await w.agent("bot", [["operator", P]]);
    await w.f.agent("seed");
    // An imported task, its discussion and their derived_from link under the importer's stable IDs, and the task's source row.
    const sourceId = "fixture", sourcePath = "docs/backlog/feature/A.json";
    const TH = importedRecordId(P, sourceId, sourcePath, "thread"), TK = importedRecordId(P, sourceId, sourcePath, "task");
    const seeding: KnowledgeOperationsMutationContext = { via: "operations", projectId: P, actor: { principalId: "seed", authenticationMethod: "agent_token" } };
    await w.f.admitted(() => {
      w.f.store.createThread({ id: TH, projectId: P, title: "Discussion", body: "Context", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT }, seeding);
      w.f.store.createTaskFromThread(
        { id: TK, projectId: P, title: "Task", description: "Deliver", status: "open", priority: "later", revision: 1, createdBy: "seed", createdAt: AT, updatedAt: AT },
        { id: importedRecordId(P, sourceId, sourcePath, "task-thread"), projectId: P, type: "derived_from", sourceKind: "task", sourceId: TK, targetKind: "thread", targetId: TH,
          revision: 1, createdBy: "seed", createdAt: AT }, seeding);
      w.f.database.prepare(`INSERT INTO knowledge_import_sources
        (id,project_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,created_at,target_revision)
        VALUES ('legacy-source',?,?,'/source',?,?,'A',?,2,'task',?,?,1)`).run(P, sourceId, "d".repeat(40), sourcePath, "a".repeat(64), TK, AT);
    });
    const search = async (input: Row) => value(await w.everywhere("search", input, bot.secret));
    expect(await search({ projectId: P, legacyId: "A", limit: 1 })).toMatchObject({ items: [{ id: TK, kind: "task" }], nextOffset: 1 });
    expect(await search({ projectId: P, legacyId: "A", limit: 1, offset: 1 })).toMatchObject({ items: [{ id: TH, kind: "thread" }], nextOffset: null });
    expect(await search({ projectId: P, legacyId: "missing" })).toMatchObject({ items: [], nextOffset: null });
    // Attribution covers tasks and their discussions only.
    expect(await search({ projectId: P, legacyId: "A", kind: "memory" })).toMatchObject({ items: [], nextOffset: null });
    // Another project: concealed from the agent on both transports; the operator sees it, without these records.
    const elsewhere = { projectId: Q, legacyId: "A", includeInactive: true };
    expect(await w.http("search", elsewhere, bot)).toEqual(concealedRead);
    expect(await w.mcp("search", elsewhere, bot.secret)).toEqual(concealedRead);
    expect(value(await w.cli("search", elsewhere))).toMatchObject({ items: [], nextOffset: null });
    // An archived project stays searchable by attribution; writes there are a conflict.
    await w.f.setProjectStatus(P, "archived");
    expect(await search({ projectId: P, legacyId: "A" })).toMatchObject({ items: [{ id: TK }, { id: TH }], nextOffset: null });
    expect(await w.http("create_task", { projectId: P, title: "Late", description: "Too late." }, bot))
      .toEqual({ ok: false, error: answer("conflict", 409, "project_archived", "none", "not_started") });
  });

  it("releases one supersession chain and fingerprint on every transport and format, describes includeSuperseded, and refuses the rest", async () => {
    const w = await world();
    const ada = await w.person("ada", [["maintainer", P]]);
    const bot = await w.agent("bot", [["operator", P]]);
    const T = written(await w.mcp("create_task", { projectId: P, title: "Task", description: "History" }, bot.secret)).id as string;
    const memory = { projectId: P, body: "Decision body", category: "decision", tags: [], legacyId: null, sources: [{ kind: "task", id: T, revision: 1 }] };
    const A = written(await w.mcp("create_memory", { ...memory, title: "A" }, bot.secret)).id as string;
    const B = written(await w.mcp("create_memory", { ...memory, title: "B" }, bot.secret)).id as string;
    for (const memoryId of [A, B]) written(await w.http("approve_memory", { projectId: P, memoryId, expectedRevision: 1 }, ada));
    written(await w.http("supersede_memory", { projectId: P, memoryId: A, expectedRevision: 2, replacementId: B, replacementRevision: 2 }, bot));

    const input = { projectId: P, taskId: T, limit: 1, offset: 0, includeSuperseded: true };
    const context = value(await w.everywhere("task_context", input, bot.secret)) as unknown as KnowledgeTaskContext;
    expect(context.supersessionHistory?.chains[0]).toMatchObject({ decisionId: B, predecessors: [expect.objectContaining({ id: A, status: "superseded" })], truncated: false });
    const json = await w.http("export_context", { ...input, format: "json" }, ada);
    expect(await w.cli("export_context", { ...input, format: "json" })).toEqual(json);
    expect(JSON.parse(value(json).content as string).supersessionHistory).toEqual(context.supersessionHistory);
    expect(value(json).fingerprint).toBe(context.fingerprint);
    const markdown = value(await w.cli("export_context", { ...input, format: "markdown" }));
    expect(markdown).toMatchObject({ format: "markdown", fingerprint: context.fingerprint, content: expect.stringContaining("## Superseded history") });
    expect(await w.http("export_context", { ...input, format: "markdown" }, ada)).toEqual({ ok: true, value: markdown });
    expect(value(await w.everywhere("check_context_export", { ...input, fingerprint: context.fingerprint }, bot.secret))).toMatchObject({ current: true, fingerprint: context.fingerprint });

    // The agent's MCP catalogue: every Knowledge tool but the approval (the five D3-2c attachment tools included), and
    // includeSuperseded on the three context tools.
    const tools = (await (await w.client(bot.secret)).listTools()).tools;
    expect(tools.map(tool => tool.name).filter(name => name.startsWith("knowledge_"))).toEqual([...EXPECTED_KNOWLEDGE_AGENT_TOOLS]);
    for (const name of ["knowledge_task_context", "knowledge_export_context", "knowledge_check_context_export"]) {
      const tool = tools.find(each => each.name === name);
      expect(tool?.description, name).toContain("includeSuperseded");
      expect(tool?.inputSchema.properties, name).toHaveProperty("includeSuperseded");
    }

    // A string flag is invalid input on every transport; another project is concealed; export needs knowledge:export.
    const invalid = { ...input, includeSuperseded: "true" };
    const refusedHttp = await w.http("task_context", invalid, bot);
    expect(refusedHttp).toMatchObject({ ok: false, error: { category: "invalid_request", status: 400, effect: null } });
    expect(await w.mcp("task_context", invalid, bot.secret)).toEqual(refusedHttp);
    expect(await w.cli("task_context", invalid)).toMatchObject({ ok: false, error: { category: "invalid_request", status: 400 } });
    expect(await w.mcp("task_context", { ...input, projectId: Q }, bot.secret)).toEqual(concealedRead);
    expect(await w.mcp("export_context", { ...input, format: "json" }, bot.secret)).toEqual({ ok: false, error: answer("forbidden", 403, "permission_denied", "none", null) });
    // Grant loss conceals the context and its check from the agent; the operator still reads the same fingerprint.
    await w.f.revoke("bot");
    expect(await w.mcp("task_context", input, bot.secret)).toEqual(concealedRead);
    expect(await w.http("check_context_export", { ...input, fingerprint: context.fingerprint }, bot)).toEqual(concealedRead);
    expect(value(await w.cli("task_context", input)).fingerprint).toBe(context.fingerprint);
  });
});
