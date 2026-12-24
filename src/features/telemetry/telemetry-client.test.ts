import { describe, expect, it, vi } from "vitest";
import { TestRunFailure, type TestRunSession } from "@/features/verification/test-run-session";
import { fetchTestComparison, fetchTestHistory, fetchTestMetrics, isAbort, latestRequestSlot, TelemetryRequestError } from "./telemetry-client";
import { DEFAULT_FILTERS, historyFilter } from "./telemetry-model";

const registrationId = "17493a1a-8027-4c7d-81c4-b307541ac845";
const filter = historyFilter(registrationId, { ...DEFAULT_FILTERS, worktreePath: "/home/x/win path" }, Date.parse("2026-10-19T20:00:00.000Z"));

function recorder(answer: (operation: string) => Promise<unknown> = async () => ({})) {
  const calls: Array<{ operation: string; input: object; signal: AbortSignal | undefined }> = [];
  const session = {
    owner: {},
    read: vi.fn((operation: string, input: object, signal?: AbortSignal) => { calls.push({ operation, input, signal }); return answer(operation); }),
    write: vi.fn(),
  } as unknown as TestRunSession;
  return { calls, session };
}

describe("telemetry client", () => {
  it("reads the registry's history, metrics and comparison of one registration through the session", async () => {
    const { calls, session } = recorder();
    const signal = new AbortController().signal;
    await fetchTestMetrics(session, filter, signal);
    await fetchTestHistory(session, filter, "cursor.sig", signal);
    await fetchTestHistory(session, filter, null, signal, 500);
    await fetchTestComparison(session, "2e5497e3-3228-47d5-b2a6-8363d6294bd6", "320af0b4-bf21-4857-99f1-4b3a2ef57933", signal);
    expect(calls.map((call) => call.operation)).toEqual(["test_run.metrics", "test_run.history_list", "test_run.history_list", "test_run.compare"]);
    expect(calls[0].input).toEqual(filter);
    expect(calls[0].input).not.toHaveProperty("limit");
    expect(calls[1].input).toEqual({ ...filter, limit: 25, cursor: "cursor.sig" });
    // The page size stays inside the contract's 50, and a first page sends no cursor.
    expect(calls[2].input).toEqual({ ...filter, limit: 50 });
    expect(calls[3].input).toEqual({ leftRunId: "2e5497e3-3228-47d5-b2a6-8363d6294bd6", rightRunId: "320af0b4-bf21-4857-99f1-4b3a2ef57933" });
    for (const call of calls) expect(call.signal).toBe(signal);
    expect(session.write).not.toHaveBeenCalled();
  });

  it("classifies a refusal of access as forbidden and any other failure as failed, with the session's fixed text", async () => {
    const denied = recorder(async () => { throw new TestRunFailure("No access.", true, "access", "forbidden"); });
    await expect(fetchTestMetrics(denied.session, filter, new AbortController().signal)).rejects.toMatchObject({ kind: "forbidden", message: "No access." });
    const busy = recorder(async () => { throw new TestRunFailure("Try again.", false, "busy"); });
    const error = await fetchTestHistory(busy.session, filter, null, new AbortController().signal).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(TelemetryRequestError);
    expect(error).toMatchObject({ kind: "failed", message: "Try again." });
  });

  it("never passes on a foreign error's text", async () => {
    const { session } = recorder(async () => { throw new Error("SQLITE_BUSY at /var/lib/secret"); });
    await expect(fetchTestMetrics(session, filter, new AbortController().signal)).rejects.toMatchObject({ kind: "failed", message: "" });
  });

  it("reports an aborted read as an abort, whatever the session threw", async () => {
    const controller = new AbortController();
    const { session } = recorder(async () => { controller.abort(); throw new TestRunFailure("Try again.", false, "failed"); });
    const error = await fetchTestComparison(session, "a", "b", controller.signal).catch((cause: unknown) => cause);
    expect(isAbort(error)).toBe(true);
  });
});

describe("latest request slot", () => {
  it("aborts a superseded request and rejects its late response", async () => {
    const slot = latestRequestSlot();
    const first = slot.begin();
    const second = slot.begin();
    expect(first.signal.aborted).toBe(true);
    expect(first.current()).toBe(false);
    expect(second.current()).toBe(true);
    slot.cancel();
    expect(second.signal.aborted).toBe(true);
    expect(second.current()).toBe(false);
  });

  it("accepts only the newest of out-of-order responses", async () => {
    const slot = latestRequestSlot();
    const accepted: string[] = [];
    const run = (label: string, delay: number) => {
      const request = slot.begin();
      return new Promise<void>((resolve) => setTimeout(() => { if (request.current()) accepted.push(label); resolve(); }, delay));
    };
    const slow = run("old filter", 20);
    const fast = run("new filter", 1);
    await Promise.all([slow, fast]);
    expect(accepted).toEqual(["new filter"]);
  });

  it("recognizes aborts", () => {
    expect(isAbort(new DOMException("stop", "AbortError"))).toBe(true);
    expect(isAbort(new Error("stop"))).toBe(false);
  });
});
