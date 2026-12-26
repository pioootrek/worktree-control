import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";

/**
 * Dispositions 3.12: recovery of the remote attempts recorded in a worker's
 * own journal. Both operations need the controller lock itself, so no
 * listener serves them and they name no resource (OPEN-11).
 */

export const WORKER_RECOVERY_INVALID_INPUT = "invalid_worker_recovery_input";

export const workerRecoveryIdentifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);

export const workerRecoverySchemas = Object.freeze({
  /** One attempt, or without its ID a bounded list. */
  "worker.recovery_inspect": z.strictObject({ attemptId: workerRecoveryIdentifier.optional() }),
  /** `operationId` is chosen by the operator and names one recovery; repeating it returns the same one. */
  "worker.recovery_reconcile": z.strictObject({ attemptId: workerRecoveryIdentifier, operationId: workerRecoveryIdentifier }),
});

export type WorkerRecoveryOperationId = keyof typeof workerRecoverySchemas;
export const workerRecoveryOperationIds = Object.freeze(Object.keys(workerRecoverySchemas) as WorkerRecoveryOperationId[]);
type WorkerRecoveryInputs = { [K in WorkerRecoveryOperationId]: z.output<(typeof workerRecoverySchemas)[K]> };
export type WorkerRecoveryInput<N extends WorkerRecoveryOperationId> = WorkerRecoveryInputs[N];
export type WorkerRecoveryRequest = { [N in WorkerRecoveryOperationId]: { operation: N; input: WorkerRecoveryInput<N> } }[WorkerRecoveryOperationId];

export function isWorkerRecoveryOperationId(id: unknown): id is WorkerRecoveryOperationId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(workerRecoverySchemas, id);
}

/** Validates one input. The message is one fixed code, never the input or a Zod issue. */
export function parseWorkerRecoveryInput<N extends WorkerRecoveryOperationId>(id: N, raw: unknown): WorkerRecoveryInput<N> {
  try {
    if (isWorkerRecoveryOperationId(id)) {
      const schema: z.ZodType = workerRecoverySchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return result.data as WorkerRecoveryInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  throw new Error(WORKER_RECOVERY_INVALID_INPUT);
}
