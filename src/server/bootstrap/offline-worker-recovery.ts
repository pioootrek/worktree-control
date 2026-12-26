import type { PublicOperationError } from "@/shared/contracts/operations";
import type { WorkerRecoveryOperationId, WorkerRecoveryRequest } from "@/shared/contracts/worker-recovery-operations";
import { WORKER_RECOVERY_ATTEMPTS, type WorkerRecoveryAttemptDto, type WorkerRecoveryAuditDto, type WorkerRecoveryResult } from "@/shared/contracts/worker-recovery-results";
import type { ControllerLock } from "../controller-lock";
import { databaseAdmissionFailure, directAdmission, type DatabaseAdmission } from "../database-admission";
import { LinuxWorkerRecoveryHost } from "../infrastructure/git";
import { openRemoteRecoveryInspection, SecurityFenceError, UpgradeError } from "../infrastructure/sqlite";
import { BackupHandoffPendingError } from "../modules/backups";
import { createWorkerRecoveryOperations, mintOfflineContext, OperationError, OperationRunner, publicError, type WorkerRecoveryOperationPorts } from "../modules/operations";
import { WorkerRecoveryService, type RemoteConnectionStore, type WorkerRecoveryAudit, type WorkerRecoveryHost } from "../modules/remote-verification";
import type { AppPaths } from "../paths";
import { SqliteStateStore } from "../sqlite-store";

export type OfflineWorkerRecoveryOutcome = { ok: true; value: WorkerRecoveryResult<WorkerRecoveryOperationId> } | { ok: false; error: PublicOperationError };

/** Characters of one inspection, below the ceiling of its decoder. */
const INSPECTION_CHARACTERS = 512 * 1024;
const CLEANUP: ReadonlySet<string> = new Set(["unknown", "pending", "confirmed", "failed", "not_required"]);
/** The fixed codes recovery refuses with. Any other failure may name a file of the host. */
const FAILURES = {
  not_found: ["worker_receipt_missing"],
  conflict: [
    "recovery_operation_conflict", "recovery_not_required", "recovery_same_boot_unconfirmed", "recovery_provenance_missing", "recovery_provenance_invalid",
    "recovery_host_changed", "recovery_path_invalid", "recovery_audit_invalid", "recovery_identity_changed", "recovery_journal_conflict",
  ],
  unavailable: [
    "recovery_evidence_unavailable_or_invalid", "recovery_linux_required", "recovery_identity_unavailable", "recovery_installation_invalid",
    "recovery_anchor_invalid", "recovery_evidence_invalid", "worker_receipt_capacity_exhausted", "worker_receipt_metadata_invalid",
  ],
} as const;

function recoveryFailure(error: unknown): unknown {
  if (error instanceof OperationError || databaseAdmissionFailure(error)) return error;
  const code = error instanceof Error ? error.message : "";
  for (const category of ["not_found", "conflict", "unavailable"] as const) {
    if ((FAILURES[category] as readonly string[]).includes(code)) return new OperationError(category, code);
  }
  return new OperationError("unavailable", "worker_recovery_failed");
}
function answered<T>(action: () => T): T { try { return action(); } catch (error) { throw recoveryFailure(error); } }

function auditDto(audit: WorkerRecoveryAudit): WorkerRecoveryAuditDto {
  const { operationId, attemptId, reconciledAt, boot, processExit, artifacts } = audit;
  const fields = { operationId, attemptId, reconciledAt, boot, processExit, artifacts };
  return audit.version === 2 ? { ...fields, principalId: audit.principalId, authenticationMethod: audit.authenticationMethod }
    : { ...fields, principalId: audit.principalId, authenticationMethod: "owner_session" };
}
function attemptDto(attempt: ReturnType<WorkerRecoveryService["inspect"]>): WorkerRecoveryAttemptDto {
  const { attemptId, localRunId, workerId, lastPhase, cleanup, acknowledgedSequence, blocked, recoverable, code, provenance, recovery } = attempt;
  return {
    attemptId, localRunId, workerId, lastPhase, cleanup: (cleanup === null || CLEANUP.has(cleanup) ? cleanup : "unknown") as WorkerRecoveryAttemptDto["cleanup"],
    acknowledgedSequence, blocked, recoverable, code: code as WorkerRecoveryAttemptDto["code"],
    provenance: provenance && { boot: provenance.boot, retainedPaths: [...provenance.retainedPaths] },
    recovery: recovery && auditDto(recovery),
  };
}

/** The ports over one journal. `host` reads the identity of this machine; nothing of it comes from the caller. */
export function workerRecoveryPorts(connection: RemoteConnectionStore, host: WorkerRecoveryHost): WorkerRecoveryOperationPorts {
  const recovery = new WorkerRecoveryService(connection, host);
  return {
    inspect: ({ attemptId }) => answered(() => {
      if (attemptId !== undefined) return { attempts: [attemptDto(recovery.inspect(attemptId))], truncated: false };
      const urgency = (attempt: WorkerRecoveryAttemptDto) => attempt.recoverable ? 0 : attempt.blocked ? 1 : 2;
      const all = recovery.inspectAll().map(attemptDto).sort((a, b) => urgency(a) - urgency(b));
      const attempts: WorkerRecoveryAttemptDto[] = [];
      let room = INSPECTION_CHARACTERS;
      for (const attempt of all) {
        room -= JSON.stringify(attempt).length;
        if (attempts.length === WORKER_RECOVERY_ATTEMPTS || room < 0) return { attempts, truncated: true };
        attempts.push(attempt);
      }
      return { attempts, truncated: false };
    }),
    reconcile: ({ attemptId, operationId }, commit) => answered(() => auditDto(recovery.reconcile(attemptId, operationId, commit))),
  };
}

/**
 * The two recovery operations of a stopped worker installation, for the
 * operator that holds the controller lock. The held lock is the whole
 * authority: no credential is read, and it is checked again immediately before
 * the audit is written. The inspection opens the database read-only, with no
 * migration, repair or write; reconciling uses the ordinary opening. Both stop
 * at the security fence and at a database of another schema.
 */
export async function runOfflineWorkerRecovery(request: WorkerRecoveryRequest, options: {
  paths: Pick<AppPaths, "databasePath">; lock: ControllerLock; host?: WorkerRecoveryHost;
}): Promise<OfflineWorkerRecoveryOutcome> {
  const { paths: { databasePath }, lock } = options, host = options.host ?? new LinuxWorkerRecoveryHost(databasePath);
  const operate = (connection: RemoteConnectionStore, admission: DatabaseAdmission): Promise<OfflineWorkerRecoveryOutcome> => {
    const runner = new OperationRunner({
      admission, now: Date.now, observer: { streamDisposalFailed() { /* No stream runs here. */ } },
      resolver: { resolve: () => null, listProjects: () => [] }, grants: () => ({ accountKind: () => null, grantsFor: () => [] }),
    });
    // Any supported mode mints the same operator; the stored accounts decide nothing here.
    const context = mintOfflineContext({ mode: "better-auth", lockHeld: () => lock.held() });
    const operations = createWorkerRecoveryOperations(workerRecoveryPorts(connection, host));
    return request.operation === "worker.recovery_inspect" ? runner.run(operations["worker.recovery_inspect"], context, request.input)
      : runner.run(operations["worker.recovery_reconcile"], context, request.input);
  };
  const write = request.operation === "worker.recovery_reconcile";
  let outcome: OfflineWorkerRecoveryOutcome | undefined, close: (() => void | Promise<void>) | undefined;
  try {
    if (write) {
      const store = SqliteStateStore.open(databasePath, lock);
      close = () => store.closeAfterDrain();
      outcome = await operate(store.remoteConnection, store.admission);
    } else {
      const inspection = openRemoteRecoveryInspection(databasePath);
      close = () => inspection.close();
      outcome = await operate(inspection.connection, directAdmission);
    }
  } catch (error) {
    // The command prints these three with their own instructions.
    if (error instanceof SecurityFenceError || error instanceof UpgradeError || error instanceof BackupHandoffPendingError) throw error;
    outcome = { ok: false, error: publicError(new OperationError("unavailable", "offline_unavailable", { effect: write ? "not_started" : null })) };
  } finally {
    // A failure to close names files of the host: only a code leaves, and a refusal keeps its own.
    try { await close?.(); } catch {
      if (outcome?.ok) outcome = { ok: false, error: publicError(new OperationError("unavailable", "worker_recovery_failed"), write ? "committed" : null) };
    }
  }
  return outcome;
}
