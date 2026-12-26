import type { OperatorPrincipalId } from "@/shared/contracts/operator-provenance";

export interface RecoveryPathIdentity { path: string; device: string; inode: string; uid: number }
export interface WorkerRecoveryProvenance {
  version: 1;
  attemptId: string;
  localRunId: string;
  assignmentDigest: string;
  installation: string;
  host: string;
  boot: string;
  root: RecoveryPathIdentity;
  cache: RecoveryPathIdentity;
  /** Slots were absent when journaled, before even the first Git subprocess. */
  retainedPaths: string[];
  signature: string;
}
interface RecoveryAuditFields {
  operationId: string;
  attemptId: string;
  reconciledAt: string;
  boot: string;
  provenanceSignature: string;
  processExit: "same-host-different-boot";
  artifacts: "retained-excluded";
  signature: string;
}
/** Signed by an owner session of an earlier release. Still valid evidence; never written any more. */
export interface OwnerRecoveryAudit extends RecoveryAuditFields { version: 1; principalId: string; credentialId: string }
/** Signed for the local operator, whose authority was the held controller lock. */
export interface OperatorRecoveryAudit extends RecoveryAuditFields { version: 2; principalId: OperatorPrincipalId; authenticationMethod: "local_lock" }
export type WorkerRecoveryAudit = OwnerRecoveryAudit | OperatorRecoveryAudit;
/** Local evidence, independent of the immutable report outbox. Never pruned with run details. */
export interface WorkerRecoveryJournal { provenance: WorkerRecoveryProvenance; audit?: WorkerRecoveryAudit }
