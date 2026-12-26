import type { RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import type { RemoteConnectionStore } from "./connection-contracts";
import type { RemoteVerificationAttempt, RemoteVerificationAttemptPhase, RemoteVerificationRequest, RemoteVerificationRequestPhase, RemoteVerificationStore } from "./contracts";
import { RemoteVerificationError } from "./remote-verification-error";

const TRANSITIONS: Record<RemoteVerificationAttemptPhase, ReadonlySet<RemoteVerificationAttemptPhase>> = {
  assigned: new Set(["preparing", "cancel_requested", "uncertain"]),
  preparing: new Set(["running", "failed", "cancel_requested", "uncertain"]),
  running: new Set(["succeeded", "failed", "cancel_requested", "uncertain"]),
  cancel_requested: new Set(["cancelled", "failed", "uncertain"]),
  uncertain: new Set(["uncertain", "preparing", "running", "succeeded", "failed", "cancel_requested", "cancelled"]),
  succeeded: new Set(),
  failed: new Set(),
  cancelled: new Set(),
};
const TERMINAL: ReadonlySet<string> = new Set(["succeeded", "failed", "cancelled"]);
export const isTerminalAttempt = (phase: RemoteVerificationAttemptPhase): boolean => TERMINAL.has(phase);

const refuse = (code: ConstructorParameters<typeof RemoteVerificationError>[0]) => new RemoteVerificationError(code);

function requestPhaseFor(phase: RemoteVerificationAttemptPhase): RemoteVerificationRequestPhase {
  if (phase === "cancelled") return "cancelled";
  return phase === "succeeded" || phase === "failed" ? "completed" : "assigned";
}

/** Evidence once reported never changes. */
function merged(current: string | null, supplied: string | undefined): string | null {
  if (supplied !== undefined && current !== null && current !== supplied) throw refuse("invalid_evidence");
  return supplied ?? current;
}

/** The attempt after `report`, or a refusal. Pure: the caller stores it. */
function advanced(current: RemoteVerificationAttempt, request: RemoteVerificationRequest, report: RemoteWorkerReport, at: string): RemoteVerificationAttempt {
  const { phase } = report;
  if (!TRANSITIONS[current.phase].has(phase)) throw refuse("invalid_transition");
  const localRunId = merged(current.localRunId, report.localRunId), executedCommitSha = merged(current.executedCommitSha, report.executedCommitSha);
  if (executedCommitSha !== null && executedCommitSha !== request.commitSha) throw refuse("invalid_evidence");
  if (phase === "succeeded" && executedCommitSha === null) throw refuse("invalid_evidence");
  if (phase === "failed") {
    if (!report.failureKind || !report.errorCode) throw refuse("invalid_evidence");
    if (current.phase === "preparing" && report.failureKind !== "setup") throw refuse("invalid_evidence");
    if (current.phase === "running" && report.failureKind !== "execution") throw refuse("invalid_evidence");
    if (report.failureKind === "execution" && executedCommitSha === null) throw refuse("invalid_evidence");
  } else if (report.failureKind !== undefined || report.errorCode !== undefined) {
    throw refuse("invalid_evidence");
  }
  return {
    ...current, phase, version: current.version + 1, localRunId, executedCommitSha,
    failureKind: phase === "failed" ? report.failureKind! : null, errorCode: phase === "failed" ? report.errorCode! : null,
    lastReportedAt: at, finishedAt: TERMINAL.has(phase) ? at : null,
  };
}

/** The sequence, evidence and cleanup rules of the reports about one attempt. */
export class RemoteVerificationAttemptService {
  constructor(
    private readonly records: Pick<RemoteVerificationStore,
      "getRemoteVerificationAttempt" | "getRemoteVerificationRequest" | "updateRemoteVerificationAttempt" | "markRemoteVerificationAttemptsUncertain">,
    private readonly connection: Pick<RemoteConnectionStore, "atomic" | "report" | "latestReport" | "saveReport" | "cancellationRequested">,
    private readonly now: () => string = () => new Date().toISOString(),
  ) {}

  /**
   * Accepts the next report of an attempt, or acknowledges one already
   * accepted. Every check is made before `commit`; the changes after it are
   * one transaction.
   */
  report(workerId: string, report: RemoteWorkerReport, commit: () => void): { acceptedSequence: number } {
    const attempt = this.records.getRemoteVerificationAttempt(report.attemptId);
    if (!attempt || attempt.workerId !== workerId) throw refuse("not_assigned");
    const request = this.records.getRemoteVerificationRequest(attempt.requestId);
    if (!request) throw refuse("not_assigned");
    const accepted = { acceptedSequence: report.sequence };
    const previous = this.connection.report(attempt.id, report.sequence);
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(report)) throw refuse("report_conflict");
      commit();
      return accepted;
    }
    const steps = this.steps(attempt, request, report);
    commit();
    this.connection.atomic(() => {
      let version = attempt.version;
      for (const step of steps) {
        if (!this.records.updateRemoteVerificationAttempt(step, version, requestPhaseFor(step.phase))) throw refuse("stale_report");
        version = step.version;
      }
      this.connection.saveReport(report);
    });
    return accepted;
  }

  /**
   * At controller start: an execution whose end was not reported yet is
   * uncertain until its worker reports again. An assignment nobody has reported
   * on is delivered again instead; the worker's receipt keeps it to one execution.
   */
  recoverInterruptedAttempts(): number {
    return this.records.markRemoteVerificationAttemptsUncertain(this.now());
  }

  private steps(attempt: RemoteVerificationAttempt, request: RemoteVerificationRequest, report: RemoteWorkerReport): RemoteVerificationAttempt[] {
    const latest = this.connection.latestReport(attempt.id);
    if (report.sequence !== (latest?.sequence ?? 0) + 1 || TERMINAL.has(attempt.phase)) throw refuse("stale_report");
    if (latest && latest.localRunId !== report.localRunId) throw refuse("invalid_evidence");
    for (const key of ["presetFingerprint", "environmentFingerprint", "executedCommitSha"] as const) {
      if (latest?.[key] !== undefined && report[key] !== undefined && latest[key] !== report[key]) throw refuse("invalid_evidence");
    }
    if (report.phase === "running" || report.phase === "succeeded" || report.failureKind === "execution") {
      if (!report.presetFingerprint || !report.environmentFingerprint || report.executedCommitSha !== request.commitSha) throw refuse("invalid_evidence");
    }
    if (report.phase === "succeeded" && (report.source?.attribution !== "observed_match" || report.source.finishCommitSha !== request.commitSha || report.exitCode !== 0)) {
      throw refuse("invalid_evidence");
    }
    if (TERMINAL.has(report.phase) && attempt.executedCommitSha && report.execution?.cleanup !== "confirmed") throw refuse("cleanup_unconfirmed");
    const at = this.now();
    if (report.phase === "cancelled" && !this.connection.cancellationRequested(request.id)) throw refuse("cancellation_not_requested");
    if (report.phase !== "cancelled" || attempt.phase === "cancel_requested") return [advanced(attempt, request, report, at)];
    if (!TRANSITIONS[attempt.phase].has("cancel_requested")) throw refuse("invalid_transition");
    const requested: RemoteVerificationAttempt = { ...attempt, phase: "cancel_requested", version: attempt.version + 1, failureKind: null, errorCode: null, lastReportedAt: at, finishedAt: null };
    return [requested, advanced(requested, request, report, at)];
  }
}
