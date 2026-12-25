import { describe, expect, it } from "vitest";
import {
  TEST_RUN_INVALID_INPUT, isTestRunOperationId, parseTestRunInput, testRunMutationIds, testRunOperationIds,
  type TestRunInput, type TestRunOperationId,
} from "./test-run-operations";

const runId = "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21";
const otherRunId = "0d5e7a7c-5e8b-4b9e-8f3a-2b7c6d5e4f30";
const registrationId = "reg-1";
const window = { registrationId, from: "2026-12-01T00:00:00.000Z", to: "2026-12-20T00:00:00.000Z" };

const minimal = {
  "test_run.enqueue": { registrationId, worktreePath: "/repo/main", presetId: "node:test" },
  "test_run.read": { runId },
  "test_run.logs": { runId },
  "test_run.cancel": { runId },
  "test_run.wait": { runId, cursor: "never-issued" },
  "test_run.history_list": window,
  "test_run.summary": { runId },
  "test_run.metrics": window,
  "test_run.compare": { leftRunId: runId, rightRunId: otherRunId },
  "test_run.lookup_intent": { registrationId, worktreePath: "/repo/main", presetId: "node:test", originalKey: "retry-1" },
  "test_run.admin_inspect": { runId },
  "test_run.admin_stop": { runId, reason: "stuck run" },
  "test_queue.read": {},
  "test_queue.set": { limit: 2 },
} satisfies Record<TestRunOperationId, unknown>;

function refused(id: TestRunOperationId, raw: unknown, label = JSON.stringify(raw)) {
  expect(() => parseTestRunInput(id, raw), `${id} ${label}`).toThrowError(new RegExp(`^${TEST_RUN_INVALID_INPUT}$`));
}

describe("test-run operation inputs", () => {
  it("lists fourteen operations, four of them mutations", () => {
    expect(testRunOperationIds).toStrictEqual(Object.keys(minimal));
    expect(testRunMutationIds).toStrictEqual(["test_run.enqueue", "test_run.cancel", "test_run.admin_stop", "test_queue.set"]);
    expect(isTestRunOperationId("test_preset.list")).toBe(false);
    expect(isTestRunOperationId("toString")).toBe(false);
  });

  it("applies defaults and returns fresh plain data", () => {
    const raw = { runId };
    const read = parseTestRunInput("test_run.read", raw);
    expect(read).toStrictEqual({ runId, compact: false });
    expect(read).not.toBe(raw);
    expect(parseTestRunInput("test_run.logs", { runId })).toStrictEqual({ runId, limit: 40 });
    expect(parseTestRunInput("test_run.wait", { runId, cursor: "c" })).toStrictEqual({ runId, cursor: "c", timeoutMs: 10_000 });
    expect(parseTestRunInput("test_run.history_list", window)).toStrictEqual({ ...window, limit: 50 });
    expect(parseTestRunInput("test_run.admin_stop", { runId, reason: "  stuck run " }))
      .toStrictEqual({ runId, reason: "stuck run", waitMs: 30_000 } satisfies TestRunInput<"test_run.admin_stop">);
    const enqueue = parseTestRunInput("test_run.enqueue", {
      ...minimal["test_run.enqueue"], args: ["--grep", "x"], expectedMappingVersion: 3, reservationId: otherRunId,
    });
    expect(enqueue).toStrictEqual({ ...minimal["test_run.enqueue"], args: ["--grep", "x"], expectedMappingVersion: 3, reservationId: otherRunId });
  });

  it("accepts every minimal input and refuses unknown, legacy and identity fields", () => {
    for (const id of testRunOperationIds) {
      const input = minimal[id];
      expect(() => parseTestRunInput(id, input), id).not.toThrow();
      for (const extra of [
        { projectId: "11111111-1111-4111-8111-111111111111" }, { idempotencyKey: "k" }, { responseMode: "full" },
        { owner: "agent:mcp:x" }, { sessionId: "s" }, { claimId: "c" }, { token: "t" }, { force: true },
      ]) refused(id, { ...input, ...extra });
    }
    refused("test_run.read", null);
    refused("test_run.read", [runId]);
    refused("nope" as TestRunOperationId, {});
  });

  it("checks bounds and grammars", () => {
    refused("test_run.read", { runId: "run-1" });
    refused("test_run.enqueue", { ...minimal["test_run.enqueue"], worktreePath: "relative" });
    refused("test_run.enqueue", { ...minimal["test_run.enqueue"], presetId: "make:test" });
    refused("test_run.enqueue", { ...minimal["test_run.enqueue"], args: [] });
    refused("test_run.enqueue", { ...minimal["test_run.enqueue"], args: [""] });
    refused("test_run.enqueue", { ...minimal["test_run.enqueue"], args: ["x".repeat(257)] });
    refused("test_run.enqueue", { ...minimal["test_run.enqueue"], args: Array.from({ length: 33 }, () => "x") });
    refused("test_run.enqueue", { ...minimal["test_run.enqueue"], expectedMappingVersion: 0 });
    refused("test_run.logs", { runId, limit: 201 });
    refused("test_run.wait", { runId, cursor: "" });
    refused("test_run.wait", { runId, cursor: "a\u0007b" });
    refused("test_run.wait", { runId, cursor: "c", timeoutMs: 20_001 });
    refused("test_run.history_list", { ...window, limit: 51 });
    refused("test_run.history_list", { ...window, active: false });
    refused("test_run.metrics", { ...window, active: true });
    refused("test_run.history_list", { ...window, to: "2026-11-01T00:00:00.000Z" });
    refused("test_run.metrics", { ...window, from: "2026-10-01T00:00:00.000Z" });
    refused("test_run.metrics", { ...window, from: "2026-12-01" });
    refused("test_run.lookup_intent", { ...minimal["test_run.lookup_intent"], originalKey: "has space" });
    refused("test_run.lookup_intent", { ...minimal["test_run.lookup_intent"], originalKey: "k".repeat(129) });
    refused("test_run.admin_stop", { runId, reason: "no" });
    refused("test_run.admin_stop", { runId, reason: "line\nbreak" });
    refused("test_run.admin_stop", { runId, reason: "stuck run", waitMs: 120_001 });
    refused("test_queue.set", { limit: 0 });
    refused("test_queue.set", { limit: 17 });
    for (const shortRunSlot of ["yes", 1, null]) refused("test_queue.set", { limit: 1, shortRunSlot });
    refused("test_queue.set", { shortRunSlot: true });
    expect(parseTestRunInput("test_queue.set", { limit: 1, shortRunSlot: false })).toStrictEqual({ limit: 1, shortRunSlot: false });
  });

  it("reads only own data properties and never runs caller code", () => {
    let called = false;
    const getter = Object.defineProperty({}, "runId", { enumerable: true, get: () => { called = true; return runId; } });
    // Each names itself: serializing it for the message would run the caller's code.
    refused("test_run.read", getter, "getter");
    refused("test_run.read", Object.create({ runId }), "inherited");
    refused("test_run.read", new Proxy({ runId }, { ownKeys: () => { throw new Error("secret"); } }), "proxy");
    expect(called).toBe(false);
  });
});
