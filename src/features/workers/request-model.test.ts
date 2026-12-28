import { describe, expect, it } from "vitest";

import type { RemoteRequestItem } from "@/shared/contracts/remote-results";
import { actionable, awaitsConfirmation, cancellable, endedAt, reasonOf, requestState } from "./request-model";

const AT = "2026-12-28T10:00:00.000Z", END = "2026-12-28T10:05:00.000Z";
type Attempt = NonNullable<RemoteRequestItem["attempt"]>;
const attempt = (phase: Attempt["phase"], change: Partial<Attempt> = {}): Attempt =>
  ({ attemptId: "a1", phase, executedCommitSha: null, failureKind: null, errorCode: null, acceptedAt: AT, lastReportedAt: AT, finishedAt: null, ...change });
const request = (change: Partial<RemoteRequestItem> = {}): RemoteRequestItem => ({
  requestId: "r1", projectId: "p-web", workerId: "rack", commitSha: "a".repeat(40), presetId: "node:test", phase: "pending", createdAt: AT, updatedAt: AT,
  own: true, cancellationRequested: false, executionUncertain: false, attempt: null, ...change,
});
const assigned = (phase: Attempt["phase"], change: Partial<RemoteRequestItem> = {}) => request({ phase: "assigned", attempt: attempt(phase), ...change });

describe("the state of a request", () => {
  it("follows the worker from the queue to the end", () => {
    expect(requestState(request())).toBe("waiting");
    for (const phase of ["assigned", "preparing", "running"] as const) expect(requestState(assigned(phase))).toBe(phase);
    expect(requestState(request({ phase: "completed", attempt: attempt("succeeded") }))).toBe("succeeded");
    expect(requestState(request({ phase: "completed", attempt: attempt("failed", { failureKind: "execution" }) }))).toBe("failed");
    expect(requestState(request({ phase: "completed", attempt: attempt("failed") }))).toBe("failed");
    expect(requestState(request({ phase: "completed", attempt: attempt("failed", { failureKind: "setup" }) }))).toBe("notRun");
  });

  it("calls a cancellation done only once it is confirmed", () => {
    expect(requestState(assigned("running", { cancellationRequested: true }))).toBe("cancelling");
    expect(requestState(assigned("cancel_requested"))).toBe("cancelling");
    expect(requestState(request({ phase: "cancelled", cancellationRequested: true }))).toBe("cancelled");
    expect(requestState(request({ phase: "cancelled", cancellationRequested: true, attempt: attempt("cancelled") }))).toBe("cancelled");
    // The test was faster.
    expect(requestState(request({ phase: "completed", cancellationRequested: true, attempt: attempt("succeeded") }))).toBe("succeeded");
  });

  it("never gives an attempt without an end a good or a cancelled one", () => {
    expect(requestState(assigned("running", { executionUncertain: true }))).toBe("uncertain");
    expect(requestState(assigned("running", { executionUncertain: true, cancellationRequested: true }))).toBe("uncertain");
    // Another registration of the worker closed the request.
    for (const phase of ["completed", "cancelled"] as const) for (const left of ["uncertain", "running"] as const) expect(requestState(request({ phase, attempt: attempt(left) }))).toBe("uncertain");
    expect(requestState(request({ phase: "completed" }))).toBe("uncertain");
  });

  it("says when a requested cancellation still waits for the worker", () => {
    expect(awaitsConfirmation(assigned("running", { cancellationRequested: true }))).toBe(true);
    expect(awaitsConfirmation(assigned("running", { cancellationRequested: true, executionUncertain: true }))).toBe(true);
    expect(awaitsConfirmation(assigned("running"))).toBe(false);
    expect(awaitsConfirmation(request({ phase: "cancelled", cancellationRequested: true }))).toBe(false);
  });
});

describe("a cancellation", () => {
  it("is offered while it can change something, to whoever sent the request or is known to manage the workers", () => {
    for (const item of [request(), assigned("running"), assigned("running", { executionUncertain: true })]) expect([actionable(item), cancellable(item, false)]).toEqual([true, true]);
    for (const item of [request({ phase: "completed" }), request({ phase: "cancelled" }), assigned("running", { cancellationRequested: true })]) expect([actionable(item), cancellable(item, true)]).toEqual([false, false]);
    expect([cancellable(request({ own: false }), false), cancellable(request({ own: false }), true)]).toEqual([false, true]);
  });
});

describe("the details", () => {
  it("gives the reason of a test without a good end alone", () => {
    const ended = (phase: Attempt["phase"]) => request({ phase: "completed", attempt: attempt(phase, { errorCode: "test_failed" }) });
    expect(["failed", "uncertain", "succeeded"].map(phase => reasonOf(ended(phase as Attempt["phase"])))).toEqual(["test_failed", "test_failed", null]);
    expect(reasonOf(request({ phase: "completed", attempt: attempt("failed") }))).toBeNull();
  });

  it("dates a success by its end", () => {
    expect(endedAt(request({ attempt: attempt("succeeded", { finishedAt: END }) }))).toBe(END);
    expect(endedAt(request())).toBe(AT);
  });
});
