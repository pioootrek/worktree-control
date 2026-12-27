import { createHash, randomUUID } from "node:crypto";
import type { TestRun } from "@/shared/contracts";
import { REMOTE_REPORT_MAX_ENVELOPE_BYTES, REMOTE_VERIFICATION_PROTOCOL, remoteAssignmentSchema, remoteReportSchema, type RemoteAssignment, type RemotePollResult, type RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import type { RemoteFailureCode } from "@/shared/contracts/remote-setup-failures";
import type { EnqueueTestInput, VerificationJobs } from "@/server/modules/verification";
import { admitWithRetry, directAdmission, type DatabaseAdmission } from "@/server/database-admission";
import { summarizeReceipt, type RemoteConnectionStore, type WorkerReceipt, type WorkerReceiptSummary } from "./connection-contracts";

export interface RemoteWorkerTransport {
  poll(): Promise<RemotePollResult>;
  report(report: RemoteWorkerReport): Promise<void>;
}
export interface RemoteWorkerExecution {
  /**
   * Resolves local-only mapping and returns queue-owned, deferred preparation.
   * The preparation must make `mayHaveStarted` durable before it starts any
   * process (`WorkerRecoveryService.recordStart`), and start none if that fails.
   */
  resolve(assignment: RemoteAssignment, receipt: WorkerReceipt, running: (evidence: Partial<RemoteWorkerReport>) => void): Promise<EnqueueTestInput>;
}
/** The public part of a refusal: codes, never the text of an answer. */
interface PublicRefusal { status: number; category: string | null; reason: string | null }
/**
 * What an operator has to see of the exchange with the broker. `refused`,
 * `unreachable` (no valid answer), `credential_unusable` and `restored` are
 * told once per change of state; `report_refused` once per attempt, and
 * `assignment_not_accepted` once per attempt and reason: the broker offers such
 * an assignment again on every poll. `setup_failed` names the reason of a test
 * that did not run, with the code that its report carries.
 */
export type RemoteWorkerExchangeEvent =
  | { state: "refused" } & PublicRefusal
  | { state: "unreachable"; reason?: "certificate_not_trusted" } | { state: "credential_unusable" } | { state: "restored" }
  | { state: "report_refused"; attemptId: string } & PublicRefusal
  | { state: "assignment_not_accepted"; attemptId: string; reason: string }
  | { state: "setup_failed"; attemptId: string; reason: string };
/** Why this worker stored no receipt. The text of any other error stays here. */
const ACCEPTANCE_REFUSALS: ReadonlySet<string> = new Set(["worker_receipt_capacity_exhausted", "assignment_conflict", "assignment_forbidden"]);
const MAX_ACCEPTANCES_TOLD = 1000;
/** What a report may name of a failure before the queue took the run; any other is `admission_failed`. */
const ADMISSION_FAILURES: ReadonlySet<string> = new Set<RemoteFailureCode>(["local_mapping_forbidden", "worker_project_unknown", "dependency_policy_invalid"]);
/** What the loop reads of a transport's error when the broker answered and refused. Anything else is a lost answer. */
interface BrokerRefusal extends PublicRefusal { retry: string | null; retryAfterSeconds: number | null }
function refusalOf(error: unknown): BrokerRefusal | null {
  if (!(error instanceof Error) || !("status" in error) || typeof error.status !== "number") return null;
  const { category, reason, retry, retryAfterSeconds } = error as Error & Partial<BrokerRefusal>;
  return { status: error.status, category: category ?? null, reason: reason ?? null, retry: retry ?? null, retryAfterSeconds: retryAfterSeconds ?? null };
}
/** Node's codes for a certificate chain that ends in nothing this process trusts. */
const UNTRUSTED_CERTIFICATE: ReadonlySet<string> = new Set([
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
]);
/** Any other error is named by a fixed code alone: its text can hold an address. */
function exchangeFailure(error: unknown): RemoteWorkerExchangeEvent {
  const refusal = refusalOf(error);
  if (refusal) return { state: "refused", status: refusal.status, category: refusal.category, reason: refusal.reason };
  if (error instanceof Error && "credentialUnusable" in error) return { state: "credential_unusable" };
  const cause = error instanceof Error ? error.cause as { code?: unknown } | null | undefined : null;
  return { state: "unreachable", ...(typeof cause?.code === "string" && UNTRUSTED_CERTIFICATE.has(cause.code) ? { reason: "certificate_not_trusted" as const } : {}) };
}
/**
 * Repeating this report soon cannot succeed: not a missing or rotated
 * credential (401), a rate limit (429) or a conflict that passes by itself.
 */
function definitive({ status, retry }: BrokerRefusal): boolean {
  return status >= 400 && status < 500 && status !== 401 && status !== 429 && !(status === 409 && retry !== null && retry !== "none");
}
const REFUSAL_BACKOFF_MS = 5_000;
const MAX_BACKOFF_MS = 5 * 60_000;

const settled = new Set(["succeeded", "failed", "cancelled", "uncertain"]);
// Each call retains the transport's timeout. Bound successes and failures alike
// so the next single-flight tick can poll cancellation independently of backlog.
const MAX_REPORT_UPLOADS_PER_TICK = 3;

/** Outbound delivery/retry loop; admission and execution belong exclusively to VerificationJobs. */
export class RemoteVerificationWorker {
  private readonly receipts = new Map<string, WorkerReceiptSummary>();
  private readonly active = new Set<string>();
  private timer: NodeJS.Timeout | null = null;
  private pending: Promise<void> | null = null;
  private uploadCursor: string | null = null;
  /** Attempts whose report the broker refused, in memory: a restart asks again at once. */
  private readonly refused = new Map<string, { count: number; until: number }>();
  /** The broker asked for a pause of the whole exchange (`Retry-After` of a refused poll). */
  private pausedUntil = 0;
  /** The failure of the last poll as it was told, or null while the broker answers. */
  private failing: string | null = null;
  private readonly refusalsTold = new Set<string>();
  /** The reason last told for each assignment without a receipt. */
  private readonly acceptancesTold = new Map<string, string>();
  private stopped = false;
  constructor(
    private readonly workerId: string,
    private readonly connection: RemoteConnectionStore,
    private readonly jobs: Pick<VerificationJobs, "enqueue" | "cancel"> & { blockAdmission(reason: string): void },
    private readonly run: (id: string) => TestRun | null,
    private readonly execution: RemoteWorkerExecution,
    private readonly transport: RemoteWorkerTransport,
    reconciled: (receipt: WorkerReceiptSummary) => boolean = () => false,
    /** Database phases are admitted one by one; polling, uploads and preparation hold no admission. */
    private readonly admission: DatabaseAdmission = directAdmission,
    private readonly now: () => number = () => performance.now(),
    private readonly observe: (event: RemoteWorkerExchangeEvent) => void = () => undefined,
    /** This machine can run no test now: it asks for none, so requests wait at the broker, and sends the reports it has saved. */
    private readonly deliversOnly = false,
  ) {
    const savedReceipts = connection.receipts();
    if (hasUnconfirmedRemoteExecution(savedReceipts, run, reconciled)) jobs.blockAdmission("remote_execution_cleanup_unconfirmed");
    for (const receipt of savedReceipts) {
      if (receipt.assignment.workerId !== workerId) continue;
      this.receipts.set(receipt.assignment.attemptId, receipt);
      // Receipt presence never authorizes enqueue after restart. Recover only saved evidence.
      if (!receipt.lastPhase || !settled.has(receipt.lastPhase)) {
        const body = this.connection.receipt(receipt.assignment.attemptId);
        if (body) this.collect(body, true);
      }
    }
  }
  start(intervalMs = 1000): void {
    if (this.timer || this.stopped) return;
    this.timer = setInterval(() => { void this.tick().catch(() => undefined); }, intervalMs);
    this.timer.unref();
  }
  async close(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.pending?.catch(() => undefined);
  }
  tick(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    this.pending ??= this.synchronize().finally(() => { this.pending = null; });
    return this.pending;
  }
  /** Admitted database phase; contention waits, an operation that ran is never repeated. */
  private admitted<T>(operation: () => T): Promise<T> {
    return admitWithRetry(this.admission, operation, { reserved: true });
  }

  private async synchronize(): Promise<void> {
    // Collect and persist before networking, including while disconnected.
    await this.admitted(() => {
      for (const receipt of this.receipts.values()) {
        if (receipt.lastPhase && settled.has(receipt.lastPhase)) continue;
        const body = this.connection.receipt(receipt.assignment.attemptId);
        if (body) this.collect(body);
      }
    });
    if (this.now() < this.pausedUntil) return;
    const poll: Pick<RemotePollResult, "cancellations" | "assignments"> = this.deliversOnly ? { cancellations: [], assignments: [] } : await this.transport.poll().catch((error: unknown) => {
      this.follow(exchangeFailure(error));
      const seconds = refusalOf(error)?.retryAfterSeconds;
      if (seconds) this.pausedUntil = this.now() + Math.min(seconds * 1000, MAX_BACKOFF_MS);
      throw error;
    });
    if (!this.deliversOnly) this.follow(null);
    for (const attemptId of poll.cancellations) {
      const receipt = await this.admitted(() => {
        const current = this.receipts.has(attemptId) ? this.connection.receipt(attemptId) : null;
        if (!current) return null;
        // The broker repeats a cancellation on every poll until the attempt ends.
        if (!current.cancellationRequested) this.save(Object.assign(current, { cancellationRequested: true }));
        return current;
      });
      if (receipt && this.active.has(attemptId)) await this.jobs.cancel(receipt.localRunId, this.actor());
    }
    let failure: unknown;
    for (const assignment of poll.assignments) {
      try {
        await this.accept(assignment, poll.cancellations.includes(assignment.attemptId));
      } catch (error) {
        // Failed admission must not strand evidence for already accepted work.
        failure ??= error;
        this.notAccepted(assignment.attemptId, error);
      }
    }
    const summaries = [...this.receipts.values()];
    const start = summaries.findIndex(summary => summary.assignment.attemptId === this.uploadCursor) + 1;
    let uploads = 0;
    for (let offset = 0; offset < summaries.length && uploads < MAX_REPORT_UPLOADS_PER_TICK && !this.stopped; offset++) {
      const summary = summaries[(start + offset) % summaries.length];
      if (summary.acknowledgedSequence >= summary.reportCount) continue;
      if (this.now() < (this.refused.get(summary.assignment.attemptId)?.until ?? 0)) continue;
      const receipt = await this.admitted(() => {
        const current = this.connection.receipt(summary.assignment.attemptId);
        if (current) this.collect(current);
        return current;
      });
      if (!receipt) continue;
      for (const report of receipt.reports) {
        if (report.sequence <= receipt.acknowledgedSequence) continue;
        if (uploads >= MAX_REPORT_UPLOADS_PER_TICK || this.stopped) break;
        // Advance before awaiting, including rejection/ACK loss. The next tick
        // starts at another receipt even if this one has more reports or appends.
        this.uploadCursor = summary.assignment.attemptId;
        uploads++;
        try {
          await this.transport.report(report);
          if (this.deliversOnly) this.follow(null);
        } catch (error) {
          if (this.deliversOnly) this.follow(exchangeFailure(error));
          // Keep rejected evidence immutable and ordered, but retry other attempts too.
          this.postpone(report.attemptId, error);
          failure ??= error;
          break;
        }
        this.refused.delete(report.attemptId);
        // Execution callbacks can append while a report is in flight. Merge the ACK
        // into the current outbox instead of overwriting it with this snapshot.
        await this.admitted(() => {
          const current = this.current(receipt.assignment.attemptId);
          current.acknowledgedSequence = Math.max(current.acknowledgedSequence, report.sequence);
          this.save(current);
        });
      }
    }
    if (failure) throw failure;
  }

  /** Tells a changed state of the exchange. The same failure on every poll is told once. */
  private follow(failure: RemoteWorkerExchangeEvent | null): void {
    const next = failure && JSON.stringify(failure);
    if (next === this.failing) return;
    this.failing = next;
    this.tell(failure ?? { state: "restored" });
  }
  private tell(event: RemoteWorkerExchangeEvent): void {
    try { this.observe(event); } catch { /* Diagnostics never change the exchange. */ }
  }

  private notAccepted(attemptId: string, error: unknown): void {
    const code = error instanceof Error && ACCEPTANCE_REFUSALS.has(error.message) ? error.message : null;
    // With a receipt the assignment was accepted, and a later step failed.
    if (code === null && this.receipts.has(attemptId)) return;
    const reason = code ?? "receipt_not_stored";
    if (this.acceptancesTold.get(attemptId) === reason) return;
    if (this.acceptancesTold.size >= MAX_ACCEPTANCES_TOLD) this.acceptancesTold.clear();
    this.acceptancesTold.set(attemptId, reason);
    this.tell({ state: "assignment_not_accepted", attemptId, reason });
  }
  /** The store removed this receipt; nothing here may still speak of it. */
  private forget(attemptId: string): void {
    this.receipts.delete(attemptId);
    this.active.delete(attemptId);
    this.refused.delete(attemptId);
    this.refusalsTold.delete(attemptId);
    if (this.uploadCursor === attemptId) this.uploadCursor = null;
  }

  /** Delays the next upload of one attempt after a refusal. Its evidence stays in the outbox until the broker takes it. */
  private postpone(attemptId: string, error: unknown): void {
    const refusal = refusalOf(error);
    if (!refusal) return;
    const previous = this.refused.get(attemptId)?.count ?? 0, final = definitive(refusal), count = final ? previous + 1 : previous;
    if (final && !this.refusalsTold.has(attemptId)) {
      this.refusalsTold.add(attemptId);
      this.tell({ state: "report_refused", attemptId, status: refusal.status, category: refusal.category, reason: refusal.reason });
    }
    const backoff = final ? REFUSAL_BACKOFF_MS * 2 ** Math.min(previous, 10) : 0;
    const delay = Math.min(Math.max(backoff, (refusal.retryAfterSeconds ?? 0) * 1000), MAX_BACKOFF_MS);
    if (delay) this.refused.set(attemptId, { count, until: this.now() + delay });
  }

  private async accept(input: RemoteAssignment, cancelled: boolean): Promise<void> {
    const assignment = remoteAssignmentSchema.parse(input);
    if (assignment.workerId !== this.workerId) throw new Error("assignment_forbidden");
    // Receipt and its first evidence commit before any local preparation.
    const receipt = await this.admitted(() => {
      const existing = this.receipts.get(assignment.attemptId);
      if (existing) {
        if (fingerprint(remoteAssignmentSchema.parse(existing.assignment)) !== fingerprint(assignment)) throw new Error("assignment_conflict");
        return null;
      }
      const accepted = this.connection.accept({ assignment, localRunId: randomUUID(), mayHaveStarted: false, cancellationRequested: cancelled, reports: [], acknowledgedSequence: 0 },
        attemptId => this.forget(attemptId));
      if (fingerprint(remoteAssignmentSchema.parse(accepted.assignment)) !== fingerprint(assignment)) throw new Error("assignment_conflict");
      this.receipts.set(assignment.attemptId, summarizeReceipt(accepted));
      this.acceptancesTold.delete(assignment.attemptId);
      this.append(accepted, { phase: "preparing" });
      if (cancelled) { this.append(accepted, { phase: "cancelled" }); return null; }
      return accepted;
    });
    if (!receipt) return;
    try {
      // Mapping resolution is a bounded admitted phase; preparation itself is deferred to the queue.
      const input = await this.admission.run(() => this.execution.resolve(assignment, receipt, evidence => {
        // Called by the queue inside its own admitted `started` phase.
        this.append(this.current(assignment.attemptId), { ...evidence, phase: "running" });
      }));
      await this.admitted(() => {
        if (this.stopped) { this.endUnstarted(this.current(assignment.attemptId)); return; }
        this.jobs.enqueue({ ...input, runId: receipt.localRunId, actor: this.actor(), idempotencyKey: assignment.attemptId });
        this.active.add(assignment.attemptId);
      });
    } catch (error) {
      const errorCode = error instanceof Error && ADMISSION_FAILURES.has(error.message) ? error.message : "admission_failed";
      await this.admitted(() => {
        // The queue can fail after it stored the run. Then the run is the evidence, not this failure.
        if (this.run(receipt.localRunId)) { this.active.add(assignment.attemptId); return; }
        this.append(this.current(assignment.attemptId), { phase: "failed", failureKind: "setup", errorCode });
      });
    }
  }
  private current(attemptId: string): WorkerReceipt {
    const receipt = this.connection.receipt(attemptId);
    if (!receipt) throw new Error("worker_receipt_missing");
    return receipt;
  }
  /** No process was started for the attempt and none will be. The broker takes an end only after a first report. */
  private endUnstarted(receipt: WorkerReceipt): void {
    if (!receipt.reports.length) this.append(receipt, { phase: "preparing" });
    this.append(receipt, receipt.cancellationRequested ? { phase: "cancelled" }
      : { phase: "failed", failureKind: "setup", errorCode: "run_not_started" });
  }
  private collect(receipt: WorkerReceipt, recovering = false): void {
    const previous = receipt.reports.at(-1);
    if (previous && settled.has(previous.phase)) return;
    const run = this.run(receipt.localRunId);
    if (neverStarted(summarizeReceipt(receipt))) {
      // A restarted queue starts none of its earlier runs again. One that had already failed keeps its own reason.
      const failed = !!run?.telemetry?.finalizedAt && ["failed", "timed_out"].includes(run.phase);
      if (!run || recovering && !failed) { this.endUnstarted(receipt); return; }
    }
    if (!run || run.phase === "interrupted" && !run.telemetry?.finalizedAt || recovering && ["queued", "running"].includes(run.phase)) {
      if (recovering) this.append(receipt, { phase: "uncertain" });
      return;
    }
    if (["queued", "running"].includes(run.phase) || !run.telemetry?.finalizedAt) return;
    const executed = receipt.reports.find(report => report.phase === "running");
    let phase: RemoteWorkerReport["phase"] = run.phase === "passed" ? "succeeded" : "failed";
    if (run.phase === "interrupted" || !["confirmed", "not_required"].includes(run.telemetry.cleanup)) phase = "uncertain";
    if (run.telemetry?.spawnedAt && !executed) phase = "uncertain";
    // Without a request to cancel, the run was stopped on this machine, mostly by a stop of the worker. With its processes
    // gone nothing about it is unknown: it did not pass, and the broker can let the submitter send it again.
    const stoppedHere = run.phase === "cancelled" && !receipt.cancellationRequested && phase !== "uncertain";
    // The broker takes the end of an execution only with confirmed cleanup.
    if (stoppedHere && executed && run.telemetry.cleanup !== "confirmed") phase = "uncertain";
    if (run.phase === "cancelled" && receipt.cancellationRequested && phase !== "uncertain") phase = "cancelled";
    const reason = stoppedHere && phase === "failed" ? executed ? "run_stopped_on_worker" : "run_not_started"
      : run.error && /^[a-z][a-z0-9_]{0,127}$/.test(run.error) ? run.error : null;
    this.append(receipt, {
      ...(executed ? { executedCommitSha: executed.executedCommitSha, presetFingerprint: executed.presetFingerprint, environmentFingerprint: executed.environmentFingerprint } : {}),
      phase,
      // The broker takes these two only with `failed`; any other end names its reason in the source codes.
      ...(phase === "failed" ? { failureKind: executed ? "execution" as const : "setup" as const, errorCode: reason ?? (executed ? "test_failed" : "preparation_failed") } : {}),
      exitCode: run.exitCode, signal: run.signal,
      execution: { queuedAt: run.queuedAt, startedAt: run.startedAt, finishedAt: run.finishedAt, termination: run.telemetry?.termination ?? "unknown", cleanup: run.telemetry?.cleanup ?? "unknown" },
      source: { attribution: run.source.attribution, finishCommitSha: run.source.finish?.head ?? null, queueComparison: run.source.queueComparison, executionComparison: run.source.executionComparison, reasonCodes: [...new Set([...(reason && phase !== "failed" ? [reason] : []), ...run.source.reasonCodes])].slice(0, 12) },
      logs: run.logs.slice(-200).map(line => line.slice(0, 2000)),
    });
    this.active.delete(receipt.assignment.attemptId);
  }
  private append(receipt: WorkerReceipt, evidence: Partial<RemoteWorkerReport> & Pick<RemoteWorkerReport, "phase">): void {
    const report = boundReport(this.workerId, remoteReportSchema.parse({ ...wellFormed(evidence), attemptId: receipt.assignment.attemptId, localRunId: receipt.localRunId, sequence: receipt.reports.length + 1 }));
    this.save({ ...receipt, reports: [...receipt.reports, report] });
    receipt.reports.push(report);
    if (report.failureKind === "setup") this.tell({ state: "setup_failed", attemptId: report.attemptId, reason: report.errorCode ?? "preparation_failed" });
  }
  private save(receipt: WorkerReceipt): void {
    this.connection.saveReceipt(receipt);
    this.receipts.set(receipt.assignment.attemptId, summarizeReceipt(receipt));
  }
  private actor() { return `remote-worker:${this.workerId}`; }
}

export function fingerprint(value: unknown): string { return createHash("sha256").update(JSON.stringify(value)).digest("hex"); }

/** Whether a worker still has something to tell its broker: a report without an answer, or an attempt whose end it has yet to report. */
export function owesReports(receipts: readonly WorkerReceiptSummary[], workerId: string): boolean {
  return receipts.some(({ assignment, acknowledgedSequence, reportCount, lastPhase }) =>
    assignment.workerId === workerId && (acknowledgedSequence < reportCount || !lastPhase || !settled.has(lastPhase)));
}

/** The receipt itself says that no process was started for it, and nothing in it contradicts that. */
function neverStarted(receipt: WorkerReceiptSummary): boolean {
  return receipt.mayHaveStarted === false && !receipt.recovery && receipt.cleanup === null && receipt.lastPhase !== "running";
}

/** A restarted queue cannot assume that an orphaned process tree has exited. */
export function hasUnconfirmedRemoteExecution(receipts: WorkerReceiptSummary[], run: (id: string) => TestRun | null, reconciled: (receipt: WorkerReceiptSummary) => boolean = () => false): boolean {
  return receipts.some(receipt => {
    if (reconciled(receipt)) return false;
    if (receipt.recovery?.audit) return true;
    // A missing or interrupted local run proves nothing. This does.
    if (neverStarted(receipt)) return false;
    // A terminal uncertain outcome can still have confirmed process-tree cleanup.
    // This durable evidence outlives the queue's retained local history.
    if (["confirmed", "not_required"].includes(receipt.cleanup ?? "")) return false;
    // Admission failures and cancellation before enqueue have no execution envelope.
    // An explicit unknown/pending/failed cleanup must never use that exception.
    if (receipt.cleanup === null && receipt.lastPhase && ["succeeded", "failed", "cancelled"].includes(receipt.lastPhase)) return false;
    const local = run(receipt.localRunId);
    return !local?.telemetry?.finalizedAt || !["confirmed", "not_required"].includes(local.telemetry.cleanup);
  });
}

/**
 * The broker refuses a string with a lone surrogate, which test output and the
 * cut of a long line can leave. UTF-8 replaces each with U+FFFD, one unit for one.
 */
function wellFormed<T>(value: T): T {
  if (typeof value === "string") return Buffer.from(value, "utf8").toString("utf8") as T;
  if (Array.isArray(value)) return value.map(wellFormed) as T;
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, wellFormed(field)])) as T;
}

/** Trim only before durable append. Retries always send the exact persisted report. */
function boundReport(workerId: string, report: RemoteWorkerReport): RemoteWorkerReport {
  const envelope = { version: REMOTE_VERIFICATION_PROTOCOL, workerId, report: { ...report, logs: [] } };
  let bytes = Buffer.byteLength(JSON.stringify(envelope));
  const logs: string[] = [];
  for (let index = report.logs.length - 1; index >= 0; index--) {
    const line = report.logs[index];
    const size = Buffer.byteLength(JSON.stringify(line)) + (logs.length ? 1 : 0);
    if (bytes + size > REMOTE_REPORT_MAX_ENVELOPE_BYTES) break;
    bytes += size;
    logs.push(line);
  }
  return { ...report, logs: logs.reverse() };
}
