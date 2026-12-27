import { remoteAssignmentSchema } from "@/shared/contracts/remote-verification";
import type { RemoteConnectionStore, WorkerReceipt, WorkerReceiptSummary } from "./connection-contracts";
import { hasUnconfirmedRemoteExecution } from "./remote-worker";
import type { OperatorRecoveryAudit, WorkerRecoveryAudit, WorkerRecoveryProvenance } from "./recovery-contracts";
export interface RecoveryAssessment {
  code: string;
  provenance: WorkerRecoveryProvenance | null;
  audit: WorkerRecoveryAudit | null;
  reconciled: boolean;
  recoverable: boolean;
}
/** Trusted Linux installation adapter. Caller-supplied host/boot/path evidence is never accepted. */
export interface WorkerRecoveryHost {
  capture(receipt: WorkerReceipt, root: string, cache: string): WorkerRecoveryProvenance;
  assess(receipt: WorkerReceiptSummary): RecoveryAssessment;
  /** Signs for the local operator: whoever holds the controller lock. */
  audit(provenance: WorkerRecoveryProvenance, operationId: string): OperatorRecoveryAudit;
  assertPathsAvailable(paths: string[], receipts: WorkerReceiptSummary[]): void;
}
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
function exact(value: string): void { if (!identifier.test(value)) throw new Error("invalid_recovery_identifier"); }

/** The caller holds the installation singleton lock throughout; that lock is the whole authority of a recovery. */
export class WorkerRecoveryService {
  constructor(private readonly connection: RemoteConnectionStore, private readonly host: WorkerRecoveryHost) {}

  recordStart(receipt: WorkerReceipt, root: string, cache: string): void {
    remoteAssignmentSchema.parse(receipt.assignment);
    exact(receipt.localRunId);
    // Capture can create only the installation anchor, and refuses a host whose
    // identity it cannot prove. No process may start until this transaction,
    // which also sets `mayHaveStarted`, commits; an ambiguous save leaves a
    // conservative blocker.
    const provenance = this.host.capture(receipt, root, cache);
    this.assertPathsAvailable(provenance.retainedPaths);
    this.connection.atomic(() => {
      const saved = this.connection.receipt(receipt.assignment.attemptId);
      if (!saved || saved.localRunId !== receipt.localRunId || JSON.stringify(saved.assignment) !== JSON.stringify(receipt.assignment)) throw new Error("recovery_receipt_mismatch");
      if (saved.recovery || saved.mayHaveStarted) throw new Error("recovery_attempt_already_started");
      // An attempt already reported as ended never starts, whatever the queue still holds.
      if (saved.reports.some(report => !["preparing", "running"].includes(report.phase))) throw new Error("recovery_attempt_already_ended");
      this.connection.saveRecovery(receipt.assignment.attemptId, { provenance });
    });
  }
  isReconciled(receipt: WorkerReceiptSummary): boolean { return !!receipt.recovery?.audit && this.host.assess(receipt).reconciled; }
  assertPathsAvailable(paths: string[]): void { this.host.assertPathsAvailable(paths, this.connection.receipts()); }

  inspectAll() {
    return this.connection.receipts().map(receipt => this.describe(receipt));
  }
  inspect(attemptId: string) {
    exact(attemptId);
    const receipt = this.connection.receipts().find(item => item.assignment.attemptId === attemptId);
    if (!receipt) throw new Error("worker_receipt_missing");
    return this.describe(receipt);
  }
  private describe(receipt: WorkerReceiptSummary) {
    const assessment = this.host.assess(receipt);
    const attemptId = receipt.assignment.attemptId;
    const blocked = hasUnconfirmedRemoteExecution([receipt], () => null, () => assessment.reconciled);
    return {
      attemptId, localRunId: receipt.localRunId, workerId: receipt.assignment.workerId,
      lastPhase: receipt.lastPhase, cleanup: receipt.cleanup, acknowledgedSequence: receipt.acknowledgedSequence,
      // No local history is used to bypass an uncertain receipt during recovery.
      blocked,
      code: assessment.code, recoverable: blocked && assessment.recoverable,
      provenance: assessment.provenance, recovery: assessment.audit,
    };
  }
  /** `commit` runs last before the audit is written, or returned again for a repeated operation; what it throws leaves the journal unchanged. */
  reconcile(attemptId: string, operationId: string, commit: () => void): OperatorRecoveryAudit {
    exact(attemptId); exact(operationId);
    return this.connection.atomic(() => {
      const receipts = this.connection.receipts();
      const receipt = receipts.find(item => item.assignment.attemptId === attemptId);
      if (!receipt) throw new Error("worker_receipt_missing");
      const assessment = this.host.assess(receipt);
      for (const candidate of receipts) {
        if (candidate.recovery?.audit?.operationId === operationId && candidate.assignment.attemptId !== attemptId) throw new Error("recovery_operation_conflict");
      }
      if (assessment.reconciled && assessment.audit) {
        // An audit an owner signed stays the owner's: the operator cannot repeat it as their own.
        if (assessment.audit.version !== 2 || assessment.audit.operationId !== operationId) throw new Error("recovery_operation_conflict");
        commit();
        return assessment.audit;
      }
      if (receipt.recovery?.audit) throw new Error("recovery_audit_invalid");
      if (!hasUnconfirmedRemoteExecution([receipt], () => null)) throw new Error("recovery_not_required");
      if (!assessment.recoverable || !assessment.provenance) throw new Error(assessment.code);
      // No signals, deletion, rename or report rewrites. Retained artifacts and
      // source cache are permanently excluded by their original signed paths.
      const audit = this.host.audit(assessment.provenance, operationId);
      commit();
      this.connection.saveRecovery(attemptId, { provenance: assessment.provenance, audit });
      return audit;
    });
  }
}
