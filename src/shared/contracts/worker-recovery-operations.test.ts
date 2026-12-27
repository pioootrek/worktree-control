import { describe, expect, it } from "vitest";
import { isWorkerRecoveryOperationId, parseWorkerRecoveryInput, workerRecoveryOperationIds, type WorkerRecoveryOperationId } from "./worker-recovery-operations";

const INSPECT = "worker.recovery_inspect", RECONCILE = "worker.recovery_reconcile";
const refused = (id: WorkerRecoveryOperationId, input: unknown) => { try { parseWorkerRecoveryInput(id, input); } catch (error) { return error; } };
const invalid = new Error("invalid_worker_recovery_input");

describe("the inputs of the worker recovery", () => {
  it("accepts one attempt, no attempt for the list, and an attempt with its operation", () => {
    expect([...workerRecoveryOperationIds].sort()).toEqual([INSPECT, RECONCILE]);
    for (const input of [{}, { attemptId: "attempt" }, { attemptId: "a".repeat(128) }]) expect(parseWorkerRecoveryInput(INSPECT, input)).toEqual(input);
    expect(parseWorkerRecoveryInput(RECONCILE, { attemptId: "a:b.c_d-1", operationId: "o" })).toEqual({ attemptId: "a:b.c_d-1", operationId: "o" });
    for (const id of ["toString", "__proto__", "worker.register", "", null, 1]) expect(isWorkerRecoveryOperationId(id)).toBe(false);
  });
  it.each([
    [INSPECT, { attemptId: "" }], [INSPECT, { attemptId: "../x" }], [INSPECT, { attemptId: "a".repeat(129) }], [INSPECT, { attemptId: null }], [INSPECT, { operationId: "o" }],
    [RECONCILE, {}], [RECONCILE, { attemptId: "a" }], [RECONCILE, { operationId: "o" }], [RECONCILE, { attemptId: "a", operationId: "o b" }],
  ] as const)("%s refuses %j", (id, input) => { expect(refused(id, input)).toEqual(invalid); });
  it.each(workerRecoveryOperationIds)("%s takes no evidence, principal or credential from its caller, and nothing but a plain object", id => {
    const base = { attemptId: "attempt", ...(id === RECONCILE ? { operationId: "operation" } : {}) };
    for (const field of ["host", "boot", "path", "force", "actor", "principalId", "token"]) expect(refused(id, { ...base, [field]: "x" }), field).toEqual(invalid);
    for (const input of [null, undefined, [], "x", 1, [base]]) expect(refused(id, input)).toEqual(invalid);
  });
  it("answers one fixed code, never the input or the exception of a hostile one", () => {
    const hostile = new Proxy({}, { ownKeys() { throw new Error("/srv/secret"); } });
    for (const id of [...workerRecoveryOperationIds, "worker.unknown" as WorkerRecoveryOperationId]) {
      const error = refused(id, hostile) as Error; expect(error).toEqual(invalid); expect(error.cause).toBeUndefined();
    }
  });
});
