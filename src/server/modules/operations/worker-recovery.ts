import {
  parseWorkerRecoveryInput, WORKER_RECOVERY_INVALID_INPUT, type WorkerRecoveryInput, type WorkerRecoveryOperationId,
} from "@/shared/contracts/worker-recovery-operations";
import { decodeWorkerRecoveryResult, type WorkerRecoveryResult } from "@/shared/contracts/worker-recovery-results";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, MutationOperation, ReadOperation } from "./operation";
import { installation, type OperationRequirement, type ResourceRef } from "./requirements";
import { synchronous } from "./synchronous";
import type { WorkerRecoveryOperationPorts } from "./worker-recovery-ports";

type Result<N extends WorkerRecoveryOperationId> = WorkerRecoveryResult<N>;
type Inspect = ReadOperation<WorkerRecoveryInput<"worker.recovery_inspect">, Result<"worker.recovery_inspect">, Result<"worker.recovery_inspect">>;
type Reconcile = MutationOperation<WorkerRecoveryInput<"worker.recovery_reconcile">, Result<"worker.recovery_reconcile">, Result<"worker.recovery_reconcile">>;

export interface WorkerRecoveryOperations {
  readonly "worker.recovery_inspect": Inspect;
  readonly "worker.recovery_reconcile": Reconcile;
}

/** The authority is the held controller lock, so no listener serves them (OPEN-11). */
const offlineOnly = Object.freeze(["api", "mcp", "worker", "unix"] as const);
const requirement: OperationRequirement = { require: installation("workers:manage") };
/** The attempt lives in the worker's own journal, not in a table the resolver knows. */
const resources = (): Record<string, ResourceRef> => ({});
const invalidResult = () => new OperationError("internal", "invalid_worker_recovery_result");
const unavailable = (): never => { throw new OperationError("unavailable", "worker_recovery_unavailable"); };

function parse<N extends WorkerRecoveryOperationId>(id: N) {
  return (raw: unknown): WorkerRecoveryInput<N> => {
    try { return parseWorkerRecoveryInput(id, raw); } catch { throw new OperationError("invalid_request", WORKER_RECOVERY_INVALID_INPUT); }
  };
}
/** Decoded on every release. An adapter's result never reaches an error. */
function checked<N extends WorkerRecoveryOperationId>(id: N, raw: unknown): Result<N> {
  const value = synchronous(raw, "worker_recovery_not_synchronous");
  try { return decodeWorkerRecoveryResult(id, value); } catch { throw invalidResult(); }
}

/** Dispositions 3.12: the remote attempts of a worker that stopped before it could confirm their cleanup. */
export function createWorkerRecoveryOperations(configured: WorkerRecoveryOperationPorts | undefined): WorkerRecoveryOperations {
  const ports = () => configured ?? unavailable();
  const base = { resources, requirement, excludedListeners: offlineOnly } as const;
  const inspect: Inspect = {
    ...base, id: "worker.recovery_inspect", kind: "read", parse: parse("worker.recovery_inspect"),
    publicKeys: ["attempts", "truncated"],
    read(input) {
      const value = checked("worker.recovery_inspect", ports().inspect(input));
      if (input.attemptId !== undefined && (value.truncated || value.attempts.length !== 1 || value.attempts[0]!.attemptId !== input.attemptId)) throw invalidResult();
      return value;
    },
    project: value => checked("worker.recovery_inspect", value),
  };
  const reconcile: Reconcile = {
    ...base, id: "worker.recovery_reconcile", kind: "mutation", retain: true, parse: parse("worker.recovery_reconcile"),
    publicKeys: ["operationId", "attemptId", "principalId", "authenticationMethod", "reconciledAt", "boot", "processExit", "artifacts"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        const value = checked("worker.recovery_reconcile", ports().reconcile(input, scope.commit));
        if (value.attemptId !== input.attemptId || value.operationId !== input.operationId) throw invalidResult();
        return value;
      },
    },
    project: value => checked("worker.recovery_reconcile", value),
  };
  return Object.freeze({ "worker.recovery_inspect": Object.freeze(inspect), "worker.recovery_reconcile": Object.freeze(reconcile) });
}
