// test-tier: heavy (durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EnqueueTestInput } from "@/server/modules/verification";
import type { RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import type { TestRun } from "@/shared/contracts";
import { emptyTelemetry } from "@/server/modules/verification";
import { legacySourceEvidence } from "@/server/test-source-attribution";
import { SqliteStateStore } from "@/server/sqlite-store";
import { parseRemoteInput } from "@/shared/contracts/remote-operations";
import { remoteReportSchema, type RemoteAssignment, type RemotePollResult } from "@/shared/contracts/remote-verification";
import { RemoteVerificationWorker } from "./remote-worker";
import type { WorkerReceipt } from "./connection-contracts";
import { addRegistration } from "../../../../tests/support/stored-state";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
/** The broker as the worker sees it: one request, ordered reports, an idempotent replay and recovery that never redelivers. */
class Broker {
  readonly reports: RemoteWorkerReport[] = [];
  phase: "assigned" | RemoteWorkerReport["phase"] = "assigned";
  cancelled = false;
  constructor(readonly assignment: RemoteAssignment) {}
  recover() { if (!["succeeded", "failed", "cancelled"].includes(this.phase)) this.phase = "uncertain"; }
  poll(): RemotePollResult {
    return { version: 2, assignments: this.phase === "assigned" ? [this.assignment] : [], cancellations: this.cancelled ? [this.assignment.attemptId] : [] };
  }
  report(input: RemoteWorkerReport) {
    if (input.attemptId !== this.assignment.attemptId) throw new Error("unknown_attempt");
    const accepted = this.reports[input.sequence - 1];
    if (accepted ? JSON.stringify(accepted) !== JSON.stringify(input) : input.sequence !== this.reports.length + 1) throw new Error("report_conflict");
    if (accepted) return;
    this.reports.push(input);
    this.phase = input.phase;
  }
}
/** What `HttpRemoteWorkerTransport` throws for a refusal, as the loop reads it. */
const refused = (status: number, retry: string | null, retryAfterSeconds: number | null = null) =>
  Object.assign(new Error(`refused_${status}`), { status, retry, retryAfterSeconds });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "wtc-remote-restart-")); roots.push(root);
  const assignment: RemoteAssignment = { requestId: "request", attemptId: "attempt", projectId: "project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) };
  const broker = new Broker(assignment);
  const transport = { poll: async () => broker.poll(), report: async (input: RemoteWorkerReport) => { broker.report(input); } };
  const receipt: WorkerReceipt = { assignment, localRunId: "stable-run", cancellationRequested: false, reports: [], acknowledgedSequence: 0 };
  return { workerPath: join(root, "worker.sqlite3"), broker, transport, receipt };
}
const report = (assignment: RemoteAssignment, sequence: number, phase: "preparing" | "running" | "succeeded") => remoteReportSchema.parse({ attemptId: assignment.attemptId, sequence, phase, localRunId: "stable-run", ...(phase !== "preparing" ? { executedCommitSha: assignment.commitSha, presetFingerprint: "b".repeat(64), environmentFingerprint: "c".repeat(64), ...(phase === "succeeded" ? { exitCode: 0, execution: { queuedAt: "2026-10-23T00:00:00.000Z", startedAt: "2026-10-23T00:00:01.000Z", finishedAt: "2026-10-23T00:00:02.000Z", termination: "exit", cleanup: "confirmed" }, source: { attribution: "observed_match", finishCommitSha: assignment.commitSha, queueComparison: "match", executionComparison: "match", reasonCodes: [] } } : {}) } : {}) });

it("persists acceptance before enqueue and never reexecutes unknown work after a restart", async () => {
  const f = fixture();
  const workerStore = new SqliteStateStore(f.workerPath);
  workerStore.remoteConnection.accept(f.receipt);
  workerStore.close();
  const reopened = new SqliteStateStore(f.workerPath);
  const enqueue = vi.fn(), resolve = vi.fn(), cancel = vi.fn(), blockAdmission = vi.fn();
  const worker = new RemoteVerificationWorker("worker", reopened.remoteConnection, { enqueue, cancel, blockAdmission }, () => null, { resolve }, f.transport);
  try {
    f.broker.recover();
    await worker.tick();
    expect(f.broker.reports).toMatchObject([{ phase: "uncertain" }]);
    expect(reopened.remoteConnection.receipt(f.receipt.assignment.attemptId)).toMatchObject({ localRunId: "stable-run", reports: [{ phase: "uncertain" }] });
    expect(enqueue).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled();
    expect(blockAdmission).toHaveBeenCalledWith("remote_execution_cleanup_unconfirmed");
  } finally { await worker.close(); reopened.close(); }
});

it("reopens and replays a durable terminal outbox after an ACK is lost, preserving cancellation intent", async () => {
  const f = fixture();
  const preparing = report(f.receipt.assignment, 1, "preparing"), running = report(f.receipt.assignment, 2, "running"), succeeded = report(f.receipt.assignment, 3, "succeeded");
  for (const input of [preparing, running, succeeded]) f.broker.report(input);
  const workerStore = new SqliteStateStore(f.workerPath);
  workerStore.remoteConnection.accept({ ...f.receipt, reports: [preparing, running, succeeded], acknowledgedSequence: 2, cancellationRequested: true });
  workerStore.close();
  const reopened = new SqliteStateStore(f.workerPath);
  const enqueue = vi.fn(), resolve = vi.fn(), uploaded = vi.fn(f.transport.report);
  const worker = new RemoteVerificationWorker("worker", reopened.remoteConnection, { enqueue, cancel: vi.fn(), blockAdmission: vi.fn() }, () => null, { resolve }, { ...f.transport, report: uploaded });
  try {
    f.broker.recover(); await worker.tick();
    expect(uploaded).toHaveBeenCalledExactlyOnceWith(succeeded);
    expect(f.broker.phase).toBe("succeeded");
    expect(reopened.remoteConnection.receipt(f.receipt.assignment.attemptId)).toMatchObject({ acknowledgedSequence: 3, cancellationRequested: true });
    expect(enqueue).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled();
  } finally { await worker.close(); reopened.close(); }
});

function localRun(projectId: string, path: string, overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: "stable-run", projectId, worktreePath: path, worktreeHead: "a".repeat(40), worktreeBranch: null, worktreeDirty: false,
    presetId: "node:test", presetName: "test", adapter: "node", actor: "remote-worker:worker", phase: "cancelled", queuePosition: null,
    executable: process.execPath, args: ["check.cjs"], cwd: path, queuedAt: "2026-10-23T00:00:00.000Z",
    startedAt: "2026-10-23T00:00:01.000Z", finishedAt: "2026-10-23T00:00:02.000Z", exitCode: null, signal: "SIGTERM", error: null,
    logs: [], environmentMode: "clean", environmentProfile: "remote-secret-free-v1", inheritedServerProfile: null, environmentVariableNames: [],
    source: legacySourceEvidence(), telemetry: { ...emptyTelemetry("observed"), termination: "cancel", cleanup: "confirmed", finalizedAt: "2026-10-23T00:00:03.000Z" },
    ...overrides,
  };
}
/** What the queue holds of a run it was given and has not started. */
const waitingRun = () => localRun("local-project", "/fixture", { phase: "queued", startedAt: null, finishedAt: null, telemetry: { ...emptyTelemetry("observed"), cleanup: "pending", finalizedAt: null } });

it.each(["confirmed", "not_required", "unknown"] as const)("retains %s cleanup in an uncertain receipt after local history pruning and restart", async cleanup => {
  const f = fixture();
  let workerStore = new SqliteStateStore(f.workerPath);
  const project = addRegistration(workerStore, { name: "Worker", repositoryPath: roots.at(-1)!, port: 3197, executable: "", args: [], launchPreset: "none" });
  const run = localRun(project.id, project.repositoryPath, { phase: "interrupted" });
  run.telemetry!.cleanup = cleanup;
  workerStore.saveTestRun(run);
  workerStore.remoteConnection.accept({ ...f.receipt, reports: [report(f.receipt.assignment, 1, "preparing"), report(f.receipt.assignment, 2, "running")] });
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() };
  const execution = { resolve: vi.fn() };
  const { transport } = f;
  for (const input of [report(f.receipt.assignment, 1, "preparing"), report(f.receipt.assignment, 2, "running")]) f.broker.report(input);
  const first = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, id => workerStore.getTestRun(id), execution, transport);
  expect(workerStore.remoteConnection.receipt(f.receipt.assignment.attemptId)?.reports.at(-1)).toMatchObject({ phase: "uncertain", execution: { cleanup } });
  await first.close();
  // Real detail retention, rather than a mock returning null, removes the interrupted run.
  for (let index = 0; index < 51; index++) workerStore.saveTestRun(localRun(project.id, project.repositoryPath, {
    id: `newer-${index}`, phase: "passed", queuedAt: new Date(Date.parse(run.queuedAt) + index + 1).toISOString(),
  }));
  expect(workerStore.getTestRun(run.id)).toBeNull();
  workerStore.close();
  workerStore = new SqliteStateStore(f.workerPath);
  jobs.blockAdmission.mockClear();
  const restarted = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, id => workerStore.getTestRun(id), execution, transport);
  try {
    await restarted.tick();
    expect(f.broker.reports.at(-1)).toMatchObject({ phase: "uncertain", execution: { cleanup } });
    if (cleanup === "unknown") expect(jobs.blockAdmission).toHaveBeenCalledWith("remote_execution_cleanup_unconfirmed");
    else expect(jobs.blockAdmission).not.toHaveBeenCalled();
    expect(jobs.enqueue).not.toHaveBeenCalled();
    expect(execution.resolve).not.toHaveBeenCalled();
  } finally { await restarted.close(); workerStore.close(); }
});

it("backs off a definitively refused attempt alone, for five minutes at most, while the poll and other attempts go on", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const next = { ...f.receipt.assignment, attemptId: "next-attempt", requestId: "next-request" };
  for (const assignment of [f.receipt.assignment, next]) workerStore.remoteConnection.accept({ ...f.receipt, assignment,
    reports: [report(assignment, 1, "preparing"), report(assignment, 2, "running"), report(assignment, 3, "succeeded")] });
  const evidence = JSON.stringify(workerStore.remoteConnection.receipt("attempt"));
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, execution = { resolve: vi.fn() };
  let clock = 0, refusing = true;
  const poll = vi.fn(async () => ({ version: 2 as const, assignments: [], cancellations: [] }));
  const upload = vi.fn(async (input: RemoteWorkerReport) => { if (refusing && input.attemptId === "attempt") throw refused(403, "none"); });
  const start = () => new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => null, execution, { poll, report: upload }, undefined, undefined, () => clock);
  let worker = start();
  const sent = () => upload.mock.calls.splice(0).map(([input]) => `${input.attemptId}#${input.sequence}`);
  try {
    await expect(worker.tick()).rejects.toThrow("refused_403");
    expect(sent()).toEqual(["attempt#1", "next-attempt#1", "next-attempt#2"]);
    // The refused attempt takes no upload slot while it waits, and nothing reports a failure.
    await worker.tick();
    expect(sent()).toEqual(["next-attempt#3"]);
    for (const seconds of [5, 10, 20, 40, 80, 160, 300, 300]) {
      clock += seconds * 1000 - 1;
      await worker.tick();
      expect(sent(), `${seconds} s`).toEqual([]);
      clock += 1;
      await expect(worker.tick(), `${seconds} s`).rejects.toThrow("refused_403");
      expect(sent(), `${seconds} s`).toEqual(["attempt#1"]);
    }
    expect(poll).toHaveBeenCalledTimes(18);
    expect(JSON.stringify(workerStore.remoteConnection.receipt("attempt"))).toBe(evidence);
    // In memory only: a restart asks again at once.
    await worker.close(); worker = start();
    refusing = false;
    await worker.tick();
    expect(sent()).toEqual(["attempt#1", "attempt#2", "attempt#3"]);
    expect(workerStore.remoteConnection.receipt("attempt")?.acknowledgedSequence).toBe(3);
    expect(jobs.enqueue).not.toHaveBeenCalled(); expect(execution.resolve).not.toHaveBeenCalled();
  } finally { await worker.close(); workerStore.close(); }
});

it("tells each changed state of the exchange once, however often a failure repeats, and only its codes", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const secret = "wts_secret-token-value", address = "https://broker.internal:8443";
  const denied = Object.assign(refused(403, "none"), { message: `${address} ${secret}`, category: "forbidden", reason: "worker_unregistered" });
  const lost = Object.assign(new Error(`connect ECONNREFUSED ${address}`), { cause: new Error(secret) });
  const credential = Object.assign(new Error(`${secret} in ${f.workerPath}`), { credentialUnusable: true });
  let error: Error | null = null;
  const events: unknown[] = [];
  const poll = vi.fn(async () => { if (error) throw error; return { version: 2 as const, assignments: [], cancellations: [] }; });
  const observe = vi.fn((event: unknown) => { events.push(event); throw new Error("a broken log"); });
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() },
    () => null, { resolve: vi.fn() }, { poll, report: vi.fn() }, undefined, undefined, undefined, observe);
  const ticks = async (next: Error | null) => {
    error = next;
    for (let index = 0; index < 3; index++) await (next ? expect(worker.tick()).rejects.toBe(next) : worker.tick());
    return events.splice(0);
  };
  try {
    expect(await ticks(null)).toEqual([]);
    expect(await ticks(denied)).toEqual([{ state: "refused", status: 403, category: "forbidden", reason: "worker_unregistered" }]);
    expect(await ticks(refused(401, "reauthenticate"))).toEqual([{ state: "refused", status: 401, category: null, reason: null }]);
    expect(await ticks(lost)).toEqual([{ state: "unreachable" }]);
    expect(await ticks(credential)).toEqual([{ state: "credential_unusable" }]);
    expect(await ticks(null)).toEqual([{ state: "restored" }]);
    expect(await ticks(lost)).toEqual([{ state: "unreachable" }]);
    expect(poll).toHaveBeenCalledTimes(21);
    const told = JSON.stringify(observe.mock.calls);
    for (const text of [secret, "broker.internal", f.workerPath]) expect(told).not.toContain(text);
  } finally { await worker.close(); workerStore.close(); }
});

it("tells a definitive refusal of a report once per attempt, and a passing one not at all", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const passing = { ...f.receipt.assignment, attemptId: "passing", requestId: "passing-request" };
  for (const assignment of [f.receipt.assignment, passing]) workerStore.remoteConnection.accept({ ...f.receipt, assignment,
    reports: [report(assignment, 1, "preparing"), report(assignment, 2, "running"), report(assignment, 3, "succeeded")] });
  let clock = 0, refusing = true;
  const observe = vi.fn();
  const upload = vi.fn(async (input: RemoteWorkerReport) => {
    if (refusing) throw Object.assign(refused(input.attemptId === "attempt" ? 409 : 503, input.attemptId === "attempt" ? "none" : "retry"), { category: "conflict", reason: "stale_report" });
  });
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() },
    () => null, { resolve: vi.fn() }, { poll: async () => ({ version: 2, assignments: [], cancellations: [] }), report: upload }, undefined, undefined, () => clock, observe);
  try {
    for (let index = 0; index < 4; index++) { await expect(worker.tick()).rejects.toThrow("refused_"); clock += 300_000; }
    expect(upload.mock.calls.filter(([input]) => input.attemptId === "attempt")).toHaveLength(4);
    refusing = false;
    for (let index = 0; index < 3; index++) await worker.tick();
    expect(workerStore.remoteConnection.receipt("attempt")?.acknowledgedSequence).toBe(3);
    expect(observe.mock.calls).toEqual([[{ state: "report_refused", attemptId: "attempt", status: 409, category: "conflict", reason: "stale_report" }]]);
  } finally { await worker.close(); workerStore.close(); }
});

it.each([
  ["a lost answer", new Error("fetch failed"), 0],
  ["a missing or rotated credential", refused(401, "reauthenticate"), 0],
  ["a busy state", refused(409, "retry"), 0],
  ["a broker failure", refused(503, "retry"), 0],
  ["a rate limit without a time", refused(429, "retry"), 0],
  ["a rate limit", refused(429, "retry", 30), 30],
  ["a rate limit beyond the bound", refused(429, "retry", 90_000), 300],
  ["a final conflict", refused(409, "none"), 5],
  ["an unknown protocol answer", refused(404, null), 5],
] as const)("asks again after %s without a growing delay unless repeating cannot succeed", async (_label, error, seconds) => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  workerStore.remoteConnection.accept({ ...f.receipt, acknowledgedSequence: 2,
    reports: [report(f.receipt.assignment, 1, "preparing"), report(f.receipt.assignment, 2, "running"), report(f.receipt.assignment, 3, "succeeded")] });
  let clock = 0;
  const upload = vi.fn<(input: RemoteWorkerReport) => Promise<void>>().mockRejectedValueOnce(error).mockResolvedValue();
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() },
    () => null, { resolve: vi.fn() }, { poll: async () => ({ version: 2, assignments: [], cancellations: [] }), report: upload }, undefined, undefined, () => clock);
  try {
    await expect(worker.tick()).rejects.toBe(error);
    if (seconds) { clock = seconds * 1000 - 1; await worker.tick(); expect(upload).toHaveBeenCalledTimes(1); clock++; }
    await worker.tick();
    expect(upload).toHaveBeenCalledTimes(2);
    expect(upload.mock.calls[1]).toEqual(upload.mock.calls[0]);
  } finally { await worker.close(); workerStore.close(); }
});

it("pauses the exchange for the Retry-After of a refused poll while local evidence is still collected", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  let clock = 0, run = localRun("local", "/fixture", { phase: "running", finishedAt: null, telemetry: { ...emptyTelemetry("observed"), cleanup: "pending", finalizedAt: null } });
  const execution = { resolve: vi.fn(async (_assignment: RemoteAssignment, _receipt: WorkerReceipt, running: (evidence: Partial<RemoteWorkerReport>) => void) => {
    running({ executedCommitSha: "a".repeat(40), presetFingerprint: "b".repeat(64), environmentFingerprint: "c".repeat(64) }); return {} as EnqueueTestInput;
  }) };
  const poll = vi.fn(f.transport.poll);
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, () => run, execution,
    { ...f.transport, poll }, undefined, undefined, () => clock);
  try {
    await worker.tick();
    poll.mockRejectedValueOnce(refused(401, "reauthenticate"));
    await expect(worker.tick()).rejects.toThrow("refused_401");
    // Not paused: the next poll follows at once, and a rate limit asks for a time.
    poll.mockRejectedValueOnce(refused(429, "retry", 20));
    await expect(worker.tick()).rejects.toThrow("refused_429");
    expect(poll).toHaveBeenCalledTimes(3);
    run = { ...run, ...localRun("local", "/fixture", { phase: "passed", exitCode: 0, signal: null }) };
    clock = 19_999; await worker.tick();
    expect(poll).toHaveBeenCalledTimes(3);
    expect(workerStore.remoteConnection.receipt("attempt")?.reports.at(-1)).toMatchObject({ phase: "succeeded" });
    clock = 20_000; await worker.tick();
    expect(poll).toHaveBeenCalledTimes(4);
    expect(f.broker.phase).toBe("succeeded");
  } finally { await worker.close(); workerStore.close(); }
});

it("stores only well-formed text of a run, a character cut at the line limit included, and sends a stored report as it is", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const broken = { ...report(f.receipt.assignment, 1, "preparing"), logs: ["stored \ud83d by an older worker"] };
  const older = { ...f.receipt.assignment, attemptId: "older", requestId: "older-request" };
  workerStore.remoteConnection.accept({ ...f.receipt, reports: [report(f.receipt.assignment, 1, "preparing"), report(f.receipt.assignment, 2, "running")] });
  workerStore.remoteConnection.accept({ ...f.receipt, assignment: older, localRunId: "older-run", reports: [{ ...broken, attemptId: "older" }, { ...report(older, 2, "succeeded"), localRunId: "older-run" }] });
  const cut = `${"x".repeat(1999)}\u{1f600}`;
  const run = localRun("local", "/fixture", { phase: "passed", exitCode: 0, signal: null, logs: [cut, "low \udc00 alone", "zażółć \u{1f600}"] });
  const uploaded: string[] = [];
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, id => id === "stable-run" ? run : null, { resolve: vi.fn() }, {
    poll: async () => ({ version: 2, assignments: [], cancellations: [] }), report: async input => { uploaded.push(JSON.stringify(input)); },
  });
  try {
    const stored = workerStore.remoteConnection.receipt("attempt")!.reports.at(-1)!;
    expect(stored.logs).toEqual([`${"x".repeat(1999)}\ufffd`, "low \ufffd alone", "zażółć \u{1f600}"]);
    expect(() => parseRemoteInput("worker.report", { version: 2, workerId: "worker", report: stored })).not.toThrow();
    for (let index = 0; index < 3; index++) await worker.tick();
    expect(uploaded).toContain(JSON.stringify({ ...broken, attemptId: "older" }));
    expect(uploaded).toContain(JSON.stringify(stored));
  } finally { await worker.close(); workerStore.close(); }
});

it.each([
  ["capacity", "worker_receipt_capacity_exhausted"],
  ["conflict", "assignment_conflict"],
  ["forbidden", "assignment_forbidden"],
] as const)("uploads existing reports despite a repeated %s acceptance failure", async (kind, error) => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const assignment = f.receipt.assignment;
  const reports = [report(assignment, 1, "preparing"), report(assignment, 2, "running"), report(assignment, 3, "succeeded")];
  // At the limit nothing here may leave: an audited recovery is kept for good, an uncertain end is still open.
  const kept = { recovery: { provenance: {}, audit: {} } } as unknown as Pick<WorkerReceipt, "recovery">;
  workerStore.remoteConnection.accept({ ...f.receipt, ...(kind === "capacity" ? kept : {}), reports });
  if (kind === "capacity") workerStore.remoteConnection.atomic(() => {
    for (let index = 1; index < 1000; index++) {
      const tombstone = { ...assignment, attemptId: `history-${index}`, requestId: `history-request-${index}` };
      workerStore.remoteConnection.accept({ ...f.receipt, assignment: tombstone,
        reports: [report(tombstone, 1, "preparing"), report(tombstone, 2, "running"), { ...report(tombstone, 3, "succeeded"), phase: "uncertain" }], acknowledgedSequence: 3,
      });
    }
  });
  const rejected = kind === "capacity" ? { ...assignment, attemptId: "over-capacity" }
    : kind === "conflict" ? { ...assignment, commitSha: "d".repeat(40) }
      : { ...assignment, workerId: "other-worker" };
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, execution = { resolve: vi.fn() };
  const uploaded = vi.fn(f.transport.report), observe = vi.fn();
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => null, execution, {
    poll: async () => ({ version: 2, assignments: [rejected, assignment], cancellations: [] }), report: uploaded,
  }, undefined, undefined, undefined, observe);
  try {
    await expect(worker.tick()).rejects.toThrow(error);
    expect(uploaded.mock.calls.map(([input]) => input)).toEqual(reports);
    expect(f.broker.phase).toBe("succeeded");
    expect(workerStore.remoteConnection.receipt(assignment.attemptId)).toMatchObject({ reports, acknowledgedSequence: 3 });
    uploaded.mockClear();
    await expect(worker.tick()).rejects.toThrow(error);
    expect(uploaded).not.toHaveBeenCalled();
    expect(workerStore.remoteConnection.receipts()).toHaveLength(kind === "capacity" ? 1000 : 1);
    // Offered on every poll, told once.
    expect(observe.mock.calls).toEqual([[{ state: "assignment_not_accepted", attemptId: rejected.attemptId, reason: error }]]);
    expect(workerStore.remoteConnection.receipt("over-capacity")).toBeNull();
    expect(jobs.enqueue).not.toHaveBeenCalled(); expect(execution.resolve).not.toHaveBeenCalled();
  } finally { await worker.close(); workerStore.close(); }
}, 15_000);

it("cancels live work once and reports its end only after the local cleanup", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  let run: TestRun | null = null;
  const jobs = { enqueue: vi.fn((input: EnqueueTestInput) => {
    run = localRun("local-project", "/fixture", { id: input.runId!, phase: "running", finishedAt: null,
      telemetry: { ...emptyTelemetry("observed"), cleanup: "pending", finalizedAt: null } });
    return run;
  }), cancel: vi.fn(), blockAdmission: vi.fn() };
  const execution = { resolve: vi.fn(async (assignment: RemoteAssignment, _receipt: WorkerReceipt, running: (evidence: Partial<RemoteWorkerReport>) => void) => {
    running({ executedCommitSha: assignment.commitSha, presetFingerprint: "b".repeat(64), environmentFingerprint: "c".repeat(64) });
    return {} as EnqueueTestInput;
  }) };
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => run, execution, f.transport);
  let restarted: RemoteVerificationWorker | null = null;
  try {
    await worker.tick();
    expect(f.broker.phase).toBe("running");
    f.broker.recover(); f.broker.cancelled = true;
    await worker.tick();
    const receipt = workerStore.remoteConnection.receipts()[0];
    expect(jobs.cancel).toHaveBeenCalledExactlyOnceWith(receipt.localRunId, "remote-worker:worker");
    expect(receipt.cancellationRequested).toBe(true);
    // Nothing infers a process exit from the delivery of the cancellation.
    expect(f.broker.phase).toBe("uncertain");
    run = localRun("local-project", "/fixture", { id: receipt.localRunId });
    await worker.tick();
    expect(f.broker.phase).toBe("cancelled");
    expect(workerStore.remoteConnection.receipt(receipt.assignment.attemptId)?.reports.at(-1)).toMatchObject({ phase: "cancelled", execution: { cleanup: "confirmed" } });
    await worker.close();
    restarted = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => run, execution, f.transport);
    for (let index = 0; index < 3; index++) await restarted.tick();
    expect(jobs.enqueue).toHaveBeenCalledOnce();
    expect(execution.resolve).toHaveBeenCalledOnce();
    expect(jobs.blockAdmission).not.toHaveBeenCalled();
  } finally { await worker.close(); await restarted?.close(); workerStore.close(); }
});

it("never executes an assignment that arrives with its cancellation, on replay or restart", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  f.broker.cancelled = true;
  const poll = f.broker.poll();
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, execution = { resolve: vi.fn() };
  const transport = { ...f.transport, poll: async () => poll };
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => null, execution, transport);
  let restarted: RemoteVerificationWorker | null = null;
  try {
    await worker.tick(); await worker.tick();
    expect(f.broker.phase).toBe("cancelled");
    const saved = workerStore.remoteConnection.receipt("attempt");
    expect(saved).toMatchObject({ cancellationRequested: true, acknowledgedSequence: 2, reports: [{ phase: "preparing" }, { phase: "cancelled" }] });
    await worker.close();
    restarted = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => null, execution, transport);
    await restarted.tick();
    expect(workerStore.remoteConnection.receipt("attempt")).toEqual(saved);
    expect(jobs.enqueue).not.toHaveBeenCalled(); expect(execution.resolve).not.toHaveBeenCalled();
    expect(jobs.cancel).not.toHaveBeenCalled(); expect(jobs.blockAdmission).not.toHaveBeenCalled();
  } finally { await worker.close(); await restarted?.close(); workerStore.close(); }
});

it("keeps a compact 1000-receipt replay index and reads only an unacknowledged report body on demand", async () => {
  const f = fixture();
  const workerStore = new SqliteStateStore(f.workerPath);
  const logs = Array.from({ length: 8 }, () => "history-must-stay-on-disk:" + "x".repeat(1900));
  workerStore.remoteConnection.atomic(() => {
    for (let index = 0; index < 1000; index++) {
      const assignment = { ...f.receipt.assignment, attemptId: `history-${index}`, requestId: `request-${index}` };
      workerStore.remoteConnection.accept({ ...f.receipt, assignment, acknowledgedSequence: index === 999 ? 2 : 3,
        reports: [report(assignment, 1, "preparing"), report(assignment, 2, "running"), { ...report(assignment, 3, "succeeded"), logs }],
      });
    }
  });
  workerStore.close();
  const reopened = new SqliteStateStore(f.workerPath);
  const summaries = reopened.remoteConnection.receipts();
  expect(summaries).toHaveLength(1000);
  expect(Buffer.byteLength(JSON.stringify(summaries))).toBeLessThan(1024 * 1024);
  expect(JSON.stringify(summaries)).not.toContain("history-must-stay-on-disk");
  const read = vi.spyOn(reopened.remoteConnection, "receipt");
  const enqueue = vi.fn(), resolve = vi.fn();
  const duplicate = summaries[0].assignment;
  let rejectReport = true;
  const upload = vi.fn<(input: RemoteWorkerReport) => Promise<void>>(async () => { if (rejectReport) throw new Error("retry later"); });
  const transport = { poll: async () => ({ version: 2 as const, assignments: [duplicate], cancellations: [] }), report: upload };
  const worker = new RemoteVerificationWorker("worker", reopened.remoteConnection, { enqueue, cancel: vi.fn(), blockAdmission: vi.fn() }, () => null, { resolve }, transport);
  try {
    expect(read).not.toHaveBeenCalled();
    // The worker retains exactly the compact index, including duplicate tombstones.
    const retained = Reflect.get(worker, "receipts") as Map<string, unknown>;
    expect(Buffer.byteLength(JSON.stringify([...retained.values()]))).toBeLessThan(1024 * 1024);
    await expect(worker.tick()).rejects.toThrow("retry later");
    await expect(worker.tick()).rejects.toThrow("retry later");
    expect(read.mock.calls).toEqual([["history-999"], ["history-999"]]);
    expect(upload.mock.calls[0]).toEqual(upload.mock.calls[1]);
    rejectReport = false;
    await worker.tick();
    expect(upload.mock.calls[2]).toEqual(upload.mock.calls[0]);
    read.mockClear();
    await worker.tick();
    expect(read).not.toHaveBeenCalled();
    expect(Buffer.byteLength(JSON.stringify([...retained.values()]))).toBeLessThan(1024 * 1024);
    expect(JSON.stringify([...retained.values()])).not.toContain("history-must-stay-on-disk");
    expect(enqueue).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled();
    // Full immutable evidence is still available for local diagnostics/replay.
    expect(reopened.remoteConnection.receipt("history-999")?.reports.at(-1)?.logs).toEqual(logs);
  } finally { await worker.close(); reopened.close(); }
}, 15_000);

describe("at the limit of 1000 receipts", () => {
  type Change = (receipt: WorkerReceipt) => Partial<WorkerReceipt>;
  /** Uncertain, acknowledged receipts, which stay; those named are finished in the given way. Stored in the order of their index. */
  function full(changes: Record<number, Change>) {
    const f = fixture(), store = new SqliteStateStore(f.workerPath);
    store.remoteConnection.atomic(() => {
      for (let index = 0; index < 1000; index++) {
        const assignment = { ...f.receipt.assignment, attemptId: `history-${index}`, requestId: `history-request-${index}` };
        const receipt: WorkerReceipt = { ...f.receipt, assignment, localRunId: `run-${index}`, acknowledgedSequence: 3,
          reports: [report(assignment, 1, "preparing"), report(assignment, 2, "running"), { ...report(assignment, 3, "succeeded"), phase: "uncertain" }] };
        store.remoteConnection.accept({ ...receipt, ...changes[index]?.(receipt) });
      }
    });
    return { ...f, store, next: { ...f.receipt.assignment, attemptId: "next", requestId: "next-request" } };
  }
  const ended = (phase: "succeeded" | "failed" | "cancelled", cleanup: "confirmed" | "not_required"): Change => ({ reports }) =>
    ({ reports: [reports[0]!, reports[1]!, { ...reports[2]!, phase, execution: { ...reports[2]!.execution!, cleanup } }] });
  const unstarted = (phase: "failed" | "cancelled"): Change => ({ reports }) => ({ acknowledgedSequence: 2, reports: [reports[0]!, { ...reports[0]!, sequence: 2, phase }] });
  const provenance = { provenance: {} } as unknown as WorkerReceipt["recovery"], audited = { provenance: {}, audit: {} } as unknown as WorkerReceipt["recovery"];

  it("removes the oldest finished receipt for each new assignment, forgets it in memory, and refuses once none is left", async () => {
    const removable: Record<number, Change> = {
      40: ended("succeeded", "confirmed"), 41: ended("failed", "not_required"), 42: ended("cancelled", "confirmed"), 43: unstarted("failed"), 44: unstarted("cancelled"),
      // What every executed attempt has: the record of its start. Its cleanup is confirmed, so nothing reads it again.
      45: receipt => ({ ...ended("succeeded", "confirmed")(receipt), recovery: provenance }),
    };
    const f = full({
      ...removable,
      1: receipt => ({ ...ended("succeeded", "confirmed")(receipt), acknowledgedSequence: 2 }),
      2: receipt => ({ ...ended("succeeded", "confirmed")(receipt), recovery: audited }),
      3: ({ reports }) => ({ reports: [reports[0]!, reports[1]!, { ...reports[2]!, phase: "failed", execution: { ...reports[2]!.execution!, cleanup: "unknown" } }] }),
      4: ({ reports }) => ({ reports: [reports[0]!, reports[1]!, { ...reports[2]!, phase: "failed", execution: undefined }] }),
      5: receipt => ({ ...unstarted("failed")(receipt), recovery: provenance }),
      6: ({ reports }) => ({ reports: reports.slice(0, 2), acknowledgedSequence: 2 }),
      7: () => ({ reports: [], acknowledgedSequence: 0 }),
    });
    const offered: RemoteAssignment[] = [], observe = vi.fn();
    const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, execution = { resolve: vi.fn(async () => ({} as EnqueueTestInput)) };
    // Reports are not taken, so nothing becomes removable by itself.
    const worker = new RemoteVerificationWorker("worker", f.store.remoteConnection, jobs, waitingRun, execution, {
      poll: async () => ({ version: 2, assignments: offered, cancellations: [] }), report: async () => { throw new Error("offline"); },
    }, undefined, undefined, undefined, observe);
    const memory = Reflect.get(worker, "receipts") as Map<string, unknown>;
    const attempts = () => new Set(f.store.remoteConnection.receipts().map(receipt => receipt.assignment.attemptId));
    try {
      for (const index of Object.keys(removable)) {
        offered.splice(0, 1, { ...f.next, attemptId: `next-${index}` });
        const before = attempts();
        await expect(worker.tick()).rejects.toThrow("offline");
        const now = attempts();
        expect([...before].filter(id => !now.has(id)), index).toEqual([`history-${index}`]);
        expect([...now].filter(id => !before.has(id))).toEqual([`next-${index}`]);
        expect(new Set(memory.keys())).toEqual(now);
      }
      expect(jobs.enqueue).toHaveBeenCalledTimes(6);
      expect(observe).not.toHaveBeenCalled();
      offered.splice(0, 1, f.next);
      const before = attempts();
      await expect(worker.tick()).rejects.toThrow("worker_receipt_capacity_exhausted");
      expect(attempts()).toEqual(before);
      expect(observe.mock.calls).toEqual([[{ state: "assignment_not_accepted", attemptId: "next", reason: "worker_receipt_capacity_exhausted" }]]);
    } finally { await worker.close(); f.store.close(); }
  }, 30_000);

  it("removes nothing for an assignment it already has, nor when the new receipt is not stored", () => {
    const f = full({ 0: ended("succeeded", "confirmed") }), removed = vi.fn(), connection = f.store.remoteConnection;
    try {
      expect(connection.accept({ ...f.receipt, assignment: { ...f.receipt.assignment, attemptId: "history-0", requestId: "history-request-0" } }, removed).localRunId).toBe("run-0");
      const cyclic = { ...f.receipt, assignment: f.next } as WorkerReceipt & { self?: unknown }; cyclic.self = cyclic;
      expect(() => connection.accept(cyclic, removed)).toThrow();
      expect(removed).not.toHaveBeenCalled();
      expect(connection.receipt("history-0")).not.toBeNull();
      expect(connection.receipts()).toHaveLength(1000);
    } finally { f.store.close(); }
  }, 30_000);
});

it("names an assignment it could not store by a fixed code, once and never by the text of the error, and takes it when it can", async () => {
  const f = fixture(), store = new SqliteStateStore(f.workerPath), observe = vi.fn();
  const worker = new RemoteVerificationWorker("worker", store.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, waitingRun,
    { resolve: async () => ({} as EnqueueTestInput) }, f.transport, undefined, undefined, undefined, observe);
  const accept = vi.spyOn(store.remoteConnection, "accept").mockImplementation(() => { throw new Error(`disk full at ${f.workerPath}`); });
  try {
    for (let index = 0; index < 3; index++) await expect(worker.tick()).rejects.toThrow("disk full");
    expect(observe.mock.calls).toEqual([[{ state: "assignment_not_accepted", attemptId: "attempt", reason: "receipt_not_stored" }]]);
    accept.mockRestore();
    await worker.tick();
    expect(f.broker.phase).toBe("preparing");
    expect(observe).toHaveBeenCalledOnce();
  } finally { vi.restoreAllMocks(); await worker.close(); store.close(); }
});

it.each([
  ["local_mapping_forbidden", "local_mapping_forbidden"],
  ["ENOENT: no such file or directory, open '/home/someone/private'", "admission_failed"],
  ["some_other_code", "admission_failed"], ["worker_project_unknown", "worker_project_unknown"], ["dependency_policy_invalid", "dependency_policy_invalid"],
])("reports a failure before the queue by a known code only: %s", async (message, errorCode) => {
  const f = fixture(), store = new SqliteStateStore(f.workerPath), enqueue = vi.fn(), observe = vi.fn();
  const worker = new RemoteVerificationWorker("worker", store.remoteConnection, { enqueue, cancel: vi.fn(), blockAdmission: vi.fn() }, () => null,
    { resolve: async () => { throw new Error(message); } }, f.transport, undefined, undefined, undefined, observe);
  try {
    await worker.tick();
    expect(f.broker.reports).toMatchObject([{ phase: "preparing" }, { phase: "failed", failureKind: "setup", errorCode }]);
    expect(observe.mock.calls).toEqual([[{ state: "setup_failed", attemptId: "attempt", reason: errorCode }]]);
    expect(store.remoteConnection.receipt("attempt")).toMatchObject({ mayHaveStarted: false, acknowledgedSequence: 2 });
    expect(enqueue).not.toHaveBeenCalled();
  } finally { await worker.close(); store.close(); }
});

it.each([
  ["interrupted", "workspace_cleanup_failed", "failed", "uncertain", true],
  ["interrupted", "Error: open '/home/someone/private'", "failed", "uncertain", false],
  ["cancelled", "preparation_cancelled", "confirmed", "cancelled", true],
  ["failed", "preparation_timeout", "confirmed", "failed", false],
] as const)("a run that ended as %s with %s and cleanup %s is reported as %s, with a failure only for a failed one", async (runPhase, error, cleaned, phase, named) => {
  const f = fixture(), store = new SqliteStateStore(f.workerPath), reasonCodes = Array.from({ length: 14 }, (_, index) => `reason_${index}`);
  const run = localRun("local-project", "/fixture", { phase: runPhase, startedAt: null, error, source: { ...legacySourceEvidence(), reasonCodes },
    telemetry: { ...emptyTelemetry("observed"), cleanup: cleaned, finalizedAt: "2026-10-23T00:00:03.000Z" } });
  store.remoteConnection.accept({ ...f.receipt, mayHaveStarted: true, cancellationRequested: runPhase === "cancelled", reports: [report(f.receipt.assignment, 1, "preparing")] });
  const worker = new RemoteVerificationWorker("worker", store.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, () => run, { resolve: vi.fn() },
    { poll: async () => ({ version: 2, assignments: [], cancellations: [] }), report: async () => undefined });
  try {
    await worker.tick();
    const end = store.remoteConnection.receipt("attempt")!.reports.at(-1)!;
    expect(end.phase).toBe(phase);
    expect([end.failureKind, end.errorCode]).toEqual(phase === "failed" ? ["setup", error] : [undefined, undefined]);
    // The reason comes first, so the limit of twelve codes cannot cut it.
    expect(end.source!.reasonCodes).toEqual((named ? [error, ...reasonCodes] : reasonCodes).slice(0, 12));
  } finally { await worker.close(); store.close(); }
});

it.each([
  ["before its process started", false, "confirmed", { phase: "failed", failureKind: "setup", errorCode: "run_not_started" }],
  ["while its process ran", true, "confirmed", { phase: "failed", failureKind: "execution", errorCode: "run_stopped_on_worker", executedCommitSha: "a".repeat(40) }],
  ["while its process ran, without confirmed cleanup", true, "not_required", { phase: "uncertain" }],
  ["before its process started, with processes left", false, "failed", { phase: "uncertain" }],
] as const)("tells the broker how a run ended that was stopped on the worker %s", async (_when, executed, cleaned, end) => {
  const f = fixture(), store = new SqliteStateStore(f.workerPath), assignment = f.receipt.assignment;
  const reports = [report(assignment, 1, "preparing"), ...(executed ? [report(assignment, 2, "running")] : [])];
  store.remoteConnection.accept({ ...f.receipt, mayHaveStarted: true, reports });
  const run = localRun("local-project", "/fixture", { ...(executed ? {} : { startedAt: null }), error: executed ? null : "preparation_cancelled",
    telemetry: { ...emptyTelemetry("observed"), termination: "cancel", cleanup: cleaned, ...(executed ? { spawnedAt: "2026-10-23T00:00:01.000Z" } : {}), finalizedAt: "2026-10-23T00:00:03.000Z" } });
  const worker = new RemoteVerificationWorker("worker", store.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, () => run, { resolve: vi.fn() }, f.transport);
  try {
    const last = store.remoteConnection.receipt("attempt")!.reports.at(-1)!;
    expect(last).toMatchObject({ ...end, execution: { termination: "cancel", cleanup: cleaned } });
    if (end.phase === "uncertain") expect([last.failureKind, last.errorCode]).toEqual([undefined, undefined]);
  } finally { await worker.close(); store.close(); }
});

it("merges an ACK with execution evidence appended while the upload was in flight", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  let running!: (evidence: Partial<RemoteWorkerReport>) => void;
  const enqueue = vi.fn();
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, { enqueue, cancel: vi.fn(), blockAdmission: vi.fn() }, waitingRun, {
    resolve: async (_assignment, _receipt, started) => { running = started; return {} as EnqueueTestInput; },
  }, {
    poll: f.transport.poll,
    report: async input => {
      if (input.sequence === 1) running({ executedCommitSha: f.receipt.assignment.commitSha, presetFingerprint: "b".repeat(64), environmentFingerprint: "c".repeat(64) });
      f.broker.report(input);
    },
  });
  try {
    await worker.tick();
    expect(workerStore.remoteConnection.receipt(f.receipt.assignment.attemptId)).toMatchObject({
      acknowledgedSequence: 1, reports: [{ phase: "preparing" }, { phase: "running" }],
    });
    await worker.tick();
    expect(workerStore.remoteConnection.receipt(f.receipt.assignment.attemptId)?.acknowledgedSequence).toBe(2);
    expect(f.broker.phase).toBe("running");
    expect(enqueue).toHaveBeenCalledOnce();
  } finally { await worker.close(); workerStore.close(); }
});

function terminalBacklog(receipt: WorkerReceipt, count: number, acknowledgedSequence = 0): WorkerReceipt[] {
  return Array.from({ length: count }, (_, index) => {
    const assignment = { ...receipt.assignment, attemptId: `backlog-${index}`, requestId: `backlog-request-${index}` };
    return { ...receipt, assignment, acknowledgedSequence,
      reports: [report(assignment, 1, "preparing"), report(assignment, 2, "running"), report(assignment, 3, "succeeded")],
    };
  });
}

it("polls live cancellation after three stalled uploads without draining historical receipts or executing twice", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const backlog = terminalBacklog(f.receipt, 8, 2);
  for (const receipt of backlog) workerStore.remoteConnection.accept(receipt);
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() };
  const execution = { resolve: vi.fn(async () => ({} as EnqueueTestInput)) };
  let cancelled = false;
  const poll = vi.fn(async () => ({ version: 2 as const, assignments: [f.receipt.assignment],
    cancellations: cancelled ? [f.receipt.assignment.attemptId] : [],
  }));
  const upload = vi.fn<(input: RemoteWorkerReport) => Promise<void>>(() => new Promise<void>((_resolve, reject) => {
    setTimeout(() => reject(new Error("transport timeout")), 15_000);
  }));
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, waitingRun, execution, { poll, report: upload });
  vi.useFakeTimers();
  try {
    const first = worker.tick();
    const firstResult = expect(first).rejects.toThrow("transport timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(upload).toHaveBeenCalledTimes(1);
    cancelled = true;
    expect(worker.tick()).toBe(first);
    for (let index = 0; index < 3; index++) await vi.advanceTimersByTimeAsync(15_000);
    await firstResult;
    expect(upload).toHaveBeenCalledTimes(3);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(jobs.cancel).not.toHaveBeenCalled();

    const nextResult = expect(worker.tick()).rejects.toThrow("transport timeout");
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(2);
    const live = workerStore.remoteConnection.receipt(f.receipt.assignment.attemptId)!;
    expect(live.cancellationRequested).toBe(true);
    expect(jobs.cancel).toHaveBeenCalledExactlyOnceWith(live.localRunId, "remote-worker:worker");
    expect(upload).toHaveBeenCalledTimes(4);
    // Four historical outboxes have not even been attempted when cancel runs.
    expect(upload.mock.calls.map(([input]) => input.attemptId)).toEqual(backlog.slice(0, 4).map(receipt => receipt.assignment.attemptId));
    for (let index = 0; index < 3; index++) await vi.advanceTimersByTimeAsync(15_000);
    await nextResult;
    expect(upload).toHaveBeenCalledTimes(6);
    expect(workerStore.remoteConnection.receipts().filter(receipt => receipt.acknowledgedSequence < receipt.reportCount)).toHaveLength(9);
    expect(jobs.enqueue).toHaveBeenCalledOnce(); expect(execution.resolve).toHaveBeenCalledOnce();
  } finally {
    await vi.runAllTimersAsync();
    await worker.close(); vi.useRealTimers(); workerStore.close();
  }
});

it("bounds successful uploads too and rotates past an outbox larger than one tick's budget", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const backlog = terminalBacklog(f.receipt, 8);
  backlog[0].reports = Array.from({ length: 7 }, (_, index) => report(backlog[0].assignment, index + 1,
    index === 0 ? "preparing" : index === 6 ? "succeeded" : "running"));
  for (const receipt of backlog) workerStore.remoteConnection.accept(receipt);
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, execution = { resolve: vi.fn() };
  const poll = vi.fn(async () => ({ version: 2 as const, assignments: [backlog[0].assignment], cancellations: [] }));
  const upload = vi.fn<(input: RemoteWorkerReport) => Promise<void>>(async () => undefined);
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => null, execution, { poll, report: upload });
  try {
    await worker.tick();
    expect(upload.mock.calls.map(([input]) => input)).toEqual(backlog[0].reports.slice(0, 3));
    expect(workerStore.remoteConnection.receipt("backlog-0")?.acknowledgedSequence).toBe(3);
    await worker.tick();
    expect(upload.mock.calls.slice(3).map(([input]) => input)).toEqual(backlog[1].reports);
    expect(workerStore.remoteConnection.receipt("backlog-0")?.acknowledgedSequence).toBe(3);
    for (let index = 0; index < 10; index++) {
      const before = upload.mock.calls.length;
      await worker.tick();
      expect(upload.mock.calls.length - before).toBeLessThanOrEqual(3);
    }
    expect(poll).toHaveBeenCalledTimes(12);
    for (const receipt of backlog) {
      expect(upload.mock.calls.map(([input]) => input).filter(input => input.attemptId === receipt.assignment.attemptId)).toEqual(receipt.reports);
      expect(workerStore.remoteConnection.receipt(receipt.assignment.attemptId)).toMatchObject({ reports: receipt.reports, acknowledgedSequence: receipt.reports.length });
    }
    expect(jobs.enqueue).not.toHaveBeenCalled(); expect(execution.resolve).not.toHaveBeenCalled();
  } finally { await worker.close(); workerStore.close(); }
});

it("keeps rotating past repeated rejection and ACK loss while new execution reports append", async () => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const backlog = terminalBacklog(f.receipt, 5);
  for (const receipt of backlog) workerStore.remoteConnection.accept(receipt);
  let running!: (evidence: Partial<RemoteWorkerReport>) => void;
  let appended = false;
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() };
  const execution = { resolve: vi.fn(async (_assignment: RemoteAssignment, _receipt: WorkerReceipt, started: typeof running) => {
    running = started;
    return {} as EnqueueTestInput;
  }) };
  const upload = vi.fn(async (input: RemoteWorkerReport) => {
    if (!appended) {
      appended = true;
      running({ executedCommitSha: f.receipt.assignment.commitSha, presetFingerprint: "b".repeat(64), environmentFingerprint: "c".repeat(64) });
    }
    if (input.attemptId === "backlog-0") throw new Error("rejected");
    if (input.attemptId === "backlog-1") throw new Error("ACK lost");
  });
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, waitingRun, execution, {
    poll: async () => ({ version: 2, assignments: [f.receipt.assignment], cancellations: [] }), report: upload,
  });
  try {
    await expect(worker.tick()).rejects.toThrow("rejected");
    expect(upload.mock.calls.map(([input]) => [input.attemptId, input.sequence])).toEqual([["backlog-0", 1], ["backlog-1", 1], ["backlog-2", 1]]);
    expect(workerStore.remoteConnection.receipt(f.receipt.assignment.attemptId)).toMatchObject({ acknowledgedSequence: 0, reports: [{ phase: "preparing" }, { phase: "running" }] });
    await worker.tick(); await worker.tick();
    expect(upload.mock.calls.slice(3).map(([input]) => [input.attemptId, input.sequence])).toEqual([
      ["backlog-3", 1], ["backlog-3", 2], ["backlog-3", 3], ["backlog-4", 1], ["backlog-4", 2], ["backlog-4", 3],
    ]);
    await expect(worker.tick()).rejects.toThrow("rejected");
    expect(upload.mock.calls.slice(9).map(([input]) => [input.attemptId, input.sequence])).toEqual([
      [f.receipt.assignment.attemptId, 1], [f.receipt.assignment.attemptId, 2], ["backlog-0", 1],
    ]);
    await expect(worker.tick()).rejects.toThrow("ACK lost");
    expect(upload.mock.calls.slice(12).map(([input]) => [input.attemptId, input.sequence])).toEqual([["backlog-1", 1], ["backlog-2", 2], ["backlog-2", 3]]);
    for (const receipt of backlog.slice(0, 2)) {
      const retries = upload.mock.calls.map(([input]) => input).filter(input => input.attemptId === receipt.assignment.attemptId);
      expect(retries).toEqual([receipt.reports[0], receipt.reports[0]]);
      expect(workerStore.remoteConnection.receipt(receipt.assignment.attemptId)).toEqual(receipt);
    }
    for (const receipt of backlog.slice(2)) expect(workerStore.remoteConnection.receipt(receipt.assignment.attemptId)?.acknowledgedSequence).toBe(3);
    expect(workerStore.remoteConnection.receipt(f.receipt.assignment.attemptId)?.acknowledgedSequence).toBe(2);
    expect(jobs.enqueue).toHaveBeenCalledOnce(); expect(execution.resolve).toHaveBeenCalledOnce();
  } finally { await worker.close(); workerStore.close(); }
});

it.each([false, true])("shares the in-flight tick and drains only its current upload on shutdown (rejected: %s)", async rejected => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  for (const receipt of terminalBacklog(f.receipt, 5)) workerStore.remoteConnection.accept(receipt);
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { release = resolve; });
  const upload = vi.fn<(input: RemoteWorkerReport) => Promise<void>>(async () => { entered(); await gate; if (rejected) throw new Error("rejected"); });
  const poll = vi.fn(async () => ({ version: 2 as const, assignments: [], cancellations: [] }));
  const jobs = { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission: vi.fn() }, execution = { resolve: vi.fn() };
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, jobs, () => null, execution, { poll, report: upload });
  try {
    const pending = worker.tick();
    const result = rejected ? expect(pending).rejects.toThrow("rejected") : expect(pending).resolves.toBeUndefined();
    await blocked;
    expect(worker.tick()).toBe(pending);
    let closed = false;
    const closing = worker.close().then(() => { closed = true; });
    await worker.tick();
    expect(closed).toBe(false);
    release(); await result; await closing;
    expect(closed).toBe(true);
    expect(upload).toHaveBeenCalledTimes(1);
    expect(poll).toHaveBeenCalledTimes(1);
    expect(workerStore.remoteConnection.receipt("backlog-0")?.acknowledgedSequence).toBe(rejected ? 0 : 1);
    await worker.tick();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(jobs.enqueue).not.toHaveBeenCalled(); expect(execution.resolve).not.toHaveBeenCalled();
  } finally { release(); await worker.close(); workerStore.close(); }
});

it.each(["uncertain", "succeeded", "failed", "cancelled"] as const)("never treats explicit unknown cleanup in a %s receipt as confirmed", async phase => {
  const f = fixture(), workerStore = new SqliteStateStore(f.workerPath);
  const terminal = report(f.receipt.assignment, 3, "succeeded");
  workerStore.remoteConnection.accept({ ...f.receipt, reports: [report(f.receipt.assignment, 1, "preparing"), report(f.receipt.assignment, 2, "running"),
    { ...terminal, phase, execution: { ...terminal.execution!, cleanup: "unknown" } }],
  });
  const blockAdmission = vi.fn();
  const worker = new RemoteVerificationWorker("worker", workerStore.remoteConnection, { enqueue: vi.fn(), cancel: vi.fn(), blockAdmission }, () => null, { resolve: vi.fn() }, {
    poll: async () => ({ version: 2, assignments: [], cancellations: [] }), report: async () => undefined,
  });
  try { expect(blockAdmission).toHaveBeenCalledWith("remote_execution_cleanup_unconfirmed"); }
  finally { await worker.close(); workerStore.close(); }
});
