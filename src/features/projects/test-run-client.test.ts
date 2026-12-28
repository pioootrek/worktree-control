import { afterEach, describe, expect, it, vi } from "vitest";

import { pilotSummary } from "@/features/telemetry/telemetry-fixtures.test-support";
import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { isDashboardTestRunMutationId, isDashboardTestRunOperationId, isKeyedTestRunMutation, testRunOperation } from "./project-reads-client";

// The dashboard's test-run operations (D3-7) on `/api/operations/<id>`: keys, binding and the checked answer.
const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const installation: OperationCredential = { kind: "installation", token: INSTALLATION_TOKEN };
const RUN = "7e570000-0000-4000-8000-000000000001";
const OTHER_RUN = "7e570000-0000-4000-8000-000000000002";
const WINDOW = { registrationId: "web", from: "2026-11-23T16:30:45.000Z", to: "2026-12-23T16:30:45.000Z" };

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const refusal = (category: string, status: number, reason: string, retry = "none", effect: string | null = null) =>
  json(status, { error: { category, status, reason, retry, effect } });
function stub(handler: (body: Record<string, unknown>, init: RequestInit, index: number) => Response) {
  let index = 0;
  const fetch = vi.fn((_path: string, init: RequestInit) => Promise.resolve(handler(JSON.parse(String(init.body)) as Record<string, unknown>, init, index++)));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const sent = (fetch: ReturnType<typeof stub>, index = 0) => {
  const [path, init] = fetch.mock.calls[index]!;
  return { path, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) as unknown };
};
const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
};
afterEach(() => vi.unstubAllGlobals());

const status = (patch: Record<string, unknown> = {}) => ({
  view: "full", runId: RUN, registrationId: "web", worktreePath: "/fixture/web", presetId: "node:test", phase: "queued", queuePosition: 1,
  queuedAt: "2026-12-23T16:30:45.000Z", startedAt: null, finishedAt: null, exitCode: null, errorCode: null, releaseSafe: false, cursor: "c1", signal: null,
  source: { queuedHead: "abcdef1", preflightHead: null, finishHead: null, attribution: "pending", queueComparison: "unknown", executionComparison: "unknown", processOutcome: null, reasonCodes: [] },
  ...patch,
});
const coverage = {
  records: 1, bytes: 1400, evicted: 0, lastPrunedAt: null, oldestQueuedAt: null, newestQueuedAt: null,
  policy: { maxAgeMs: 1, perProjectRecords: 1, perProjectBytes: 1, globalRecords: 1, globalBytes: 1, maxRecordBytes: 1, pruneBatch: 1 },
  maintenancePending: false, historicalCompleteness: "not_guaranteed",
};
const history = (registrationId: string, filter = WINDOW) => ({
  items: [{ summary: pilotSummary({ runId: RUN, registrationId }), detailAvailable: true }], nextCursor: null, order: "queuedAt_desc_runId_desc",
  selection: { filter, scanned: 1, scanLimit: 1000, scanLimitReached: false, consistency: "live_keyset_not_snapshot" }, coverage,
});

describe("test-run operation names", () => {
  it("knows the dashboard's eleven operations and keys the enqueue, the cancellation and the administrative stop", () => {
    for (const name of ["test_run.enqueue", "test_run.cancel", "test_run.admin_stop", "test_queue.set", "test_run.read", "test_run.logs", "test_run.summary", "test_run.history_list", "test_run.metrics", "test_run.compare", "test_queue.read"]) {
      expect(isDashboardTestRunOperationId(name)).toBe(true);
    }
    for (const name of ["test_run.wait", "test_run.lookup_intent", "test_run.admin_inspect", "toString", "__proto__", 1, null]) {
      expect(isDashboardTestRunOperationId(name)).toBe(false);
    }
    expect(isDashboardTestRunMutationId("test_queue.set")).toBe(true);
    expect(isDashboardTestRunMutationId("test_run.read")).toBe(false);
    expect(isKeyedTestRunMutation("test_run.enqueue")).toBe(true);
    expect(isKeyedTestRunMutation("test_run.cancel")).toBe(true);
    expect(isKeyedTestRunMutation("test_run.admin_stop")).toBe(true);
    expect(isKeyedTestRunMutation("test_queue.set")).toBe(false);
  });
});

describe("testRunOperation", () => {
  it("never sends an enqueue or a cancellation without the tab's coordination handle", async () => {
    const fetch = stub(() => json(200, status()));
    for (const [operation, input] of [
      ["test_run.enqueue", { registrationId: "web", worktreePath: "/fixture/web", presetId: "node:test" }],
      ["test_run.cancel", { runId: RUN }],
    ] as const) {
      expect((await failureOf(testRunOperation(installation, operation, input, { idempotencyKey: "k1" }))).reason).toBe("coordination_required");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends the queue limit once, without a key, and refuses one", async () => {
    expect((await failureOf(testRunOperation(installation, "test_queue.set", { limit: 2 }, { idempotencyKey: "k1" }))).reason).toBe("invalid_idempotency_key");
    const fetch = stub(() => json(200, { limit: 2, shortRunSlot: false, running: 0, shortRunning: 0, queued: 0, available: 2, admissionAvailable: true }));
    expect(await testRunOperation(installation, "test_queue.set", { limit: 2 })).toEqual({ limit: 2, shortRunSlot: false, running: 0, shortRunning: 0, queued: 0, available: 2, admissionAvailable: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    const call = sent(fetch);
    expect(call.path).toBe("/api/operations/test_queue.set");
    expect(call.headers.get("idempotency-key")).toBeNull();
    expect(call.body).toEqual({ limit: 2 });
  });

  it("never repeats a queue limit whose answer was lost, and reports its effect as unknown", async () => {
    const fetch = stub(() => json(200, { limit: 2 }));
    const error = await failureOf(testRunOperation(installation, "test_queue.set", { limit: 2 }));
    expect(error.reason).toBe("malformed_response");
    expect(error.effect).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reads a status alone, with no key, and refuses a key, an input outside the contract or an unknown operation without a request", async () => {
    const fetch = stub(() => json(200, status()));
    expect(await testRunOperation(installation, "test_run.read", { runId: RUN })).toMatchObject({ runId: RUN, view: "full" });
    expect(sent(fetch).body).toEqual({ runId: RUN });
    expect(sent(fetch).headers.get("idempotency-key")).toBeNull();
    expect((await failureOf(testRunOperation(installation, "test_run.read", { runId: RUN }, { idempotencyKey: "k1" }))).reason).toBe("invalid_idempotency_key");
    expect((await failureOf(testRunOperation(installation, "test_run.read", { runId: "run-1" }))).reason).toBe("invalid_input");
    expect((await failureOf(testRunOperation(installation, "test_run.logs", { runId: RUN, limit: 201 }))).reason).toBe("invalid_input");
    expect((await failureOf(testRunOperation(installation, "test_run.read", { runId: RUN, idempotencyKey: "k1" }))).reason).toBe("invalid_input");
    expect((await failureOf(testRunOperation(installation, "test_run.admin_inspect" as never, { runId: RUN }))).reason).toBe("unknown_operation");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("sends an administrative stop with its key and without a binding, and accepts only the answer naming that key", async () => {
    const stopped = (requestId: string, runId = RUN) => ({
      requestId, runId, registrationId: "web", action: "cancel", outcome: "confirmed", reason: "finalized", nextStep: "Nothing remains.",
      waitedMs: 1200, before: { phase: "running", cleanup: "pending" }, after: { phase: "cancelled", cleanup: "confirmed" },
      durableRecord: { write: "committed", phase: "cancelled", cleanup: "confirmed", finalizedAt: "2026-12-23T16:30:46.000Z" },
    });
    let fetch = stub(() => json(200, stopped("k1")));
    const input = { runId: RUN, reason: "stuck run", waitMs: 10_000 };
    expect(await testRunOperation(installation, "test_run.admin_stop", input, { idempotencyKey: "k1" })).toMatchObject({ requestId: "k1", outcome: "confirmed" });
    const call = sent(fetch);
    expect(call.path).toBe("/api/operations/test_run.admin_stop");
    expect(call.headers.get("idempotency-key")).toBe("k1");
    expect(call.body).toEqual(input);
    // Another request's answer, or another run's, is not this stop's outcome; it was sent once and its effect is unknown.
    for (const answer of [stopped("k2"), stopped("k1", OTHER_RUN)]) {
      fetch = stub(() => json(200, answer));
      const error = await failureOf(testRunOperation(installation, "test_run.admin_stop", input, { idempotencyKey: "k1" }));
      expect(error.reason).toBe("mismatched_response");
      expect(error.effect).toBe("unknown");
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    // A reason outside the contract is refused before anything is sent.
    fetch = stub(() => json(200, stopped("k1")));
    expect((await failureOf(testRunOperation(installation, "test_run.admin_stop", { runId: RUN, reason: "no" }, { idempotencyKey: "k1" }))).reason).toBe("invalid_input");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an answer about another run, another registration or another worktree as mismatched", async () => {
    stub(() => json(200, status({ runId: OTHER_RUN })));
    expect((await failureOf(testRunOperation(installation, "test_run.read", { runId: RUN }))).reason).toBe("mismatched_response");
    stub(() => json(200, history("other")));
    expect((await failureOf(testRunOperation(installation, "test_run.history_list", WINDOW))).reason).toBe("mismatched_response");
    stub(() => json(200, history("web", { ...WINDOW, registrationId: "other" })));
    expect((await failureOf(testRunOperation(installation, "test_run.history_list", WINDOW))).reason).toBe("mismatched_response");
    stub(() => json(200, history("web")));
    expect((await testRunOperation(installation, "test_run.history_list", WINDOW)).items).toHaveLength(1);
  });

  it("delivers a refusal with its reason, for the session to explain, and never output in a status", async () => {
    stub(() => refusal("forbidden", 403, "permission_denied"));
    expect(await failureOf(testRunOperation(installation, "test_run.read", { runId: RUN }))).toMatchObject({ status: 403, reason: "permission_denied", effect: null });
    stub(() => refusal("forbidden", 403, "permission_denied", "none", "not_started"));
    expect(await failureOf(testRunOperation(installation, "test_queue.set", { limit: 2 }))).toMatchObject({ status: 403, reason: "permission_denied", effect: "not_started" });
    // A read has no effect to report.
    expect((await failureOf(testRunOperation(installation, "test_run.read", { runId: RUN }))).reason).toBe("malformed_error");
    // A status that carries output is not the safe DTO.
    stub(() => json(200, { ...status(), logs: ["secret"] }));
    expect((await failureOf(testRunOperation(installation, "test_run.read", { runId: RUN }))).reason).toBe("malformed_response");
  });
});
