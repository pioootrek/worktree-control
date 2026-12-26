import { describe, expect, it } from "vitest";
import { decodeWorkerRecoveryResult, WORKER_RECOVERY_ATTEMPTS } from "./worker-recovery-results";
import type { WorkerRecoveryOperationId } from "./worker-recovery-operations";

const INSPECT = "worker.recovery_inspect", RECONCILE = "worker.recovery_reconcile", boot = "22222222-2222-4222-8222-222222222222";
const audit = { operationId: "operation", attemptId: "attempt", principalId: "operator", authenticationMethod: "local_lock", reconciledAt: "2026-12-26T10:00:00.000Z", boot,
  processExit: "same-host-different-boot", artifacts: "retained-excluded" };
const owner = { ...audit, principalId: "former-owner", authenticationMethod: "owner_session" };
const attempt = { attemptId: "attempt", localRunId: "run", workerId: "worker", lastPhase: "uncertain", cleanup: "unknown", acknowledgedSequence: 1, blocked: false, recoverable: false,
  code: "reconciled_artifacts_retained", provenance: { boot, retainedPaths: ["/w/attempt", "/w/.home-attempt", "/w/.tmp-attempt", "/c"] }, recovery: audit };
const list = (...attempts: unknown[]) => ({ attempts, truncated: false });
const malformed = (id: WorkerRecoveryOperationId, value: unknown) => { expect(() => decodeWorkerRecoveryResult(id, value)).toThrowError(new Error("malformed_result")); };

describe("the results of the worker recovery", () => {
  it("returns fresh copies, with an audit of the operator or of an earlier owner", () => {
    const none = { ...attempt, lastPhase: null, cleanup: null, blocked: true, code: "recovery_provenance_missing", provenance: null, recovery: null };
    for (const value of [list(), list(attempt, none, { ...attempt, recovery: owner })]) {
      const result = decodeWorkerRecoveryResult(INSPECT, value); expect(result).toEqual(value); expect(result).not.toBe(value);
    }
    for (const value of [audit, owner]) expect(decodeWorkerRecoveryResult(RECONCILE, value)).toEqual(value);
  });
  it("carries no credential, signature or digest, at any depth", () => {
    for (const field of ["credentialId", "signature", "provenanceSignature", "host", "installation", "assignmentDigest", "message"]) {
      malformed(RECONCILE, { ...audit, [field]: "x" }); malformed(INSPECT, { ...list(attempt), [field]: "x" }); malformed(INSPECT, list({ ...attempt, [field]: "x" }));
      malformed(INSPECT, list({ ...attempt, provenance: { ...attempt.provenance, [field]: "x" } })); malformed(INSPECT, list({ ...attempt, recovery: { ...audit, [field]: "x" } }));
    }
  });
  it("accepts only the fixed codes and bounds, and never an owner in the operator's name", () => {
    malformed(RECONCILE, { ...audit, principalId: "former-owner" }); malformed(RECONCILE, { ...audit, authenticationMethod: "none" }); malformed(RECONCILE, { ...audit, reconciledAt: "yesterday" });
    malformed(INSPECT, list({ ...attempt, code: "ENOENT /srv" })); malformed(INSPECT, list({ ...attempt, cleanup: "done" })); malformed(INSPECT, list({ ...attempt, provenance: { boot, retainedPaths: ["relative"] } }));
    malformed(INSPECT, list(...Array.from({ length: WORKER_RECOVERY_ATTEMPTS + 1 }, () => attempt)));
    malformed("toString" as WorkerRecoveryOperationId, audit); malformed(INSPECT, new Proxy({}, { ownKeys() { throw new Error("/srv/secret"); } }));
  });
});
