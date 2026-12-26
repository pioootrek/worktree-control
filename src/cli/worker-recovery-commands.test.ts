import { describe, expect, it } from "vitest";
import { SessionDescribeError } from "./session-describe";
import { isWorkerRecoveryCommand, parseWorkerRecoveryCommand, workerRecoveryWrite } from "./worker-recovery-commands";

const RECONCILE = ["reconcile", "--attempt-id", "attempt", "--operation-id", "operation"];
const refusal = (args: readonly string[]) => { try { parseWorkerRecoveryCommand(args); } catch (error) { return (error as SessionDescribeError).error; } };

describe("the arguments of the worker recovery commands", () => {
  it("routes the two verbs, also after the path options, and leaves the other ones alone", () => {
    for (const args of [["inspect"], RECONCILE, ["--data-dir", "/d", "inspect"], ["--state-dir", "/s", "--data-dir", "/d", ...RECONCILE]]) expect(isWorkerRecoveryCommand(args), args.join(" ")).toBe(true);
    for (const args of [[], ["provision", "--file", "inspect"], ["revoke-token"], ["--data-dir", "inspect"], ["toString"], ["--data-dir"]]) expect(isWorkerRecoveryCommand(args), args.join(" ")).toBe(false);
    expect(workerRecoveryWrite(RECONCILE)).toBe(true); expect(workerRecoveryWrite(["--data-dir", "/d", ...RECONCILE])).toBe(true); expect(workerRecoveryWrite(["inspect"])).toBe(false);
  });
  it("reads the operation, its input and the path options", () => {
    expect(parseWorkerRecoveryCommand(["inspect"])).toEqual({ request: { operation: "worker.recovery_inspect", input: {} }, dataDir: undefined, stateDir: undefined });
    expect(parseWorkerRecoveryCommand(["--data-dir", "/d", "inspect", "--attempt-id", "attempt", "--state-dir", "/s"])).toEqual({ request: { operation: "worker.recovery_inspect", input: { attemptId: "attempt" } }, dataDir: "/d", stateDir: "/s" });
    expect(parseWorkerRecoveryCommand(RECONCILE).request).toEqual({ operation: "worker.recovery_reconcile", input: { attemptId: "attempt", operationId: "operation" } });
  });
  it.each([
    [["inspect", "--yes"]], [["inspect", "extra"]], [["inspect", "--attempt-id"]], [["inspect", "--attempt-id", "--data-dir"]], [["inspect", "--attempt-id", "a", "--attempt-id", "b"]], [["inspect", "--operation-id", "o"]],
    [["inspect", "--attempt-id", "../secret"]], [["reconcile"]], [["reconcile", "--attempt-id", "attempt"]], [[...RECONCILE, "--yes"]], [[...RECONCILE, "--force", "secret"]],
  ])("refuses %j with one fixed code and says that nothing began", args => {
    const error = refusal(args);
    expect(error).toMatchObject({ category: "invalid_request", reason: "invalid_worker_recovery_input", effect: args[0] === "reconcile" ? "not_started" : null });
    expect(JSON.stringify(error)).not.toContain("secret");
  });
});
