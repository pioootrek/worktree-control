import type { WorkerRecoveryInput } from "@/shared/contracts/worker-recovery-operations";
import type { WorkerRecoveryResult } from "@/shared/contracts/worker-recovery-results";

/**
 * Dispositions 3.12, over the journal of a stopped worker installation. A
 * port refuses with an `OperationError` whose reason is a fixed code: a
 * message of the filesystem or of SQLite names host data and never leaves it.
 */
export interface WorkerRecoveryOperationPorts {
  /** Changes no record. */
  inspect(input: WorkerRecoveryInput<"worker.recovery_inspect">): WorkerRecoveryResult<"worker.recovery_inspect">;
  /** Synchronous. Calls `commit` once, after every check and immediately before the audit is written or returned again. */
  reconcile(input: WorkerRecoveryInput<"worker.recovery_reconcile">, commit: () => void): WorkerRecoveryResult<"worker.recovery_reconcile">;
}
