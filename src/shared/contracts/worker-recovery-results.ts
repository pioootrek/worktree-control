import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";
import { OPERATOR_PRINCIPAL_ID } from "./operator-provenance";
import { isWorkerRecoveryOperationId, workerRecoveryIdentifier, type WorkerRecoveryOperationId } from "./worker-recovery-operations";

/**
 * Release DTOs of the worker recovery. Only the operator of the stopped host
 * receives them, so an attempt names its retained paths. No result carries a
 * credential, a signature, or the digest of the host, installation or
 * assignment.
 */

/** Attempts of one answer; the journal itself holds up to 1000. */
export const WORKER_RECOVERY_ATTEMPTS = 100;

const instant = z.string().max(32).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/).refine(value => Number.isFinite(Date.parse(value)));
const boot = z.uuid();
const hostPath = z.string().min(1).max(4096).startsWith("/");

/** What the evidence of an attempt says, and why it cannot be reconciled when it cannot. */
export const workerRecoveryCodes = Object.freeze([
  "reconciled_artifacts_retained", "recovery_ready_after_reboot", "recovery_same_boot_unconfirmed", "recovery_provenance_missing",
  "recovery_provenance_invalid", "recovery_host_changed", "recovery_path_invalid", "recovery_audit_invalid", "recovery_evidence_unavailable_or_invalid",
] as const);

const auditFields = {
  operationId: workerRecoveryIdentifier, attemptId: workerRecoveryIdentifier, reconciledAt: instant, boot,
  processExit: z.literal("same-host-different-boot"), artifacts: z.literal("retained-excluded"),
};
/** Who released the attempt: the operator under the lock, or an owner session of an earlier release. */
const audit = z.discriminatedUnion("authenticationMethod", [
  z.strictObject({ ...auditFields, principalId: z.literal(OPERATOR_PRINCIPAL_ID), authenticationMethod: z.literal("local_lock") }),
  z.strictObject({ ...auditFields, principalId: workerRecoveryIdentifier, authenticationMethod: z.literal("owner_session") }),
]);
const attempt = z.strictObject({
  attemptId: workerRecoveryIdentifier, localRunId: workerRecoveryIdentifier, workerId: workerRecoveryIdentifier,
  lastPhase: z.enum(["preparing", "running", "succeeded", "failed", "cancelled", "uncertain"]).nullable(),
  /** `unknown` also for a value this version does not know. */
  cleanup: z.enum(["unknown", "pending", "confirmed", "failed", "not_required"]).nullable(),
  acknowledgedSequence: z.number().int().nonnegative().max(8),
  /** Keeps test admission closed until it is reconciled. */
  blocked: z.boolean(), recoverable: z.boolean(), code: z.enum(workerRecoveryCodes),
  /** Null unless the signed evidence of the start is valid for this host and installation. */
  provenance: z.strictObject({ boot, retainedPaths: z.array(hostPath).length(4) }).nullable(),
  recovery: audit.nullable(),
});

const resultSchemas = {
  /** Attempts that can be reconciled first, then the other blocked ones. */
  "worker.recovery_inspect": z.strictObject({ attempts: z.array(attempt).max(WORKER_RECOVERY_ATTEMPTS), truncated: z.boolean() }),
  "worker.recovery_reconcile": audit,
} satisfies Record<WorkerRecoveryOperationId, z.ZodType>;

type WorkerRecoveryResults = { [K in WorkerRecoveryOperationId]: z.output<(typeof resultSchemas)[K]> };
export type WorkerRecoveryResult<N extends WorkerRecoveryOperationId> = WorkerRecoveryResults[N];
export type WorkerRecoveryAttemptDto = z.output<typeof attempt>;
export type WorkerRecoveryAuditDto = z.output<typeof audit>;

/** Return a fresh, allowlisted DTO. Callers match its target to their request. */
export function decodeWorkerRecoveryResult<N extends WorkerRecoveryOperationId>(id: N, raw: unknown): WorkerRecoveryResult<N> {
  try {
    if (isWorkerRecoveryOperationId(id)) {
      const schema: z.ZodType = resultSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "result"));
      if (result.success) return result.data as WorkerRecoveryResult<N>;
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}
