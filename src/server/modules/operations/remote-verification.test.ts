import { describe, expect, it, vi } from "vitest";
import { remoteVerificationPorts } from "@/server/bootstrap/remote-verification";
import { MemoryRemoteBroker } from "@/server/modules/remote-verification/fixtures/memory-broker";
import type { AccountId, AuthenticationMode, PublicOperationError, Role } from "@/shared/contracts/operations";
import { INSTALLATION_MAX_WORKERS, PROJECT_MAX_WORKERS, REMOTE_LIST_LIMIT, remoteMutationIds, remoteOperationIds, WORKER_CONTACT_MS, WORKER_MAX_PROJECTS, workerProtocolIds, type RemoteOperationId } from "@/shared/contracts/remote-operations";
import type { RemoteResult } from "@/shared/contracts/remote-results";
import { SqliteResourceResolver } from "./adapters/sqlite-resolver";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import type { Operation } from "./operation";
import { A, createWorld, MemoryIdempotency, P, presented } from "./operations-fixture";
import { canonicalJson } from "./release";
import { createRemoteOperations } from "./remote-verification";
import { OperationRunner, type RunResult } from "./runner";

/**
 * D3-12: the eight remote verification operations through the real runner,
 * decision, resolver, ports and broker, over records in memory. The SQLite
 * records and the worker have tests of their own.
 */
const modes = ["open", "token", "better-auth"] as const;
const SHA = "a".repeat(40), OTHER_SHA = "b".repeat(40), PRESET = "node:test", FINGERPRINT = "c".repeat(64);
const CANARY = "CANARY_wts_secret";

interface Caller { id?: AccountId; context: AuthenticationContext }

function fixture(mode: AuthenticationMode, options: { configured?: boolean } = {}) {
  const world = createWorld(), broker = new MemoryRemoteBroker();
  const projects = new Map<string, "active" | "archived">([["project-a", "active"], ["project-b", "active"]]);
  for (const id of projects.keys()) world.resolver.addProject(P(id));
  let next = 0;
  const ports = remoteVerificationPorts({
    storage: () => ({ records: broker, connection: broker as never }), mode, now: () => world.clock.now, id: () => `id-${++next}`,
    store: {
      projectDirectoryReader: () => ({ project: (id: string) => projects.has(id) ? { id, status: projects.get(id) } : null }),
      accountAdministration: () => ({ principal: (id: string) => {
        const kind = world.grants.kinds.get(id as AccountId);
        return kind ? { kind, status: "active" } : null;
      } }),
    } as never,
  });
  const remote = new SqliteResourceResolver({ registration: () => null, project: () => null, projects: () => [] }, undefined, null, null, ports);
  const idempotency = new MemoryIdempotency();
  const runner = new OperationRunner({
    ...world.runtime({ idempotency }),
    resolver: { resolve: (ref, at) => ref.kind === "remote_request" || ref.kind === "worker_attempt" ? remote.resolve(ref, at) : world.resolver.resolve(ref), listProjects: () => world.resolver.listProjects() },
  });
  const definitions = createRemoteOperations(options.configured === false ? undefined : ports);
  const call = <N extends RemoteOperationId>(id: N, { context }: Caller, input: object, key?: string) =>
    runner.run(definitions[id] as unknown as Operation<unknown, unknown, object>, context, input, { idempotencyKey: key }) as unknown as Promise<RunResult<RemoteResult<N>>>;
  const ok = async <N extends RemoteOperationId>(id: N, caller: Caller, input: object, key?: string) => {
    const answer = await call(id, caller, input, key);
    if (!answer.ok) throw new Error(`${id}: ${JSON.stringify(answer.error)}`);
    return answer.value;
  };

  const grant = (id: AccountId, role: Role, project = "project-a") => {
    world.grants.grant({ accountId: id, role, scope: role === "admin" ? { kind: "installation" } : { kind: "project", projectId: P(project) } });
  };
  const human = (name: string, ...roles: Role[]): Caller & { id: AccountId } => { const created = world.human(name); for (const role of roles) grant(created.id, role); return created; };
  const agent = (name: string, listener: "api" | "worker", ...roles: Role[]): Caller & { id: AccountId } => { const created = world.agent(name, listener); for (const role of roles) grant(created.id, role); return created; };
  world.verifier.register(null, "anonymous_installation", "anonymous", { kind: "installation" });
  const installation = (listener: "api" | "worker"): Caller => mode === "open" ? { context: world.boundary("open", listener).mint(presented()) } : world.installation(listener);

  const accounts = mode === "better-auth";
  const admin: Caller = accounts ? human("ada", "admin") : installation("api");
  const submitter: Caller = accounts ? agent("sam", "api", "operator") : installation("api");
  const executor: Caller = accounts ? agent("exe", "worker", "executor") : installation("worker");
  const registration = (change: object = {}) => ({ projectId: "project-a", workerId: "worker", name: "Worker", presetIds: [PRESET], ...(accounts ? { accountId: "exe" } : {}), ...change });
  const register = (change: object = {}) => ok("worker.register", admin, registration(change));
  const submission = (change: object = {}) => ({ projectId: "project-a", workerId: "worker", commitSha: SHA, presetId: PRESET, ...change });
  const submit = (change: object = {}, caller = submitter) => ok("remote_verification.submit", caller, submission(change));
  const poll = (caller = executor, workerId = "worker") => call("worker.poll", caller, { version: 2, workerId });
  const polled = async (caller = executor, workerId = "worker") => ok("worker.poll", caller, { version: 2, workerId });
  const assigned = async () => {
    const { requestId } = await submit(), { assignments } = await polled();
    return { requestId, attemptId: assignments[0]!.attemptId };
  };
  const report = (body: object, caller = executor, workerId = "worker") => call("worker.report", caller, { version: 2, workerId, report: body });
  return { mode, accounts, world, broker, projects, ports, definitions, idempotency, runner, call, ok, grant, human, agent, installation, admin, submitter, executor,
    registration, register, submission, submit, poll, polled, assigned, report };
}
type Fixture = ReturnType<typeof fixture>;

const refusal = (category: string, reason: string, effect: PublicOperationError["effect"] = "not_started") => ({ ok: false, error: { category, reason, effect } });
const reports = (attemptId: string) => {
  const evidence = { attemptId, localRunId: "run-1", presetFingerprint: FINGERPRINT, environmentFingerprint: FINGERPRINT, executedCommitSha: SHA };
  const execution = { queuedAt: "2026-12-26T10:00:00.000Z", startedAt: null, finishedAt: null, termination: "exit", cleanup: "confirmed" };
  return {
    preparing: { attemptId, sequence: 1, phase: "preparing", localRunId: "run-1" },
    running: { ...evidence, sequence: 2, phase: "running" },
    succeeded: { ...evidence, sequence: 3, phase: "succeeded", exitCode: 0, execution, logs: ["one", "two"],
      source: { attribution: "observed_match", finishCommitSha: SHA, queueComparison: "match", executionComparison: "match", reasonCodes: [] } },
    failed: { ...evidence, sequence: 3, phase: "failed", failureKind: "execution", errorCode: "test_failed", exitCode: 1, execution },
    cancelled: { attemptId, sequence: 1, phase: "cancelled", localRunId: "run-1" },
  };
};
/** Nothing at all changed since `before`. */
async function unchanged(f: Fixture, action: () => Promise<unknown>, expected: object, name?: string) {
  const state = structuredClone(f.broker.state), writes = f.broker.writes.length;
  expect(await action(), name).toMatchObject(expected);
  expect(f.broker.state, name).toEqual(state);
  expect(f.broker.writes.length, name).toBe(writes);
}

describe.each(modes)("a verification from its request to its result in %s mode", mode => {
  it("is registered, submitted, assigned, reported and read, by the two principals of the mode", async () => {
    const f = fixture(mode);
    expect(await f.register()).toEqual({ workerId: "worker", name: "Worker", projectId: "project-a", presetIds: [PRESET], accountId: f.accounts ? "exe" : null, generation: 1 });
    const request = await f.submit();
    expect(request).toMatchObject({ projectId: "project-a", workerId: "worker", commitSha: SHA, presetId: PRESET, phase: "pending" });
    expect(f.broker.state.requests[0]!.requestedBy).toBe(f.accounts ? "sam" : "installation");
    expect(await f.ok("remote_verification.get", f.submitter, { requestId: request.requestId })).toMatchObject({ phase: "pending", own: true, attempt: null, report: null, executionUncertain: false, workerLastContactAt: null });

    const { assignments, cancellations, version } = await f.polled();
    expect({ version, cancellations }).toEqual({ version: 2, cancellations: [] });
    expect(assignments).toEqual([{ requestId: request.requestId, attemptId: expect.any(String), projectId: "project-a", workerId: "worker", commitSha: SHA, presetId: PRESET }]);
    const { attemptId } = assignments[0]!, steps = reports(attemptId);
    for (const step of [steps.preparing, steps.running, steps.succeeded]) expect(await f.report(step)).toMatchObject({ ok: true, value: { version: 2, acceptedSequence: step.sequence } });

    const done = await f.ok("remote_verification.get", f.submitter, { requestId: request.requestId });
    expect(done).toMatchObject({ phase: "completed", executionUncertain: false, attempt: { attemptId, phase: "succeeded", executedCommitSha: SHA }, report: { sequence: 3, exitCode: 0 } });
    expect(done.report).not.toHaveProperty("logs");
    expect(done).not.toHaveProperty("requestedBy");
    expect(await f.ok("remote_verification.get_logs", f.submitter, { requestId: request.requestId })).toEqual({ requestId: request.requestId, attemptId, sequence: 3, logs: ["one", "two"] });
    expect(await f.polled()).toMatchObject({ assignments: [] });
  });

  it("without ports every operation is unavailable", async () => {
    const f = fixture(mode, { configured: false });
    expect(await f.call("remote_verification.submit", f.submitter, f.submission())).toMatchObject(refusal("unavailable", "remote_verification_unavailable"));
    expect(await f.poll()).toMatchObject(refusal("unavailable", "remote_verification_unavailable"));
    expect(await f.call("worker.register", f.admin, f.registration())).toMatchObject(refusal("unavailable", "remote_verification_unavailable"));
  });

  it("refuses a request before its record for an archived project, a worker it cannot use and an unregistered preset", async () => {
    const f = fixture(mode);
    await f.register();
    const cases: [string, () => void, object, string][] = [
      ["unknown worker", () => {}, { workerId: "missing" }, "worker_unavailable"],
      ["preset", () => {}, { presetId: "node:build" }, "preset_unavailable"],
      ["revoked", () => { f.broker.state.workers.worker!.status = "revoked"; }, {}, "worker_unavailable"],
      ["generation 0", () => { Object.assign(f.broker.state.workers.worker!, { status: "active", generation: 0 }); }, {}, "worker_unavailable"],
      ["withdrawn project", () => { f.broker.state.workers.worker!.generation = 1; f.broker.state.projects = []; }, {}, "worker_unavailable"],
      ["archived", () => { f.projects.set("project-a", "archived"); }, {}, "project_archived"],
    ];
    for (const [name, arrange, change, reason] of cases) {
      arrange();
      await unchanged(f, () => f.call("remote_verification.submit", f.submitter, f.submission(change), "key-1"), refusal("conflict", reason), name);
      expect(f.idempotency.entries.size, name).toBe(0);
    }
  });

  it("answers a repeated key with the first request, and refuses it for another commit", async () => {
    const f = fixture(mode);
    await f.register();
    const first = await f.call("remote_verification.submit", f.submitter, f.submission(), "key-1");
    expect(await f.call("remote_verification.submit", f.submitter, f.submission(), "key-1")).toEqual({ ...first, replayed: true });
    expect(await f.call("remote_verification.submit", f.submitter, f.submission({ commitSha: OTHER_SHA }), "key-1")).toMatchObject(refusal("conflict", "idempotency_conflict"));
    expect(f.broker.state.requests).toHaveLength(1);
  });

  it("gives a worker work only under a current registration that names its executor", async () => {
    const f = fixture(mode);
    await f.register();
    await f.submit();
    const worker = () => f.broker.state.workers.worker!, refused = refusal("forbidden", "worker_not_registered");
    await unchanged(f, () => f.poll(f.executor, "missing"), refused, "unknown");
    for (const [name, change] of Object.entries({ revoked: { status: "revoked" }, "generation 0": { generation: 0 }, "another executor": { accountId: "other" }, "the installation": { accountId: null } })) {
      if (name === "the installation" && !f.accounts) continue;
      const before = { ...worker() };
      Object.assign(worker(), change);
      await unchanged(f, () => f.poll(), refused, name);
      Object.assign(worker(), before);
    }
    expect((await f.polled()).assignments).toHaveLength(1);
  });

  it("delivers an assignment again until its first report, and never a second one beside it", async () => {
    const f = fixture(mode);
    await f.register();
    await f.submit();
    const first = await f.polled(), again = await f.polled();
    expect(again).toEqual(first);
    expect(f.broker.state.attempts).toHaveLength(1);
    await f.submit();
    expect(await f.polled()).toEqual(first);
    await f.report(reports(first.assignments[0]!.attemptId).preparing);
    const second = await f.polled();
    expect(second.assignments).toHaveLength(1);
    expect(second.assignments[0]!.attemptId).not.toBe(first.assignments[0]!.attemptId);
  });

  it("assigns nothing for a project or a preset withdrawn before, and takes the reports of work begun before", async () => {
    for (const [name, withdraw] of Object.entries({
      project: (f: Fixture) => f.register({ presetIds: [] }), preset: (f: Fixture) => f.register({ presetIds: ["node:lint"] }),
      archived: async (f: Fixture) => { f.projects.set("project-a", "archived"); },
    })) {
      const waiting = fixture(mode);
      await waiting.register(); await waiting.submit(); await withdraw(waiting);
      expect((await waiting.polled()).assignments, name).toEqual([]);
      expect(waiting.broker.state.requests[0]!.phase, name).toBe("pending");
      const begun = fixture(mode);
      await begun.register();
      const { attemptId } = await begun.assigned();
      await withdraw(begun);
      const steps = reports(attemptId);
      for (const step of [steps.preparing, steps.running, steps.failed]) expect(await begun.report(step), name).toMatchObject({ ok: true });
      expect(begun.broker.state.requests[0]!.phase, name).toBe("completed");
    }
  });

  it("cancels a waiting request at once and tells the worker about a running one", async () => {
    const f = fixture(mode);
    await f.register();
    const waiting = await f.submit();
    expect(await f.ok("remote_verification.cancel", f.submitter, { requestId: waiting.requestId })).toEqual({ requestId: waiting.requestId, phase: "cancelled", cancellationRequested: true });
    expect((await f.polled()).assignments).toEqual([]);
    const { requestId, attemptId } = await f.assigned();
    await unchanged(f, () => f.report(reports(attemptId).cancelled), refusal("conflict", "cancellation_not_requested"));
    expect(await f.ok("remote_verification.cancel", f.submitter, { requestId })).toEqual({ requestId, phase: "assigned", cancellationRequested: true });
    // Delivered with the unconfirmed assignment itself, once.
    expect(await f.polled()).toMatchObject({ assignments: [{ attemptId }], cancellations: [attemptId] });
    expect(await f.report(reports(attemptId).cancelled)).toMatchObject({ ok: true });
    expect(await f.ok("remote_verification.get", f.submitter, { requestId })).toMatchObject({ phase: "cancelled", attempt: { phase: "cancelled" }, cancellationRequested: true });
    // A finished request stays as it is.
    expect(await f.ok("remote_verification.cancel", f.submitter, { requestId })).toMatchObject({ phase: "cancelled" });
  });

  it("checks sequence, replay, commit, evidence and cleanup before it records a report", async () => {
    const f = fixture(mode);
    await f.register();
    const { attemptId } = await f.assigned(), steps = reports(attemptId);
    const refused = (body: object, reason: string) => unchanged(f, () => f.report(body), refusal("conflict", reason), reason);
    await refused({ ...steps.running, sequence: 2 }, "stale_report");
    await refused({ ...steps.running, sequence: 1 }, "invalid_transition");
    expect(await f.report(steps.preparing)).toMatchObject({ ok: true });
    const accepted = structuredClone(f.broker.state);
    expect(await f.report(steps.preparing)).toMatchObject({ ok: true, value: { acceptedSequence: 1 } });
    expect(f.broker.state).toEqual(accepted);
    await refused({ ...steps.preparing, localRunId: "run-2" }, "report_conflict");
    await refused({ ...steps.running, localRunId: "run-2" }, "invalid_evidence");
    await refused({ ...steps.running, executedCommitSha: OTHER_SHA }, "invalid_evidence");
    const { presetFingerprint: _fingerprint, ...withoutFingerprint } = steps.running;
    void _fingerprint;
    await refused(withoutFingerprint, "invalid_evidence");
    expect(await f.report(steps.running)).toMatchObject({ ok: true });
    await refused({ ...steps.succeeded, presetFingerprint: "d".repeat(64) }, "invalid_evidence");
    await refused({ ...steps.succeeded, exitCode: 1 }, "invalid_evidence");
    await refused({ ...steps.succeeded, source: { ...steps.succeeded.source, attribution: "changed" } }, "invalid_evidence");
    await refused({ ...steps.succeeded, execution: { ...steps.succeeded.execution, cleanup: "unknown" } }, "cleanup_unconfirmed");
    await refused({ ...steps.failed, failureKind: "setup" }, "invalid_evidence");
    expect(await f.report(steps.succeeded)).toMatchObject({ ok: true });
    await refused({ ...steps.failed, sequence: 4 }, "stale_report");
  });

  it("accepts no report about another worker's attempt or one of an earlier registration", async () => {
    const f = fixture(mode);
    await f.register();
    await f.register({ workerId: "second" });
    const { attemptId } = await f.assigned(), { preparing } = reports(attemptId);
    await unchanged(f, () => f.report(preparing, f.executor, "second"), refusal("forbidden", "not_assigned"), "another worker");
    await unchanged(f, () => f.report({ ...preparing, attemptId: "missing" }), refusal("not_found", "resource_not_found"), "unknown attempt");
    f.broker.state.workers.worker!.status = "revoked";
    await unchanged(f, () => f.report(preparing), refusal("forbidden", "not_assigned"), "revoked");
    expect(await f.register()).toMatchObject({ generation: 2 });
    await unchanged(f, () => f.report(preparing), refusal("forbidden", "not_assigned"), "registered again");
    expect(f.broker.state).toMatchObject({ attempts: [{ phase: "uncertain" }], requests: [{ phase: "completed" }] });
    expect((await f.polled()).assignments).toEqual([]);
  });

  it("registers a worker for one project at a time, and withdraws it", async () => {
    const f = fixture(mode);
    await f.register();
    expect(await f.register({ projectId: "project-b", name: "Renamed", presetIds: ["node:lint", PRESET] })).toMatchObject({ generation: 1, name: "Renamed" });
    expect(f.broker.listRemoteWorkerProjects({ workerId: "worker" }).map(({ projectId, presetIds }) => [projectId, presetIds])).toEqual([["project-a", [PRESET]], ["project-b", ["node:lint", PRESET]]]);
    f.projects.set("project-b", "archived");
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration({ projectId: "project-b" })), refusal("conflict", "project_archived"));
    expect(await f.register({ projectId: "project-b", presetIds: [] })).toMatchObject({ presetIds: [], generation: 1 });
    expect(f.broker.listRemoteWorkerProjects({ projectId: "project-b" })).toEqual([]);
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration({ workerId: "missing", presetIds: [] })), refusal("conflict", "worker_unavailable"));
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration({ projectId: "missing" })), refusal("not_found", "resource_not_found"));
  });

  it("keeps the limits of a project, a worker and the installation", async () => {
    const f = fixture(mode);
    for (let index = 0; index < PROJECT_MAX_WORKERS; index++) await f.register({ workerId: `worker-${index}` });
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration()), refusal("conflict", "project_worker_limit"));
    expect(await f.register({ workerId: "worker-0", presetIds: ["node:lint"] })).toMatchObject({ generation: 1 });
    f.broker.state.projects = Array.from({ length: WORKER_MAX_PROJECTS }, (_, index) => ({ workerId: "worker-0", projectId: `other-${index}`, presetIds: [PRESET] }));
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration({ workerId: "worker-0" })), refusal("conflict", "worker_project_limit"));
  });

  it("counts against the installation's limit only registered workers with a project, when a worker gets its first one", async () => {
    const f = fixture(mode), limited = refusal("conflict", "installation_worker_limit");
    await f.register({ workerId: "template", projectId: "project-b" });
    const template = f.broker.state.workers.template!;
    const add = (id: string, change: object = {}, projects = [`other-${id}`]) => {
      f.broker.state.workers[id] = { ...template, id, ...change };
      f.broker.state.projects.push(...projects.map(projectId => ({ workerId: id, projectId, presetIds: [PRESET] })));
    };
    // None of these serves anything, and none of them can ever be deleted.
    for (let index = 0; index < INSTALLATION_MAX_WORKERS; index++) { add(`revoked-${index}`, { status: "revoked" }); add(`old-${index}`, { status: "revoked", generation: 0 }); add(`withdrawn-${index}`, {}, []); }
    for (let index = 2; index < INSTALLATION_MAX_WORKERS; index++) add(`live-${index}`);
    expect(await f.register()).toMatchObject({ generation: 1 });
    for (const workerId of ["one-too-many", "revoked-0", "old-0", "withdrawn-0"]) await unchanged(f, () => f.call("worker.register", f.admin, f.registration({ workerId })), limited, workerId);
    // A worker that counts already takes another project, and one that leaves its last makes room.
    await f.register({ projectId: "project-b" });
    for (const projectId of ["project-a", "project-b"]) await f.register({ projectId, presetIds: [] });
    expect(await f.register({ workerId: "withdrawn-0" })).toMatchObject({ generation: 1 });
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration()), limited);
  });

  it("registers a revoked worker for the project named now alone, whatever it served before", async () => {
    const f = fixture(mode);
    await f.register();
    await f.register({ projectId: "project-b" });
    f.broker.state.projects.push(...Array.from({ length: WORKER_MAX_PROJECTS - 2 }, (_, index) => ({ workerId: "worker", projectId: `other-${index}`, presetIds: [PRESET] })));
    f.broker.state.workers.worker!.status = "revoked";
    // Projects it is about to lose do not count against it, and give it no place among a project's workers.
    f.projects.set("project-c", "active"); f.world.resolver.addProject(P("project-c"));
    for (let index = 0; index < PROJECT_MAX_WORKERS; index++) await f.register({ workerId: `worker-${index}` });
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration()), refusal("conflict", "project_worker_limit"));
    expect(await f.register({ projectId: "project-c" })).toMatchObject({ generation: 2 });
    expect(f.broker.listRemoteWorkerProjects({ workerId: "worker" })).toEqual([{ workerId: "worker", projectId: "project-c", presetIds: [PRESET] }]);
    if (f.accounts) f.grant(A("sam"), "operator", "project-b");
    await unchanged(f, () => f.call("remote_verification.submit", f.submitter, f.submission({ projectId: "project-b" })), refusal("conflict", "worker_unavailable"));
  });

  it("says when the end of an execution is not known", async () => {
    const f = fixture(mode);
    await f.register();
    const { requestId, attemptId } = await f.assigned(), read = () => f.ok("remote_verification.get", f.submitter, { requestId });
    expect(await read()).toMatchObject({ executionUncertain: false });
    f.world.clock.now += WORKER_CONTACT_MS + 1;
    expect(await read()).toMatchObject({ executionUncertain: true });
    await f.polled();
    expect(await read()).toMatchObject({ executionUncertain: false });
    expect(await f.report(reports(attemptId).preparing)).toMatchObject({ ok: true });
    f.broker.markRemoteVerificationAttemptsUncertain();
    expect(await read()).toMatchObject({ executionUncertain: true, attempt: { phase: "uncertain" } });
    expect(await f.report(reports(attemptId).running)).toMatchObject({ ok: true });
    expect(await read()).toMatchObject({ executionUncertain: false, attempt: { phase: "running" } });
  });

  it("lists the project's requests newest first in pages of 20, as `get` shows them and without a report", async () => {
    const f = fixture(mode);
    await f.register();
    await f.register({ projectId: "project-b" });
    const { requestId, attemptId } = await f.assigned(), steps = reports(attemptId);
    for (const step of [steps.preparing, steps.running, steps.succeeded]) expect(await f.report(step)).toMatchObject({ ok: true });
    // Pairs share an instant, so a page also ends between two of them.
    const all = [{ requestId, createdAt: f.broker.state.requests[0]!.createdAt }];
    for (let index = 0; index < 44; index++) { f.world.clock.now += index % 2; all.push(await f.submit()); }
    await f.ok("remote_verification.submit", f.admin, f.submission({ projectId: "project-b" }));
    await f.ok("remote_verification.cancel", f.submitter, { requestId: all[20]!.requestId });
    // The project's history outlives its worker's registration and its own activity.
    await f.register({ presetIds: [] });
    f.projects.set("project-a", "archived");
    const latest = vi.spyOn(f.broker, "latestReport"), listed: RemoteResult<"remote_verification.list">["items"] = [];
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const page: RemoteResult<"remote_verification.list"> = await f.ok("remote_verification.list", f.submitter, { projectId: "project-a", ...(cursor ? { cursor } : {}) });
      expect(Object.keys(page).sort()).toEqual(["items", "nextCursor"]);
      sizes.push(page.items.length); listed.push(...page.items); cursor = page.nextCursor;
    } while (cursor);
    expect(latest).not.toHaveBeenCalled();
    expect([REMOTE_LIST_LIMIT, sizes]).toEqual([20, [20, 20, 5]]);
    expect(listed.map(item => item.requestId)).toEqual([...all].sort((left, right) => left.createdAt === right.createdAt ? left.requestId < right.requestId ? 1 : -1 : left.createdAt < right.createdAt ? 1 : -1).map(item => item.requestId));
    for (const item of listed) {
      const { report: _report, workerLastContactAt: _contact, ...rest } = await f.ok("remote_verification.get", f.submitter, { requestId: item.requestId });
      void _report; void _contact;
      expect(item).toEqual(rest);
    }
    expect(listed.at(-1)).toMatchObject({ requestId, own: true, phase: "completed", attempt: { attemptId, phase: "succeeded" } });
    expect(JSON.stringify(listed)).not.toMatch(/"(?:sam|exe|installation)"|logs|generation|account/i);
  });

  it("keeps the caller's, one worker's or successful requests, and refuses a cursor of any other search alike", async () => {
    const f = fixture(mode), list = (input: object = {}) => f.ok("remote_verification.list", f.submitter, { projectId: "project-a", ...input });
    const ids = async (input: object = {}) => (await list(input)).items.map(item => item.requestId);
    await f.register();
    expect(await list()).toEqual({ items: [], nextCursor: null });
    const { requestId: done, attemptId } = await f.assigned(), steps = reports(attemptId);
    for (const step of [steps.preparing, steps.running, steps.succeeded]) await f.report(step);
    await f.register({ workerId: "second" });
    f.world.clock.now++;
    const { requestId: second } = await f.submit({ workerId: "second" });
    f.world.clock.now++;
    const { requestId: others } = await f.submit();
    f.broker.state.requests.at(-1)!.requestedBy = "somebody";
    expect(await ids()).toEqual([others, second, done]);
    expect(await ids({ mine: false, succeeded: false })).toEqual([others, second, done]);
    expect((await list()).items.map(item => item.own)).toEqual([false, true, true]);
    expect(await ids({ mine: true })).toEqual([second, done]);
    expect(await ids({ workerId: "worker" })).toEqual([others, done]);
    expect(await ids({ mine: true, workerId: "worker" })).toEqual([done]);
    expect(await ids({ succeeded: true })).toEqual([done]);
    expect(await ids({ succeeded: true, workerId: "second" })).toEqual([]);
    expect(await ids({ cursor: second })).toEqual([done]);

    await f.register({ projectId: "project-b" });
    const { requestId: foreign } = await f.ok("remote_verification.submit", f.admin, f.submission({ projectId: "project-b" }));
    const answers = [];
    for (const input of [{ cursor: "missing" }, { cursor: foreign }, { cursor: others, mine: true }, { cursor: second, workerId: "worker" }, { cursor: second, succeeded: true }]) {
      answers.push(await f.call("remote_verification.list", f.submitter, { projectId: "project-a", ...input }));
    }
    for (const answer of answers) { expect(answer).toMatchObject(refusal("invalid_request", "invalid_cursor", null)); expect(answer).toEqual(answers[0]); }

    // A success of an earlier registration says nothing about the present one.
    f.broker.state.workers.worker!.generation = 2;
    expect(await ids({ succeeded: true })).toEqual([]);
    expect(await ids()).toEqual([others, second, done]);
  });

  it("takes only the fields of the search, and nobody's identity", async () => {
    const f = fixture(mode), valid = { projectId: "project-a" };
    for (const input of [{}, { projectId: "" }, { ...valid, mine: "true" }, { ...valid, mine: null }, { ...valid, succeeded: 1 }, { ...valid, workerId: "" }, { ...valid, workerId: "a b" }, { ...valid, cursor: null }, { ...valid, cursor: "" },
      { ...valid, limit: 5 }, { ...valid, requestedBy: "sam" }, { ...valid, submitter: { kind: "installation" } }, { ...valid, idempotencyKey: "key-1" }]) {
      expect(await f.call("remote_verification.list", f.submitter, input), JSON.stringify(input)).toMatchObject({ ok: false, error: { category: "invalid_request", reason: "invalid_remote_input" } });
    }
  });

  it("releases no page that is not what was asked for", async () => {
    const f = fixture(mode), submitter = f.accounts ? { kind: "account" as const, accountId: A("sam") } : { kind: "installation" as const };
    const row = (id: string, change: object = {}) => ({ submitter, request: { requestId: id, projectId: "project-a", workerId: "worker", commitSha: SHA, presetId: PRESET, phase: "pending" as const,
      createdAt: "2026-12-26T10:00:00.000Z", updatedAt: "2026-12-26T10:00:00.000Z", cancellationRequested: false, executionUncertain: false, attempt: null, ...change } });
    const answer = (value: unknown, input: object = {}) => {
      const operation = createRemoteOperations({ ...f.ports, list: () => value as never })["remote_verification.list"] as unknown as Operation<unknown, unknown, object>;
      return f.runner.run(operation, f.submitter.context, { projectId: "project-a", ...input });
    };
    expect(await answer({ items: [row("b"), row("a")], nextCursor: "a" }, { mine: true, workerId: "worker" })).toMatchObject({ ok: true, value: { nextCursor: "a" } });
    const cases: [string, unknown, object?][] = [
      ["nothing", null], ["no items", { nextCursor: null }], ["a row that is none", { items: [null], nextCursor: null }], ["another project", { items: [row("a", { projectId: "project-b" })], nextCursor: null }],
      ["an unknown field", { items: [row("a", { token: CANARY })], nextCursor: null }], ["a report", { items: [row("a", { report: null })], nextCursor: null }], ["a stored commit that is none", { items: [row("a", { commitSha: CANARY })], nextCursor: null }],
      ["another worker", { items: [row("a", { workerId: "second" })], nextCursor: null }, { workerId: "worker" }], ["another principal", { items: [{ ...row("a"), submitter: { kind: "operator" } }], nextCursor: null }, { mine: true }],
      ["no success", { items: [row("a", { phase: "completed" })], nextCursor: null }, { succeeded: true }], ["the wrong order", { items: [row("a"), row("b")], nextCursor: null }], ["a request twice", { items: [row("a"), row("a")], nextCursor: null }],
      ["too many", { items: Array.from({ length: REMOTE_LIST_LIMIT + 1 }, (_, index) => row(`r-${String(99 - index)}`)), nextCursor: null }], ["a cursor from nowhere", { items: [row("a")], nextCursor: "b" }], ["a cursor after nothing", { items: [], nextCursor: "b" }],
    ];
    for (const [name, value, input] of cases) {
      const refused = await answer(value, input);
      expect(refused, name).toMatchObject(refusal("internal", "invalid_remote_result", null));
      expect(JSON.stringify(refused), name).not.toContain(CANARY);
    }
    expect(await answer(Promise.resolve({ items: [], nextCursor: null }))).toMatchObject(refusal("internal", "remote_verification_not_synchronous", null));
  });

  it("refuses the whole page for a stored value that is none, and names none of it", async () => {
    const f = fixture(mode);
    await f.register();
    await f.submit();
    await f.submit();
    f.broker.state.requests[0]!.commitSha = CANARY;
    const answer = await f.call("remote_verification.list", f.submitter, { projectId: "project-a" });
    expect(answer).toMatchObject(refusal("internal", "invalid_remote_result", null));
    expect(JSON.stringify(answer)).not.toContain(CANARY);
  });

  it("shows a caller the request behind a submission whose outcome it never learned", async () => {
    const f = fixture(mode);
    await f.register();
    const create = f.broker.createRemoteVerificationRequest.bind(f.broker);
    vi.spyOn(f.broker, "createRemoteVerificationRequest").mockImplementationOnce(request => { create(request); throw new Error(CANARY); });
    expect(await f.call("remote_verification.submit", f.submitter, f.submission(), "key-1")).toMatchObject({ ok: false, error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } });
    // The same key stays unanswered, and starts nothing.
    expect(await f.call("remote_verification.submit", f.submitter, f.submission(), "key-1")).toMatchObject(refusal("outcome_unknown", "previous_attempt_outcome_unknown", "unknown"));
    const { items } = await f.ok("remote_verification.list", f.submitter, { projectId: "project-a", mine: true });
    expect(items).toMatchObject([{ own: true, workerId: "worker", commitSha: SHA, presetId: PRESET, phase: "pending" }]);
    expect(await f.ok("remote_verification.get", f.submitter, { requestId: items[0]!.requestId })).toMatchObject({ own: true, phase: "pending" });
    expect(JSON.stringify(items)).not.toContain("key-1");
  });

  it("serves the worker's protocol to workers alone and everything else to everyone but them", async () => {
    const f = fixture(mode), absent = (id: RemoteOperationId) => refusal("not_found", "operation_not_registered", f.definitions[id].kind === "read" ? null : "not_started");
    for (const id of remoteOperationIds) {
      const isProtocol = workerProtocolIds.some(each => each === id);
      expect([...f.definitions[id].excludedListeners ?? []].sort(), id).toEqual(isProtocol ? ["api", "mcp", "offline", "unix"] : ["offline", "worker"]);
      const outside = isProtocol ? [f.submitter, f.admin, { context: f.world.boundary(mode, "unix").mint(presented()) }] : [f.executor];
      for (const caller of [...outside, { context: mintOfflineContext({ mode, lockHeld: () => true }) }]) expect(await f.call(id, caller, { invalid: CANARY }), id).toMatchObject(absent(id));
    }
    expect(f.broker.writes).toEqual([]);
  });

  it("keeps what a caller sent out of every refusal", async () => {
    const f = fixture(mode);
    await f.register();
    const { attemptId } = await f.assigned();
    const answers = [
      await f.call("remote_verification.submit", f.submitter, f.submission({ workerId: CANARY }), "key-1"),
      await f.call("remote_verification.submit", f.submitter, { ...f.submission(), token: CANARY }),
      await f.call("remote_verification.get", f.submitter, { requestId: CANARY }), await f.poll(f.executor, CANARY),
      await f.report({ ...reports(attemptId).running, sequence: 1, errorCode: CANARY, logs: [CANARY] }), await f.report({ attemptId, logs: [CANARY] }),
      await f.call("worker.register", f.admin, f.registration({ workerId: CANARY, presetIds: [] })),
    ];
    for (const answer of answers) { expect(answer.ok).toBe(false); expect(JSON.stringify(answer)).not.toContain(CANARY); }
    expect(JSON.stringify([...f.idempotency.entries.values()])).not.toContain(CANARY);
  });
});

describe("the two principals in account mode", () => {
  it("records nothing for a submitter or an executor who may not, and gives neither the other's permission", async () => {
    for (const [name, arrange] of Object.entries({
      "submitter disabled": (f: Fixture) => { f.world.grants.kinds.delete(A("sam")); }, "submitter without the role": (f: Fixture) => { f.world.grants.revokeAll(A("sam")); },
      // A role that shows the project and does not run tests.
      "submitter reads only": (f: Fixture) => { f.world.grants.revokeAll(A("sam")); f.grant(A("sam"), "reader"); },
      // An executor may not submit: were its context used for the submitter's decision, or the reverse, one of these would pass.
      "submitter executes only": (f: Fixture) => { f.world.grants.revokeAll(A("sam")); f.grant(A("sam"), "executor"); },
      "executor without the role": (f: Fixture) => { f.world.grants.revokeAll(A("exe")); },
      "executor submits only": (f: Fixture) => { f.world.grants.revokeAll(A("exe")); f.grant(A("exe"), "operator"); },
      "executor of another project": (f: Fixture) => { f.world.grants.revokeAll(A("exe")); f.grant(A("exe"), "executor", "project-b"); },
    })) {
      const f = fixture("better-auth");
      await f.register();
      await f.submit();
      arrange(f);
      expect((await f.polled()).assignments, name).toEqual([]);
      expect(f.broker.state, name).toMatchObject({ attempts: [], requests: [{ phase: "pending" }] });
    }
  });

  it("passes over a request it may not assign and takes the next one, and the first again once it may", async () => {
    const f = fixture("better-auth"), bob = f.agent("bob", "api", "operator");
    await f.register();
    const first = await f.submit(), second = await f.submit({}, bob);
    f.world.grants.revokeAll(A("sam"));
    const { assignments: [assignment] } = await f.polled();
    expect(assignment!.requestId).toBe(second.requestId);
    await f.report(reports(assignment!.attemptId).preparing);
    expect((await f.polled()).assignments).toEqual([]);
    f.grant(A("sam"), "operator");
    expect((await f.polled()).assignments[0]!.requestId).toBe(first.requestId);
  });

  it("decides on each submitter once in a poll, on however many it takes", async () => {
    const reads = async (requests: number) => {
      const f = fixture("better-auth"), last = f.agent("last", "api", "operator");
      await f.register();
      for (let index = 0; index < 40; index++) await f.submit({}, f.agent(`gone-${index}`, "api", "operator"));
      for (let index = 0; index < requests; index++) await f.submit();
      const { requestId } = await f.submit({}, last);
      for (const id of ["sam", ...Array.from({ length: 40 }, (_, index) => `gone-${index}`)]) f.world.grants.revokeAll(A(id));
      const grantsFor = vi.spyOn(f.world.grants, "grantsFor");
      expect((await f.polled()).assignments).toMatchObject([{ requestId }]);
      return grantsFor.mock.calls.filter(([id]) => id === "sam").length;
    };
    const once = await reads(1);
    expect(once).toBeGreaterThan(0);
    expect(await reads(5)).toBe(once);
  });

  it("decides on an unconfirmed assignment again before it delivers it again", async () => {
    for (const account of ["sam", "exe"]) {
      const f = fixture("better-auth");
      await f.register();
      await f.assigned();
      f.world.grants.revokeAll(A(account));
      expect((await f.polled()).assignments, account).toEqual([]);
      expect(f.broker.state.attempts, account).toMatchObject([{ phase: "assigned" }]);
    }
  });

  it("does not run what the installation submitted before accounts, and runs what the local operator submitted", async () => {
    const f = fixture("better-auth"), operator = { context: f.world.operator() };
    await f.register();
    await f.submit();
    f.broker.state.requests[0]!.requestedBy = "installation";
    expect((await f.polled()).assignments).toEqual([]);
    const { requestId } = await f.submit({}, operator);
    expect(f.broker.state.requests[1]!.requestedBy).toBe("operator");
    expect((await f.polled()).assignments).toMatchObject([{ requestId }]);
  });

  it("refuses the reports of an executor that lost its role, and not those about a submitter that did", async () => {
    const f = fixture("better-auth");
    await f.register();
    const { attemptId } = await f.assigned(), steps = reports(attemptId);
    f.world.grants.revokeAll(A("sam"));
    expect(await f.report(steps.preparing)).toMatchObject({ ok: true });
    f.world.grants.revokeAll(A("exe"));
    await unchanged(f, () => f.report(steps.running), refusal("not_found", "resource_not_found"));
    f.grant(A("exe"), "reader");
    await unchanged(f, () => f.report(steps.running), refusal("forbidden", "permission_denied"));
    f.grant(A("exe"), "executor");
    expect(await f.report(steps.running)).toMatchObject({ ok: true });
  });

  it("knows a worker by its own agent account alone", async () => {
    const f = fixture("better-auth"), other = f.agent("other", "worker", "executor");
    await f.register();
    await unchanged(f, () => f.poll(other), refusal("forbidden", "worker_not_registered"));
    const { attemptId } = await f.assigned();
    await unchanged(f, () => f.report(reports(attemptId).preparing, other), refusal("forbidden", "not_assigned"));
  });

  it("lets only an administrator register, never an agent, and asks for a fresh login", async () => {
    const f = fixture("better-auth");
    const refused = async (caller: Caller, expected: object, name: string) => { await unchanged(f, () => f.call("worker.register", caller, f.registration(), "key-1"), expected, name); };
    await refused(f.human("max", "maintainer"), refusal("forbidden", "permission_denied"), "maintainer");
    await refused(f.agent("bot", "api", "operator"), { ok: false, error: { category: "forbidden" } }, "agent");
    const stale = f.world.human("old", { authenticatedAt: f.world.clock.now - 24 * 3_600_000 });
    f.grant(stale.id, "admin");
    await refused(stale, { ok: false, error: { category: "login_stale" } }, "stale login");
    expect(f.definitions["worker.register"].requirement).toEqual({ require: { kind: "installation", permission: "workers:manage" }, agents: false, freshLogin: true });
    expect(await f.register()).toMatchObject({ generation: 1 });
    expect(f.broker.state.workers.worker).toMatchObject({ registeredBy: "ada", accountId: "exe" });
  });

  it("registers an enabled agent account only, and another one only when that is asked for", async () => {
    const f = fixture("better-auth"), refused = (change: object, category: string, reason: string) =>
      unchanged(f, () => f.call("worker.register", f.admin, f.registration(change)), refusal(category, reason), reason);
    f.human("hugo"); f.agent("other", "worker", "executor");
    const { accountId: _account, ...withoutAccount }: Record<string, unknown> = f.registration();
    void _account;
    await unchanged(f, () => f.call("worker.register", f.admin, withoutAccount), refusal("invalid_request", "worker_account_required"), "worker_account_required");
    for (const accountId of ["missing", "hugo"]) await refused({ accountId }, "conflict", "worker_account_unavailable");
    await f.register();
    const { attemptId } = await f.assigned();
    await refused({ accountId: "other" }, "conflict", "worker_executor_differs");
    await refused({ accountId: "other", replaceExecutor: false }, "conflict", "worker_executor_differs");
    // The same executor keeps its registration and its work, whatever the flag says.
    expect(await f.register({ replaceExecutor: true })).toMatchObject({ generation: 1 });
    expect(await f.register({ accountId: "other", replaceExecutor: true })).toMatchObject({ generation: 2, accountId: "other" });
    expect(f.broker.state).toMatchObject({ attempts: [{ id: attemptId, phase: "uncertain" }], requests: [{ phase: "completed" }] });
    await unchanged(f, () => f.poll(), refusal("forbidden", "worker_not_registered"));
    // An account that is gone does not keep its worker's project.
    f.world.grants.kinds.delete(A("other"));
    expect(await f.register({ accountId: "other", presetIds: [] })).toMatchObject({ presetIds: [], generation: 2 });
  });

  it("shows a request to those who run tests on its project, and refuses its cancellation by another of them", async () => {
    const f = fixture("better-auth"), bob = f.agent("bob", "api", "operator"), reader = f.human("rita", "reader"), stranger = f.human("zoe");
    await f.register();
    const { requestId } = await f.submit();
    for (const id of ["remote_verification.get", "remote_verification.get_logs"] as const) {
      expect(await f.call(id, bob, { requestId }), id).toMatchObject({ ok: true });
      expect(await f.call(id, reader, { requestId }), id).toMatchObject(refusal("forbidden", "permission_denied", null));
      expect(await f.call(id, stranger, { requestId }), id).toEqual(await f.call(id, stranger, { requestId: "missing" }));
    }
    expect(await f.ok("remote_verification.get", bob, { requestId })).toMatchObject({ own: false });
    expect(JSON.stringify(await f.ok("remote_verification.get", bob, { requestId }))).not.toMatch(/"(?:sam|exe)"/);
    await unchanged(f, () => f.call("remote_verification.cancel", bob, { requestId }), refusal("forbidden", "not_submitter"));
    await unchanged(f, () => f.call("remote_verification.submit", reader, f.submission()), refusal("forbidden", "permission_denied"));
  });

  it("lists a project's requests for those who run tests on it, agents included, and answers another as for no project", async () => {
    const f = fixture("better-auth"), bob = f.agent("bob", "api", "operator"), reader = f.human("rita", "reader"), stranger = f.human("zoe"), operator = { context: f.world.operator() };
    const list = (caller: Caller, input: object = {}) => f.call("remote_verification.list", caller, { projectId: "project-a", ...input });
    await f.register();
    const { requestId } = await f.submit(), local = await f.submit({}, operator);
    for (const caller of [bob, f.admin]) {
      const answer = await list(caller);
      expect(answer).toMatchObject({ ok: true, value: { items: [{ own: false }, { own: false }] } });
      expect(JSON.stringify(answer)).not.toMatch(/"(?:sam|exe|operator)"/);
      expect(await list(caller, { mine: true })).toMatchObject({ ok: true, value: { items: [], nextCursor: null } });
    }
    expect(await list(f.submitter, { mine: true })).toMatchObject({ ok: true, value: { items: [{ requestId, own: true }] } });
    expect(await list(operator, { mine: true })).toMatchObject({ ok: true, value: { items: [{ requestId: local.requestId, own: true }] } });
    expect(await list(reader)).toMatchObject(refusal("forbidden", "permission_denied", null));
    expect(await list(stranger)).toMatchObject(refusal("not_found", "resource_not_found", null));
    expect(await list(stranger)).toEqual(await list(stranger, { projectId: "missing" }));
    // A cursor is no way to ask about a project the caller cannot see.
    expect(await list(stranger, { cursor: requestId })).toEqual(await list(stranger));
  });

  it("decides again before a page that was read earlier is released, and releases none that changed since", async () => {
    const f = fixture("better-auth"), input = { projectId: "project-a" };
    await f.register();
    await f.submit();
    const page = await f.ok("remote_verification.list", f.submitter, input), commit = vi.fn();
    const release = () => f.runner.readRelease(f.definitions["remote_verification.list"], f.submitter.context, input,
      { eligible: () => true, connected: () => true, deadline: Number.MAX_SAFE_INTEGER, expectedCanonical: canonicalJson(page), commit });
    expect(await release()).toMatchObject({ status: "committed" });
    expect(commit).toHaveBeenCalledExactlyOnceWith(page);
    await f.submit();
    expect(await release()).toMatchObject({ status: "refused", error: { reason: "release_payload_changed" } });
    f.world.grants.revokeAll(A("sam"));
    expect(await release()).toMatchObject({ status: "refused", error: { category: "not_found", reason: "resource_not_found" } });
    expect(commit).toHaveBeenCalledOnce();
  });

  it("lets an administrator and the operator end a request whose submitter lost the role or the account", async () => {
    const f = fixture("better-auth"), operator = { context: f.world.operator() };
    await f.register();
    const running = await f.assigned(), waiting = await f.submit(), { attemptId } = running;
    f.world.grants.revokeAll(A("sam"));
    // Without the role the waiting request is not delivered, and stays unfinished until somebody ends it.
    expect((await f.polled()).assignments.some(({ requestId }) => requestId === waiting.requestId)).toBe(false);
    expect(await f.ok("remote_verification.cancel", f.admin, { requestId: waiting.requestId })).toEqual({ requestId: waiting.requestId, phase: "cancelled", cancellationRequested: true });
    f.world.grants.kinds.delete(A("sam"));
    expect(await f.ok("remote_verification.cancel", operator, { requestId: running.requestId })).toEqual({ requestId: running.requestId, phase: "assigned", cancellationRequested: true });
    expect(await f.polled()).toMatchObject({ cancellations: [attemptId] });
    expect(await f.report(reports(attemptId).cancelled)).toMatchObject({ ok: true });
    expect(await f.ok("remote_verification.get", f.admin, { requestId: running.requestId })).toMatchObject({ phase: "cancelled", own: false });
  });
});

describe.each(["open", "token"] as const)("the installation as the executor in %s mode", mode => {
  it("refuses an account at the registration and a worker registered with one", async () => {
    const f = fixture(mode);
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration({ accountId: "exe" })), refusal("invalid_request", "worker_account_not_supported"));
    await f.register();
    Object.assign(f.broker.state.workers.worker!, { accountId: "exe" });
    await unchanged(f, () => f.poll(), refusal("forbidden", "worker_not_registered"));
    await unchanged(f, () => f.call("worker.register", f.admin, f.registration()), refusal("conflict", "worker_executor_differs"));
    expect(await f.register({ replaceExecutor: true })).toMatchObject({ generation: 2, accountId: null });
    expect(await f.poll()).toMatchObject({ ok: true });
  });
});

describe("a request of an old release", () => {
  const legacy = { id: "legacy", projectId: null, workerId: "worker", requestedBy: "sam", commitSha: SHA, presetId: PRESET, phase: "pending" as const, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
  it("is found by full authority alone while its project was never mapped, and is never assigned", async () => {
    const f = fixture("better-auth"), operator = { context: f.world.operator() };
    await f.register();
    f.broker.state.requests.push({ ...legacy });
    expect(await f.call("remote_verification.get_logs", operator, { requestId: "legacy" })).toMatchObject({ ok: true, value: { logs: [] } });
    expect(await f.call("remote_verification.get", operator, { requestId: "legacy" })).toMatchObject(refusal("conflict", "remote_request_unmapped", null));
    for (const caller of [f.submitter, f.admin]) expect(await f.call("remote_verification.get_logs", caller, { requestId: "legacy" })).toMatchObject(refusal("not_found", "resource_not_found", null));
    expect((await f.polled()).assignments).toEqual([]);
    expect(await f.ok("remote_verification.list", operator, { projectId: "project-a" })).toEqual({ items: [], nextCursor: null });
    // Mapped to a project it is one of that project's, its submitter's own, and never a success of the new registration.
    f.broker.state.requests[0]!.projectId = "project-a";
    expect(await f.ok("remote_verification.list", f.submitter, { projectId: "project-a", mine: true })).toMatchObject({ items: [{ requestId: "legacy", projectId: "project-a", own: true, attempt: null }] });
    expect(await f.ok("remote_verification.list", f.submitter, { projectId: "project-a", succeeded: true })).toEqual({ items: [], nextCursor: null });
  });

  it("keeps its output readable when its worker cut a line inside a surrogate pair", async () => {
    const f = fixture("open");
    await f.register();
    const { requestId, attemptId } = await f.assigned(), cut = "x\ud83d";
    f.broker.state.reports.push({ attemptId, localRunId: "run", sequence: 1, phase: "preparing", logs: [cut, "whole \u{1f600}"] });
    expect(await f.ok("remote_verification.get_logs", f.submitter, { requestId })).toMatchObject({ logs: ["x\ufffd", "whole \u{1f600}"] });
    expect(f.broker.state.reports[0]!.logs[0]).toBe(cut);
  });

  it("does not make its worker one that may work, before it is registered again under the same ID", async () => {
    const f = fixture("better-auth");
    f.broker.state.workers.worker = { id: "worker", name: "Old", status: "active", accountId: null, generation: 0, registeredAt: null, registeredBy: null, lastContactAt: null };
    await unchanged(f, () => f.poll(), refusal("forbidden", "worker_not_registered"));
    expect(await f.register()).toMatchObject({ generation: 1 });
    expect(await f.poll()).toMatchObject({ ok: true });
  });
});

it("retains the answers of the three operations of people, and of no message of the worker", async () => {
  const f = fixture("token");
  await f.register();
  for (const id of remoteOperationIds) expect("retain" in f.definitions[id] && f.definitions[id].retain === true, id).toBe(remoteMutationIds.some(each => each === id));
  await f.submit();
  expect(await f.call("worker.poll", f.executor, { version: 2, workerId: "worker" }, "key-1")).toMatchObject({ ok: false, error: { category: "invalid_request" } });
  expect(f.broker.state.attempts).toEqual([]);
});
