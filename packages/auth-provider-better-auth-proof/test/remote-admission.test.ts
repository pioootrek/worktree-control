import { existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { LinuxWorkerRecoveryHost, SystemRemoteWorkerExecution } from "@/server/infrastructure/git";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { nullLogWriter } from "@/server/log-writer";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { RemoteVerificationAttemptService, RemoteVerificationWorker, WorkerRecoveryService } from "@/server/modules/remote-verification";
import { PreparationError, type EnqueueTestInput } from "@/server/modules/verification";
import { ProcessManager } from "@/server/process-manager";
import { TestJobManager } from "@/server/test-job-manager";
import { createOperationsHttp } from "@/server/transports/operations-http";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { createRemoteVerificationServer } from "@/server/transports/remote-verification-http";
import type { RemoteResult } from "@/shared/contracts/remote-results";
import type { RemoteAssignment, RemotePollResult, RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { ProofFaultInjection } from "../src/index";
import { seedAgentWithToken, seedKnowledgeProject, seedProjectRole, SEED_AUTHOR } from "./account-seeds";
import { loadProof, readCommitted } from "./fixture";
import { exchange, request } from "./server-request";
import { cleanupStrictRoots, closeStrictProof, gate, pauseProvisioning, sleep, strictProof, type StrictProof } from "./strict-fixture";
import { addRegistration } from "../../../tests/support/stored-state";

afterEach(cleanupStrictRoots);
const COMMIT = "a".repeat(40);
const registration = (projectId: string, accountId: string, change: { status?: "active" | "revoked"; presetIds?: string[] } = {}) => [
  { id: "worker", name: "remote", status: change.status ?? "active", accountId, generation: 1, registeredAt: new Date().toISOString(), registeredBy: SEED_AUTHOR.principalId, lastContactAt: null },
  { workerId: "worker", projectId, presetIds: change.presetIds ?? ["node:test"] }, "test",
] as const;

/** The mounted operations of the mode with accounts, on the strict store the real provider shares: API, MCP and worker listener. */
async function mounted(f: Pick<StrictProof, "store" | "run">, now: () => number = Date.now) {
  await activateCoordinationSessions(f.store, "better-auth", now);
  const operations = buildOperationsRuntime({
    store: f.store, activeMode: "better-auth", now, logs: nullLogWriter, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    retention: await initializeOperationRetention({ store: f.store, now, logs: nullLogWriter }),
    listeners: { api: () => true, mcp: () => true, worker: () => true }, eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
  });
  if (!operations.supported) throw new Error("expected a supported mode");
  const http = createOperationsHttp({ runtime: operations, listener: "api" }), mcp = createOperationsMcp({ runtime: operations });
  const api = createServer((incoming, response) => { void http.handle(incoming, response); });
  const worker = createRemoteVerificationServer({ operations, allowLoopbackHttpFixture: true });
  return {
    mcp,
    call: (operation: string, token: string, input: object) => request(api, `/api/operations/${operation}`, token, JSON.stringify(input)).completed,
    /** One exchange of the worker protocol. Without `input` the body stays open. */
    protocol: (operation: "worker.poll" | "worker.report" | "remote_verification.list", token: string, input?: object) =>
      request(worker.server, `/api/operations/${operation}`, token, input && JSON.stringify({ version: 2, workerId: "worker", ...input })),
    close: async () => { http.stop(); mcp.stop(); await Promise.all([http.drain(), mcp.drain(), worker.close()]); },
  };
}

/**
 * Two agents, each with its own token and role: one submits a request for the
 * registered worker, the other is the account that worker signs in with.
 */
async function remote(f: StrictProof, options: { now?: () => number; executorExpiresAt?: string } = {}) {
  const seeded = await f.run(() => {
    f.store.saveAuthenticationPolicy({ ...f.store.getAuthenticationPolicy(), mode: "better-auth" }, "fixture", "fixture");
    const project = seedKnowledgeProject(f.store, "remote");
    const submitter = seedAgentWithToken(f.store, "remote submitter"), executor = seedAgentWithToken(f.store, "remote worker", options.executorExpiresAt ?? null);
    seedProjectRole(f.store, submitter.agentId, project.id, "operator"); seedProjectRole(f.store, executor.agentId, project.id, "executor");
    f.store.saveRemoteWorkerRegistration(...registration(project.id, executor.agentId));
    return { project, submitter, executor };
  });
  const operations = await mounted(f, options.now);
  const submission = { projectId: seeded.project.id, workerId: "worker", presetId: "node:test", commitSha: COMMIT };
  const submitted = await operations.call("remote_verification.submit", seeded.submitter.token, submission);
  expect(submitted).toMatchObject({ status: 200, body: { phase: "pending" } });
  const requestId = submitted.body.requestId as string;
  /** The stored request, its attempt and the last accepted report. */
  const stored = (id = requestId) => f.run(() => {
    const attempt = f.store.findRemoteVerificationAttemptForRequest(id);
    return { phase: f.store.getRemoteVerificationRequest(id)?.phase, attempt, cancellationRequested: f.store.remoteConnection.cancellationRequested(id),
      report: attempt && f.store.remoteConnection.latestReport(attempt.id) };
  });
  const assigned = async () => {
    const poll = await operations.protocol("worker.poll", seeded.executor.token, {}).completed;
    expect(poll.status).toBe(200);
    return (poll.body as unknown as RemotePollResult).assignments;
  };
  return { ...seeded, operations, submission, requestId, stored, assigned };
}

const requests = (f: StrictProof) => readCommitted(f.path, db => (db.prepare("SELECT count(*) n FROM remote_verification_requests").get() as { n: number }).n);

/** A session of the submitter on the operations MCP. */
async function session(r: Awaited<ReturnType<typeof remote>>) {
  let id = 0;
  const send = (handle: string | undefined, method: string, params: object) => exchange(r.operations.mcp, r.submitter.token, handle, { jsonrpc: "2.0", id: ++id, method, params });
  const { handle } = await send(undefined, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "strict-remote", version: "1" } });
  if (!handle) throw new Error("no session");
  const answer = async (name: string, args: object) => (await send(handle, "tools/call", { name, arguments: args })).body!;
  return Object.assign(async (name: string, args: object) => (await answer(name, args)).result!, { answer });
}

/** The real MCP client of an agent, over a loopback listener of the operations MCP. */
async function agentClient(r: Awaited<ReturnType<typeof remote>>, token: string) {
  const server = createServer((incoming, response) => { void r.operations.mcp.handle(incoming, response); });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  let losing: string | null = null;
  const client = new Client({ name: "strict-remote-agent", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/operations`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (losing === null || typeof init?.body !== "string" || (JSON.parse(init.body) as { params?: { name?: string } }).params?.name !== losing) return response;
      // The controller has answered completely; the caller learns nothing of it.
      losing = null; await response.arrayBuffer();
      throw new TypeError("connection lost");
    },
  }));
  const call = async <T>(name: string, args: object) => {
    const result = await client.callTool({ name, arguments: { ...args } });
    expect(result.isError, name).not.toBe(true);
    return result.structuredContent as T;
  };
  return {
    call, tools: async () => new Map((await client.listTools()).tools.map(tool => [tool.name, tool.description ?? ""])),
    list: (input: object) => call<RemoteResult<"remote_verification.list">>("remote_verification_list", input),
    get: (requestId: string) => call<RemoteResult<"remote_verification.get">>("remote_verification_get", { requestId }),
    /** The call is made and answered, and its answer does not arrive. */
    lost: async (name: string, args: object) => { losing = name; await expect(call(name, args)).rejects.toThrow("connection lost"); expect(losing).toBeNull(); },
    close: async () => { await client.close(); server.closeAllConnections(); await new Promise<void>(resolve => { server.close(() => { resolve(); }); }); },
  };
}

describe("finding a request again", () => {
  it("lets an agent recover from lost and uncertain answers with its own MCP tools, without a second request", async () => {
    const f = await strictProof(), r = await remote(f), agent = await agentClient(r, r.submitter.token);
    try {
      // The descriptions are all an agent has to go by.
      const tools = await agent.tools();
      expect(tools.get("remote_verification_submit")).toMatch(/inspect_first, previous_attempt_outcome_unknown included.*do not submit again.*remote_verification_list/);
      expect(tools.get("remote_verification_list")).toMatch(/mine=true.*createdAt.*commitSha.*presetId.*workerId.*remote_verification_get/);
      const matching = async ({ commitSha, presetId, workerId }: typeof r.submission) =>
        (await agent.list({ projectId: r.project.id, mine: true })).items.filter(item => item.commitSha === commitSha && item.presetId === presetId && item.workerId === workerId);
      const recovered = async (submission: typeof r.submission) => {
        const [found, ...others] = await matching(submission);
        expect(others).toEqual([]);
        expect(await agent.get(found!.requestId)).toMatchObject({ ...submission, requestId: found!.requestId, own: true, phase: "pending" });
        return found!.requestId;
      };

      // A cancellation of assigned work: its answer is lost, and the read tells the intent from the end.
      expect(await r.assigned()).toHaveLength(1);
      await agent.lost("remote_verification_cancel", { requestId: r.requestId });
      expect(await agent.get(r.requestId)).toMatchObject({ phase: "assigned", cancellationRequested: true, attempt: { finishedAt: null } });

      // The answer alone was lost: the list names the request the key still answers with.
      const answered = { ...r.submission, commitSha: "b".repeat(40) };
      await agent.lost("remote_verification_submit", { ...answered, idempotencyKey: "lost-answer" });
      expect(requests(f)).toBe(2);
      const first = await recovered(answered);
      expect(await agent.call("remote_verification_submit", { ...answered, idempotencyKey: "lost-answer" })).toMatchObject({ requestId: first });

      // The controller could not record the outcome either: the key never answers, and only the list finds the request.
      await f.run(() => ownedFixtureDatabase(f.store).exec(`CREATE TEMP TRIGGER fixture_lost_outcome BEFORE UPDATE ON main.operation_idempotency
        WHEN NEW.operation_id='remote_verification.submit' AND NEW.state='completed' BEGIN SELECT RAISE(ABORT, 'fixture lost outcome'); END`));
      const uncertain = { ...r.submission, commitSha: "c".repeat(40) };
      await agent.lost("remote_verification_submit", { ...uncertain, idempotencyKey: "lost-outcome" });
      await f.run(() => ownedFixtureDatabase(f.store).exec("DROP TRIGGER temp.fixture_lost_outcome"));
      for (let time = 0; time < 2; time += 1) {
        await expect(agent.call("remote_verification_submit", { ...uncertain, idempotencyKey: "lost-outcome" })).rejects.toMatchObject({ code: -32000,
          data: { category: "outcome_unknown", reason: "previous_attempt_outcome_unknown", retry: "inspect_first", effect: "unknown" } });
      }
      const second = await recovered(uncertain);
      expect(second).not.toBe(first);
      expect(requests(f)).toBe(3);
      await agent.lost("remote_verification_cancel", { requestId: second });
      expect(await agent.get(second)).toMatchObject({ phase: "cancelled", cancellationRequested: true });

      // A new key is a new request, and nothing in the list says which key made which.
      const { requestId } = await agent.call<RemoteResult<"remote_verification.submit">>("remote_verification_submit", { ...answered, idempotencyKey: "deliberate" });
      expect((await matching(answered)).map(item => item.requestId).sort()).toEqual([first, requestId].sort());
      expect(requests(f)).toBe(4);
    } finally { await agent.close(); await r.operations.close(); await closeStrictProof(f); }
  });

  it("shows a project's requests to whoever may submit there, page by page, and nothing to anyone else", async () => {
    const f = await strictProof(), r = await remote(f), projectId = r.project.id;
    const others = await f.run(() => {
      const foreign = seedKnowledgeProject(f.store, "foreign");
      const colleague = seedAgentWithToken(f.store, "colleague"), reader = seedAgentWithToken(f.store, "reader"), outsider = seedAgentWithToken(f.store, "outsider");
      seedProjectRole(f.store, colleague.agentId, projectId, "operator"); seedProjectRole(f.store, reader.agentId, projectId, "reader");
      seedProjectRole(f.store, outsider.agentId, foreign.id, "operator");
      return { foreign, colleague, reader, outsider };
    });
    const list = (token: string, input: object) => r.operations.call("remote_verification.list", token, input);
    const colleague = await agentClient(r, others.colleague.token);
    try {
      const seen = await list(others.colleague.token, { projectId });
      expect(seen).toMatchObject({ status: 200, body: { items: [{ requestId: r.requestId, projectId, own: false, phase: "pending", attempt: null }], nextCursor: null } });
      expect(await colleague.list({ projectId })).toEqual(seen.body);
      for (const { agentId } of [r.submitter, r.executor]) expect(JSON.stringify(seen.body)).not.toContain(agentId);
      expect(await colleague.list({ projectId, mine: true })).toEqual({ items: [], nextCursor: null });
      // What is listed is not thereby the caller's to cancel.
      await expect(colleague.call("remote_verification_cancel", { requestId: r.requestId })).rejects.toMatchObject({ data: { category: "forbidden", reason: "not_submitter", effect: "not_started" } });

      expect(await list(others.reader.token, { projectId })).toMatchObject({ status: 403, body: { error: { category: "forbidden", reason: "permission_denied" } } });
      const hidden = await list(others.outsider.token, { projectId });
      expect(hidden).toMatchObject({ status: 404, body: { error: { category: "not_found", reason: "resource_not_found" } } });
      expect((await list(others.outsider.token, { projectId: "missing-project" })).body).toEqual(hidden.body);
      // A cursor tells nothing about another project's request.
      const cursor = await list(others.outsider.token, { projectId: others.foreign.id, cursor: r.requestId });
      expect(cursor).toMatchObject({ status: 400, body: { error: { category: "invalid_request", reason: "invalid_cursor" } } });
      expect((await list(others.outsider.token, { projectId: others.foreign.id, cursor: "missing-request" })).body).toEqual(cursor.body);
      expect(await list(others.colleague.token, { projectId, submitter: r.submitter.agentId })).toMatchObject({ status: 400, body: { error: { reason: "invalid_remote_input" } } });
      // Not even the worker's own account lists on the listener of the workers.
      expect(await r.operations.protocol("remote_verification.list", r.executor.token, {}).completed).toMatchObject({ status: 404, body: { error: { reason: "operation_not_found" } } });

      // One instant for all: the ID alone orders them.
      const at = new Date(Date.now() + 1000).toISOString(), ids = Array.from({ length: 21 }, (_, index) => `page-${String(20 - index).padStart(2, "0")}`);
      await f.run(() => { for (const id of ids) f.store.createRemoteVerificationRequest({ ...r.submission, id, requestedBy: r.submitter.agentId, phase: "pending", createdAt: at, updatedAt: at }); });
      const page = await colleague.list({ projectId });
      expect(page.items.map(item => item.requestId)).toEqual(ids.slice(0, 20));
      expect(page.nextCursor).toBe(ids[19]);
      const last = await colleague.list({ projectId, cursor: page.nextCursor });
      expect({ ids: last.items.map(item => item.requestId), nextCursor: last.nextCursor }).toEqual({ ids: [ids[20], r.requestId], nextCursor: null });
    } finally { await colleague.close(); await r.operations.close(); await closeStrictProof(f); }
  });

  it("refuses a list whose caller lost its role while it waited for admission", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoked = f.run(() => seedProjectRole(f.store, r.submitter.agentId, r.project.id, "operator", false));
      const listing = r.operations.call("remote_verification.list", r.submitter.token, { projectId: r.project.id });
      hold.resume(); await hold.pending; await revoked;
      expect(await listing).toMatchObject({ status: 404, body: { error: { category: "not_found", reason: "resource_not_found" } } });
    } finally { hold.resume(); await hold.pending; await r.operations.close(); await closeStrictProof(f); }
  });
});

describe("strict remote protocol and worker persistence", () => {
  it("admits queued MCP submissions and cancellations once and cancels pending work before delivery without an attempt", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f), call = await session(r);
    const input = { ...r.submission, commitSha: "b".repeat(40), idempotencyKey: "mcp-submit-once" };
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const submitting = call("remote_verification_submit", input), cancelling = call("remote_verification_cancel", { requestId: r.requestId });
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(2));
      expect(requests(f)).toBe(1);
      hold.resume(); await hold.pending;
      const submitted = await submitting;
      expect(submitted.isError).not.toBe(true);
      expect((await cancelling).structuredContent).toMatchObject({ requestId: r.requestId, phase: "cancelled", cancellationRequested: true });
      expect((await call("remote_verification_submit", input)).structuredContent).toEqual(submitted.structuredContent);
      expect(requests(f)).toBe(2);

      const assignments = await r.assigned();
      expect(assignments).toEqual([expect.objectContaining({ requestId: submitted.structuredContent!.requestId, commitSha: input.commitSha })]);
      expect(await r.stored()).toEqual({ phase: "cancelled", attempt: null, cancellationRequested: true, report: null });
      const report = { attemptId: assignments[0]!.attemptId, localRunId: "new-run", sequence: 1, phase: "preparing" };
      for (const step of [report, { ...report, sequence: 2, phase: "failed", failureKind: "setup", errorCode: "preparation_failed" }]) {
        expect(await r.operations.protocol("worker.report", r.executor.token, { report: step }).completed).toMatchObject({ status: 200, body: { acceptedSequence: step.sequence } });
      }
      expect(await r.stored(assignments[0]!.requestId)).toMatchObject({ phase: "completed", report: { phase: "failed", sequence: 2 } });
    } finally { hold.resume(); await hold.pending; await r.operations.close(); await closeStrictProof(f); }
  });

  it("refuses a queued MCP submission and cancellation whose account lost its role while they waited", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f), call = await session(r);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoked = f.run(() => seedProjectRole(f.store, r.submitter.agentId, r.project.id, "operator", false));
      const submitting = call.answer("remote_verification_submit", { ...r.submission, commitSha: "c".repeat(40), idempotencyKey: "must-not-submit" });
      const cancelling = call.answer("remote_verification_cancel", { requestId: r.requestId });
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(3));
      hold.resume(); await hold.pending; await revoked;
      // A refused mutation is a JSON-RPC error. Without a role the project and the request are not there for the account.
      for (const refused of await Promise.all([submitting, cancelling])) {
        expect(refused.result).toBeUndefined();
        expect(refused.error).toMatchObject({ code: -32000, data: { category: "not_found", reason: "resource_not_found", effect: "not_started" } });
      }
      expect(await r.stored()).toMatchObject({ phase: "pending", cancellationRequested: false });
      expect(requests(f)).toBe(1);
    } finally { hold.resume(); await hold.pending; await r.operations.close(); await closeStrictProof(f); }
  });

  it("refuses a worker whose credential expired while its poll waited for admission", async () => {
    let now = Date.now();
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f, { now: () => now, executorExpiresAt: new Date(now + 1000).toISOString() });
    const poll = r.operations.protocol("worker.poll", r.executor.token);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused; poll.send(JSON.stringify({ version: 2, workerId: "worker" }));
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(1));
      now += 1001; hold.resume(); await hold.pending;
      expect(await poll.completed).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(await r.stored()).toMatchObject({ phase: "pending", attempt: null });
    } finally { hold.resume(); await hold.pending; await r.operations.close(); await closeStrictProof(f); }
  });

  it.each(["commit", "rollback"] as const)("admits a poll after provider %s and preserves exact report replay", async outcome => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f);
    const hold = pauseProvisioning(f, faults, outcome);
    try {
      await hold.paused;
      const poll = r.operations.protocol("worker.poll", r.executor.token, {});
      await sleep(20); expect(poll.ended).toBe(false);
      hold.resume(); await hold.pending;
      const result = await poll.completed; expect(result.status).toBe(200);
      const assignment = (result.body as unknown as RemotePollResult).assignments[0]!; expect(assignment).toBeTruthy();
      const report = { report: { attemptId: assignment.attemptId, localRunId: "local-run", sequence: 1, phase: "preparing" } };
      for (let time = 0; time < 2; time += 1) {
        expect(await r.operations.protocol("worker.report", r.executor.token, report).completed).toMatchObject({ status: 200, body: { acceptedSequence: 1 } });
      }
      expect((await r.stored()).report?.sequence).toBe(1);
    } finally { hold.resume(); await hold.pending; await r.operations.close(); await closeStrictProof(f); }
  });

  it.each(["commit", "rollback"] as const)("asks for a report again while the provider holds the database, and takes it once after the %s", async outcome => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f);
    const [assignment] = await r.assigned();
    const input = { report: { attemptId: assignment!.attemptId, localRunId: "local-run", sequence: 1, phase: "preparing" } };
    const hold = pauseProvisioning(f, faults, outcome);
    try {
      await hold.paused;
      // A report is a large body: its credential is checked before the body is read, now or not at all. The worker sends it again.
      expect(await r.operations.protocol("worker.report", r.executor.token, input).completed)
        .toMatchObject({ status: 503, body: { error: { category: "busy", reason: "admission_refused", retry: "retry" } } });
      hold.resume(); await hold.pending;
      expect(await r.stored()).toMatchObject({ attempt: { phase: "assigned" }, report: null });
      expect(await r.operations.protocol("worker.report", r.executor.token, input).completed).toMatchObject({ status: 200, body: { acceptedSequence: 1 } });
      const { attempt } = await r.stored();
      expect(attempt).toMatchObject({ phase: "preparing" });
      expect(await r.operations.protocol("worker.report", r.executor.token, input).completed).toMatchObject({ status: 200, body: { acceptedSequence: 1 } });
      expect((await r.stored()).attempt).toEqual(attempt);
    } finally { hold.resume(); await hold.pending; await r.operations.close(); await closeStrictProof(f); }
  });

  // Who executes and who asked are decided each for itself, on what is stored when the poll is admitted.
  it.each([
    ["the executor's role", (f, r) => { seedProjectRole(f.store, r.executor.agentId, r.project.id, "executor", false); }, { status: 200, body: { assignments: [] } }],
    ["the submitter's role", (f, r) => { seedProjectRole(f.store, r.submitter.agentId, r.project.id, "operator", false); }, { status: 200, body: { assignments: [] } }],
    ["the worker's project", (f, r) => { f.store.saveRemoteWorkerRegistration(...registration(r.project.id, r.executor.agentId, { presetIds: [] })); }, { status: 200, body: { assignments: [] } }],
    ["the worker's registration", (f, r) => { f.store.saveRemoteWorkerRegistration(...registration(r.project.id, r.executor.agentId, { status: "revoked" })); },
      { status: 403, body: { error: { reason: "worker_not_registered" } } }],
  ] satisfies [string, (f: StrictProof, r: Awaited<ReturnType<typeof remote>>) => void, object][])("assigns nothing after %s was withdrawn while the poll waited", async (_name, withdraw, answer) => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f);
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const withdrawn = f.run(() => withdraw(f, r));
      const poll = r.operations.protocol("worker.poll", r.executor.token, {});
      hold.resume(); await hold.pending; await withdrawn;
      expect(await poll.completed).toMatchObject(answer);
      expect(await r.stored()).toMatchObject({ phase: "pending", attempt: null });
    } finally { hold.resume(); await hold.pending; await r.operations.close(); await closeStrictProof(f); }
  });

  it("merges a delayed ACK into current receipt state after provider wait, retaining cancellation and immutable reports", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults);
    const assignment: RemoteAssignment = { requestId: "request", attemptId: "attempt", projectId: "project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) };
    const report: RemoteWorkerReport = { attemptId: "attempt", localRunId: "local-run", sequence: 1, phase: "failed", failureKind: "setup", errorCode: "preparation_failed", logs: [] };
    await f.run(() => f.store.remoteConnection.accept({ assignment, localRunId: "local-run", cancellationRequested: false, reports: [report], acknowledgedSequence: 0 }));
    const uploaded = gate(), acknowledge = gate();
    const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() };
    const worker = await f.run(() => new RemoteVerificationWorker("worker", f.store.remoteConnection, jobs, () => null, { resolve: vi.fn() }, {
      poll: async () => { expect(f.store.admissionSnapshot().coreActive).toBe(0); return { version: 2, assignments: [], cancellations: [] }; },
      report: async input => { expect(input).toEqual(report); expect(f.store.admissionSnapshot().coreActive).toBe(0); uploaded.open(); await acknowledge.opened; },
    }, undefined, f.store.admission));
    const ticking = worker.tick(); await uploaded.opened;
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const cancellation = f.run(() => { const current = f.store.remoteConnection.receipt("attempt")!; current.cancellationRequested = true; f.store.remoteConnection.saveReceipt(current); });
      acknowledge.open(); await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(2));
      hold.resume(); await hold.pending; await cancellation; await ticking;
      const receipt = await f.run(() => f.store.remoteConnection.receipt("attempt"));
      expect(receipt).toMatchObject({ cancellationRequested: true, acknowledgedSequence: 1, reports: [report] });
      await worker.tick(); expect(jobs.enqueue).not.toHaveBeenCalled();
    } finally { acknowledge.open(); hold.resume(); await hold.pending; await ticking; await worker.close(); await closeStrictProof(f); }
  });

  it("commits receipt before preparation, delays spawn, and merges a queued ACK with a real running report appended during upload", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults);
    const project = await f.run(() => addRegistration(f.store, { name: "worker", repositoryPath: f.root, port: 3898, executable: "", args: [], launchPreset: "none" }));
    const jobs = await f.run(() => new TestJobManager(f.store, nullLogWriter));
    const prepared = gate(), finish = gate(), uploaded = gate(), acknowledge = gate();
    const assignment: RemoteAssignment = { requestId: "request", attemptId: "attempt", projectId: "project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) };
    const observation = () => ({ observedAt: new Date().toISOString(), head: assignment.commitSha, branch: "main", dirty: false, statusDigest: "e".repeat(64), statusEntries: 0, complete: true, errorCode: null });
    let delivered = false;
    const resolve = vi.fn(async (_assignment: RemoteAssignment, _receipt: unknown, running: (evidence: Partial<RemoteWorkerReport>) => void): Promise<EnqueueTestInput> => {
      expect(readCommitted(f.path, db => (db.prepare("SELECT count(*) n FROM remote_worker_receipts").get() as { n: number }).n)).toBe(1);
      const worktree = { path: f.root, head: assignment.commitSha, shortHead: "aaaaaaa", branch: "main", detached: false, locked: false, prunable: false, dirty: false };
      const command = { preset: { id: "node:test", name: "test", adapter: "node" as const, timeoutMs: 5000 }, executable: process.execPath, args: ["-e", "process.exit(0)"], cwd: f.root };
      const environment = { environment: {}, mode: "clean" as const, profile: "unit", inheritedServerProfile: null, variableNames: [] };
      return { projectId: project.id, worktree, command, environment, actor: "remote-worker:worker", preparation: {
        prepare: async () => { expect(f.store.admissionSnapshot().coreActive).toBe(0); prepared.open(); await finish.opened; return { worktree, command, environment, sourceObservation: observation() }; },
        observe: async () => observation(), dispose: async () => undefined,
        starting: () => { expect(f.store.getTestRun(f.store.remoteConnection.receipt("attempt")!.localRunId)?.startedAt).toBeNull(); },
        started: () => running({ executedCommitSha: assignment.commitSha, presetFingerprint: "b".repeat(64), environmentFingerprint: "c".repeat(64) }),
      } };
    });
    const worker = await f.run(() => new RemoteVerificationWorker("worker", f.store.remoteConnection, jobs, id => f.store.getTestRun(id), { resolve }, {
      poll: async () => { const assignments = delivered ? [] : [assignment]; delivered = true; return { version: 2, assignments, cancellations: [] }; },
      report: async report => { if (report.sequence === 1) { uploaded.open(); await acknowledge.opened; } },
    }, undefined, f.store.admission));
    const ticking = worker.tick(); await prepared.opened; await uploaded.opened;
    const hold = pauseProvisioning(f, faults, "rollback");
    let ackHold: ReturnType<typeof pauseProvisioning> | undefined;
    try {
      await hold.paused; finish.open(); await sleep(50);
      expect(readCommitted(f.path, db => (db.prepare("SELECT phase FROM test_runs").get() as { phase: string }).phase)).toBe("queued");
      hold.resume(); await hold.pending;
      const localRun = await f.run(() => f.store.remoteConnection.receipt("attempt")!.localRunId);
      await vi.waitFor(async () => expect((await f.run(() => f.store.getTestRun(localRun)))?.phase).toBe("passed"));
      // A real queue `started` callback appended sequence 2 while sequence 1 was in flight.
      expect(await f.run(() => f.store.remoteConnection.receipt("attempt"))).toMatchObject({ acknowledgedSequence: 0, reports: [{ phase: "preparing" }, { phase: "running" }] });
      ackHold = pauseProvisioning(f, faults, "rollback"); await ackHold.paused;
      acknowledge.open();
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBeGreaterThan(0));
      ackHold.resume(); await ackHold.pending; await ticking;
      expect(await f.run(() => f.store.remoteConnection.receipt("attempt"))).toMatchObject({ acknowledgedSequence: 1, reports: [{ phase: "preparing" }, { phase: "running" }] });
      await worker.tick();
      const receipt = await f.run(() => f.store.remoteConnection.receipt("attempt"));
      expect(receipt?.reports.map(value => value.phase)).toEqual(["preparing", "running", "succeeded"]);
      expect(receipt?.acknowledgedSequence).toBe(3); expect(resolve).toHaveBeenCalledOnce();
    } finally { finish.open(); acknowledge.open(); hold.resume(); ackHold?.resume(); await hold.pending; await ackHold?.pending; await ticking; await worker.close(); await jobs.shutdown(); await closeStrictProof(f); }
  });

  it("recovers an interrupted receipt on a reopened strict owner without re-enqueue, and retains cleanup refusal while its outbox waits for the provider", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), r = await remote(f);
    const [assignment] = await r.assigned();
    await f.run(() => f.store.remoteConnection.accept({ assignment: assignment!, localRunId: "interrupted-run", cancellationRequested: true, reports: [], acknowledgedSequence: 0 }));
    await r.operations.close(); await closeStrictProof(f);
    const store = new SqliteStateStore(f.path, undefined, { admission: "strict" });
    const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, resolve = vi.fn();
    const { runtime } = await loadProof(store, faults);
    const reopened = { ...f, store, runtime, run: <T>(operation: () => T | Promise<T>) => store.admission.run(operation) };
    const operations = await mounted(reopened);
    const answered = async (operation: "worker.poll" | "worker.report", input: object) => {
      const answer = await operations.protocol(operation, r.executor.token, input).completed;
      if (answer.status !== 200) throw new Error(`${operation} answered ${answer.status}`);
      return answer.body;
    };
    const reports: RemoteWorkerReport[] = [];
    const worker = await reopened.run(() => {
      // Assigned and never reported: it stays assigned, and the worker answers the second delivery from its receipt.
      expect(new RemoteVerificationAttemptService(store, store.remoteConnection).recoverInterruptedAttempts()).toBe(0);
      return new RemoteVerificationWorker("worker", store.remoteConnection, jobs, () => null, { resolve }, {
        poll: async () => await answered("worker.poll", {}) as unknown as RemotePollResult,
        report: async report => { reports.push(report); await answered("worker.report", { report }); },
      }, undefined, store.admission);
    });
    const hold = pauseProvisioning(reopened, faults, "rollback");
    try {
      expect(jobs.blockAdmission).toHaveBeenCalledExactlyOnceWith("remote_execution_cleanup_unconfirmed");
      await hold.paused;
      const ticking = worker.tick();
      await vi.waitFor(() => expect(store.admissionSnapshot().queuedCore).toBe(1));
      expect(reports).toEqual([]); expect(jobs.enqueue).not.toHaveBeenCalled();
      hold.resume(); await hold.pending; await ticking;
      expect(await reopened.run(() => store.remoteConnection.receipt(assignment!.attemptId))).toMatchObject({ cancellationRequested: true, acknowledgedSequence: 1, reports: [{ phase: "uncertain", sequence: 1 }] });
      expect(await reopened.run(() => ({ attempt: store.findRemoteVerificationAttemptForRequest(r.requestId), report: store.remoteConnection.latestReport(assignment!.attemptId) })))
        .toMatchObject({ attempt: { phase: "uncertain" }, report: { phase: "uncertain" } });
      await worker.tick(); expect(reports).toHaveLength(1);
      expect(resolve).not.toHaveBeenCalled(); expect(jobs.enqueue).not.toHaveBeenCalled(); expect(jobs.cancel).not.toHaveBeenCalled();
    } finally { hold.resume(); await hold.pending; await worker.close(); await operations.close(); await closeStrictProof(reopened); }
  });

  it.each([["mapping", false], ["queue_full", false], ["admission_timeout", false], ["queue_full", true], ["admission_timeout", true]] as const)("retains workspace cleanup ownership after %s at preparation resumption (unsafe: %s)", async (failure, unsafe) => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults, { maxQueued: failure === "mapping" ? 32 : 1, admissionTimeoutMs: failure === "admission_timeout" ? 200 : 10_000 });
    const human = join(f.root, "human"), cache = join(f.root, "cache"), workspaces = join(f.root, "attempts");
    mkdirSync(join(human, ".git"), { recursive: true }); mkdirSync(join(cache, ".git"), { recursive: true });
    const local = await f.run(() => addRegistration(f.store, { name: "real preparation", repositoryPath: human, port: 3900, executable: "", args: [], launchPreset: "none" }));
    // The configuration of the worker's machine: it alone says what may run there.
    const mapping = { projectId: "project", localProjectId: local.id, sourceCachePath: cache, sourceRemote: "origin", presetIds: ["node:test"] };
    const assignment: RemoteAssignment = { requestId: "request", attemptId: "attempt", projectId: "project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) };
    const receipt = { assignment, localRunId: "local-run", cancellationRequested: false, reports: [], acknowledgedSequence: 0 };
    await f.run(() => f.store.remoteConnection.accept(receipt));
    const entered = gate(), resume = gate(), resolveCommand = vi.fn();
    const preparer = { prepare: vi.fn(async () => {
      expect(f.store.admissionSnapshot().coreActive).toBe(0);
      const committed = readCommitted(f.path, db => JSON.parse((db.prepare("SELECT payload_json FROM remote_worker_receipts WHERE attempt_id='attempt'").get() as { payload_json: string }).payload_json));
      expect(committed.recovery).toBeTruthy(); // Real provenance commits before the mocked Git effect.
      mkdirSync(join(workspaces, "attempt"));
      entered.open(); await resume.opened;
      if (unsafe) throw new PreparationError("workspace_cleanup_failed", true);
      return { requestId: assignment.attemptId, path: join(workspaces, "attempt"), repositoryPath: cache, sourceRemote: "origin", requestedCommitSha: assignment.commitSha, executedCommitSha: assignment.commitSha };
    }), cleanup: vi.fn(async (workspace: { path: string }) => { rmSync(workspace.path, { recursive: true }); }) };
    const lifecycle = new ProjectLifecycle(f.store, new ProcessManager());
    const execution = new SystemRemoteWorkerExecution("worker", [mapping], f.store,
      lifecycle, { observe: vi.fn() } as never, { resolve: resolveCommand } as never, preparer, workspaces,
      new WorkerRecoveryService(f.store.remoteConnection, new LinuxWorkerRecoveryHost(f.path)), f.path);
    const input = await f.run(() => execution.resolve(assignment, receipt, vi.fn()));
    const preparing = input.preparation!.prepare();
    const denied = failure === "mapping" ? expect(preparing).rejects.toThrow("local_mapping_forbidden")
      : expect(preparing).rejects.toMatchObject({ code: failure });
    await entered.opened;
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const queued = failure === "mapping" ? f.run(() => { mapping.presetIds = []; })
        : failure === "queue_full" ? f.run(() => undefined) : Promise.resolve();
      if (failure !== "admission_timeout") await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(1));
      resume.open();
      if (failure !== "mapping") await denied;
      hold.resume(); await hold.pending; await queued; await denied;
      expect(resolveCommand).not.toHaveBeenCalled(); expect(preparer.prepare).toHaveBeenCalledOnce();
      expect(existsSync(join(workspaces, "attempt"))).toBe(true);
      expect(lifecycle.acquireMaintenance(local.id, join(workspaces, "attempt"))).toBeNull();
      if (unsafe) {
        await expect(input.preparation!.dispose()).rejects.toMatchObject({ code: "preparation_cleanup_unconfirmed", cleanupUnconfirmed: true });
        expect(preparer.cleanup).not.toHaveBeenCalled();
        for (const path of [join(workspaces, "attempt"), join(workspaces, ".home-attempt"), join(workspaces, ".tmp-attempt")]) expect(existsSync(path)).toBe(true);
        for (const path of [join(workspaces, "attempt"), cache]) expect(lifecycle.acquireMaintenance(local.id, path)).toBeNull();
      } else {
        await input.preparation!.dispose();
        expect(preparer.cleanup).toHaveBeenCalledOnce();
        expect(existsSync(join(workspaces, "attempt"))).toBe(false);
        for (const path of [join(workspaces, "attempt"), cache]) {
          const release = lifecycle.acquireMaintenance(local.id, path); expect(release).not.toBeNull(); release?.();
        }
      }
    } finally { resume.open(); hold.resume(); await hold.pending; await denied; if (!unsafe && existsSync(join(workspaces, "attempt"))) await input.preparation!.dispose(); await closeStrictProof(f); }
  });
});
