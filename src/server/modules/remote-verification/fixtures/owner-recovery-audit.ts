import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import type { OwnerRecoveryAudit, WorkerRecoveryProvenance } from "../recovery-contracts";

/**
 * An audit exactly as a release with owner sessions signed it: version 1, the
 * fields in that order, sealed with the anchor of the installation. No current
 * code writes one, so the tests of old evidence need this copy of the format.
 */
export function ownerRecoveryAudit(databasePath: string, provenance: WorkerRecoveryProvenance, operationId: string, boot: string): OwnerRecoveryAudit {
  const body: Omit<OwnerRecoveryAudit, "signature"> = {
    version: 1, operationId, attemptId: provenance.attemptId, principalId: "former-owner", credentialId: "former-owner-session",
    reconciledAt: "2026-10-26T08:00:00.000Z", boot, provenanceSignature: provenance.signature, processExit: "same-host-different-boot", artifacts: "retained-excluded",
  };
  const key = readFileSync(`${databasePath}.worker-recovery-key`);
  return { ...body, signature: createHmac("sha256", key).update(`audit\0${JSON.stringify(body)}`).digest("hex") };
}
