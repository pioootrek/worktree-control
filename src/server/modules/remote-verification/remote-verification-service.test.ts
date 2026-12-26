import { describe, expect, it, vi } from "vitest";
import { MemoryRemoteBroker } from "./fixtures/memory-broker";
import { RemoteVerificationAttemptService } from "./index";

// What the broker decides is covered with its operations, at `operations/remote-verification.test.ts`.
const SHA = "a".repeat(40), AT = "2026-12-26T12:00:00.000Z";

function fixture(phase: "assigned" | "preparing" | "running" = "assigned") {
  const broker = new MemoryRemoteBroker();
  broker.state.requests.push({ id: "request", projectId: "project-a", workerId: "worker", requestedBy: "installation", commitSha: SHA, presetId: "node:test", phase: "assigned", createdAt: AT, updatedAt: AT });
  broker.state.attempts.push({ id: "attempt", requestId: "request", workerId: "worker", workerGeneration: 1, sequence: 1, phase, version: 1, localRunId: null, executedCommitSha: null,
    failureKind: null, errorCode: null, acceptedAt: AT, lastReportedAt: AT, finishedAt: null });
  return { broker, attempts: new RemoteVerificationAttemptService(broker, broker, () => AT) };
}
const preparing = { attemptId: "attempt", sequence: 1, phase: "preparing" as const, localRunId: "run-1", logs: [] };

describe("the reports of an attempt", () => {
  it.each(["preparing", "running"] as const)("makes an execution that was %s at a restart uncertain, and takes its next report", phase => {
    const { broker, attempts } = fixture(phase);
    expect(attempts.recoverInterruptedAttempts()).toBe(1);
    expect(broker.state.attempts).toMatchObject([{ phase: "uncertain" }]);
    expect(attempts.report("worker", preparing, () => {})).toEqual({ acceptedSequence: 1 });
    expect(broker.state.attempts).toMatchObject([{ phase: "preparing", localRunId: "run-1" }]);
  });

  it("leaves an assignment without a report as it is at a restart, and takes its first report", () => {
    const { broker, attempts } = fixture("assigned"), before = structuredClone(broker.state);
    expect(attempts.recoverInterruptedAttempts()).toBe(0);
    expect(broker.state).toEqual(before);
    expect(attempts.report("worker", preparing, () => {})).toEqual({ acceptedSequence: 1 });
    expect(broker.state.attempts).toMatchObject([{ phase: "preparing", localRunId: "run-1" }]);
  });

  it("records nothing when the commitment is refused, and nothing at all of a report that lost to another", () => {
    const { broker, attempts } = fixture();
    const before = structuredClone(broker.state);
    expect(() => attempts.report("worker", preparing, () => { throw new Error("refused"); })).toThrow("refused");
    expect(broker.state).toEqual(before);
    // Another report was accepted between the check and the change.
    vi.spyOn(broker, "updateRemoteVerificationAttempt").mockReturnValue(false);
    expect(() => attempts.report("worker", preparing, () => {})).toThrowError(expect.objectContaining({ code: "stale_report" }));
    expect(broker.state).toEqual(before);
  });

  it("commits once, after every check and before the first change", () => {
    const { broker, attempts } = fixture(), commit = vi.fn(() => { expect(broker.writes).toEqual([]); });
    expect(() => attempts.report("worker", { ...preparing, sequence: 2 }, commit)).toThrowError(expect.objectContaining({ code: "stale_report" }));
    expect(commit).not.toHaveBeenCalled();
    attempts.report("worker", preparing, commit);
    expect(commit).toHaveBeenCalledOnce();
    expect(broker.writes).toEqual(["attempt", "report"]);
  });
});
