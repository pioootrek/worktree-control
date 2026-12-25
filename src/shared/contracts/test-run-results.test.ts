import { describe, expect, it } from "vitest";
import type { TestRunOperationId } from "./test-run-operations";
import { decodeTestRunResult, type TestRunCompactStatus, type TestRunFullStatus, type TestRunResult } from "./test-run-results";

const runId = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21";
const base = {
  runId, registrationId: "reg-1", worktreePath: "/repo/main", presetId: "node:test", phase: "queued" as const,
  queuePosition: 1, queuedAt: "2026-12-20T10:00:00.000Z", startedAt: null, finishedAt: null,
  exitCode: null, errorCode: null, releaseSafe: false, cursor: "t1.abc",
};
const full: TestRunFullStatus = {
  view: "full", ...base, signal: null,
  source: {
    queuedHead: "abcdef1", preflightHead: null, finishHead: null, attribution: "pending",
    queueComparison: "unknown", executionComparison: "unknown", processOutcome: null, reasonCodes: [],
  },
};
const compact: TestRunCompactStatus = { view: "compact", ...base, source: { attribution: "pending", processOutcome: null } };
const queue = { limit: 2, shortRunSlot: false, running: 1, shortRunning: 0, queued: 0, available: 1, admissionAvailable: true };
const inspect: TestRunResult<"test_run.admin_inspect"> = {
  runId, registrationId: "reg-1", found: true,
  run: {
    runId, worktreePath: "/repo/main", worktreeHead: "abcdef1", presetId: "node:test", presetName: "test", phase: "queued",
    queuedAt: base.queuedAt, startedAt: null, finishedAt: null, exitCode: null, signal: null, telemetry: null,
    source: { attribution: "pending", processOutcome: null, reasonCodes: [] },
  },
  ownership: {
    processGroup: "not_owned", stopping: false, preparing: false, preparationActive: false, preparationCleanupUnconfirmed: false,
    finalizing: false, queueClosed: false, admissionBlockReason: null,
  },
  durableRecord: { write: "committed", phase: "queued", cleanup: "unknown", finalizedAt: null },
  resolution: { state: "pending", reason: "queued", nextStep: "Stop it through the controller.", stopEffect: "cancel" },
};

const fixtures: Partial<{ [N in TestRunOperationId]: TestRunResult<N> }> = {
  "test_run.enqueue": full,
  "test_run.read": compact,
  "test_run.cancel": full,
  "test_run.logs": { lines: ["one", "two"], truncated: false },
  "test_run.wait": { changed: true, status: compact },
  "test_run.lookup_intent": { outcome: "found", status: full },
  "test_run.admin_inspect": inspect,
  "test_run.admin_stop": {
    requestId: "request-1", runId, registrationId: "reg-1", action: "cancel", outcome: "pending", reason: "stop_in_progress",
    nextStep: "Cleanup is in progress.", waitedMs: 120, before: { phase: "queued", cleanup: null }, after: null, durableRecord: null,
  },
  "test_queue.read": queue,
  "test_queue.set": queue,
};

const refused = (id: TestRunOperationId, raw: unknown) =>
  expect(() => decodeTestRunResult(id, raw), id).toThrowError(/^malformed_result$/);

describe("test-run release DTOs", () => {
  it("returns a fresh copy of each closed result and refuses any added field", () => {
    for (const [id, result] of Object.entries(fixtures) as [TestRunOperationId, object][]) {
      const decoded = decodeTestRunResult(id, result);
      expect(decoded, id).toStrictEqual(result);
      expect(decoded).not.toBe(result);
      for (const extra of [{ projectId: "p" }, { actor: "agent:mcp:x" }, { logs: [] }, { command: "pnpm" }, { environment: {} }]) {
        refused(id, { ...result, ...extra });
      }
    }
  });

  it("keeps the views and the lookup outcomes apart", () => {
    refused("test_run.read", { ...compact, signal: null });
    refused("test_run.read", { ...full, view: "compact" });
    refused("test_run.wait", { changed: false, status: full });
    refused("test_run.enqueue", compact);
    refused("test_run.lookup_intent", { outcome: "unavailable", releaseSafe: true });
    refused("test_run.lookup_intent", { outcome: "ambiguous", releaseSafe: false, status: full });
    refused("test_run.lookup_intent", { outcome: "found", releaseSafe: false });
    expect(decodeTestRunResult("test_run.lookup_intent", { outcome: "ambiguous", releaseSafe: false }))
      .toStrictEqual({ outcome: "ambiguous", releaseSafe: false });
  });

  it("admits gated inspection groups only in their bounded shapes", () => {
    const gated = { ...inspect, run: { ...inspect.run!, requesterKind: "agent", command: { executable: "pnpm", args: ["test"], cwd: "/repo/main" }, error: null } };
    expect(decodeTestRunResult("test_run.admin_inspect", gated)).toStrictEqual(gated);
    refused("test_run.admin_inspect", { ...inspect, run: { ...inspect.run!, requesterKind: "agent:mcp:session" } });
    refused("test_run.admin_inspect", { ...inspect, run: { ...inspect.run!, actor: "agent:mcp:session" } });
    refused("test_run.admin_inspect", { ...inspect, run: { ...inspect.run!, command: { executable: "pnpm", args: [], cwd: "/repo", env: {} } } });
    refused("test_run.admin_inspect", { ...inspect, run: null });
    refused("test_run.admin_inspect", { ...inspect, ownership: { ...inspect.ownership!, admissionBlockReason: "Free text" } });
  });

  it("bounds counts, codes and text", () => {
    refused("test_queue.read", { ...queue, limit: 17 });
    refused("test_queue.read", { ...queue, running: -1 });
    refused("test_queue.read", { ...queue, shortRunSlot: undefined });
    refused("test_queue.read", { ...queue, shortRunning: -1 });
    refused("test_queue.read", { ...queue, admissionAvailable: undefined });
    refused("test_run.logs", { lines: ["x"] });
    refused("test_run.logs", { lines: Array.from({ length: 201 }, () => "x"), truncated: true });
    refused("test_run.logs", { lines: ["x".repeat(4001)], truncated: true });
    refused("test_run.logs", { lines: Array.from({ length: 5 }, () => "x".repeat(4000)), truncated: true });
    refused("test_run.read", { ...full, source: { ...full.source, reasonCodes: ["Free Text"] } });
    refused("test_run.read", { ...full, worktreePath: "relative" });
    refused("test_run.read", { ...full, queuedAt: "yesterday" });
  });

  it("reads own data properties only", () => {
    let called = false;
    const getter = Object.defineProperty({ ...queue }, "limit", { enumerable: true, get: () => { called = true; return 2; } });
    refused("test_queue.read", getter);
    refused("test_queue.read", Object.assign(Object.create({ inherited: true }), queue));
    refused("nope" as TestRunOperationId, queue);
    expect(called).toBe(false);
  });
});
