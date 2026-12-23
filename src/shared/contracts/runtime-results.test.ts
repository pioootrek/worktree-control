import { describe, expect, it } from "vitest";
import { runtimeMutationIds, type RuntimeMutationId } from "./runtime-operations";
import {
  parseRuntimeResult, runtimeMetricsSampleOf, runtimeResultKeys, runtimeResultOf, RuntimeResultError, RUNTIME_METRICS_HISTORY_MAX,
} from "./runtime-results";

const REG = "reg-a1", PATH = "/repo/a/.worktrees/one", AT = "2026-11-13T12:00:00.000Z";
const receipt = (action = "start", change: Record<string, unknown> = {}) => ({
  registrationId: REG, action, outcome: "completed", error: null, runtime: { phase: "running", worktreePath: PATH, startedAt: AT },
  occupiesCapacity: true, capacity: { enabled: true, limit: 4, used: 1, available: 3 }, ...change,
});
const sample = (change: Record<string, unknown> = {}) => ({
  status: "available", currentRssBytes: 1024, peakRssBytes: 2048, cpuPercent: 12.5, processCount: 3, sampledAt: AT, sampleAgeSeconds: 1.5,
  warningThresholdBytes: null, history: [{ sampledAt: AT, rssBytes: 1024 }], ...change,
});
const fault = (body: () => unknown): string | null => {
  try { body(); } catch (error) { return error instanceof RuntimeResultError ? error.reason : "other"; }
  return null;
};
const target = (id: RuntimeMutationId) => (id === "runtime.start" || id === "runtime.switch" ? { registrationId: REG, worktreePath: PATH } : { registrationId: REG });

describe("runtime operation results (D3-5)", () => {
  it("decodes each receipt with its own action into a fresh copy of exactly the receipt keys", () => {
    const actions: Record<RuntimeMutationId, string> = {
      "runtime.start": "start", "runtime.restart": "restart", "runtime.stop": "stop", "runtime.switch": "switch", "runtime.force_stop": "force_stop",
    };
    for (const id of runtimeMutationIds) {
      const value = receipt(actions[id]);
      const decoded = runtimeResultOf(id, value);
      expect(decoded, id).toEqual(value);
      expect(decoded).not.toBe(value);
      expect(Object.keys(decoded)).toEqual([...runtimeResultKeys[id]]);
      // Another operation's action is refused.
      expect(fault(() => runtimeResultOf(id, receipt(id === "runtime.start" ? "stop" : "start"))), id).toBe("malformed_result");
    }
    const failed = receipt("stop", { outcome: "failed", error: { code: "cleanup_unconfirmed" }, runtime: { phase: "failed", worktreePath: null, startedAt: null } });
    expect(runtimeResultOf("runtime.stop", failed)).toEqual(failed);
  });

  it("never carries a claim, a holder, a slot version, a pid or a free-form error, and refuses a malformed field", () => {
    for (const extra of ["claim", "claimId", "slotVersion", "holder", "pid", "logs", "command", "stopped", "spawned"]) {
      expect(fault(() => runtimeResultOf("runtime.start", receipt("start", { [extra]: null }))), extra).toBe("malformed_result");
    }
    for (const change of [
      { outcome: "done" }, { outcome: "failed" }, { outcome: "failed", error: { code: "Bad Code" } }, { outcome: "failed", error: { code: "x", detail: "y" } },
      { error: { code: "cleanup_unconfirmed" } }, { runtime: { phase: "paused", worktreePath: PATH, startedAt: AT } },
      { runtime: { phase: "running", worktreePath: "relative", startedAt: AT } }, { runtime: { phase: "running", worktreePath: PATH, startedAt: "2026-11-13" } },
      { runtime: { phase: "running", worktreePath: PATH } }, { occupiesCapacity: "yes" }, { capacity: { enabled: true, limit: -1, used: 1, available: 3 } },
      { capacity: { enabled: true, limit: 4, used: 1.5, available: 3 } }, { registrationId: "bad id" },
    ]) {
      expect(fault(() => runtimeResultOf("runtime.start", receipt("start", change))), JSON.stringify(change)).toBe("malformed_result");
    }
    const accessor = Object.defineProperty(receipt("start"), "outcome", { get: () => "completed", enumerable: true });
    expect(fault(() => runtimeResultOf("runtime.start", accessor))).toBe("malformed_result");
    expect(fault(() => runtimeResultOf("runtime.start", Object.assign(Object.create({ extra: 1 }) as object, receipt("start"))))).toBe("malformed_result");
    expect(fault(() => runtimeResultOf("runtime.launch" as never, receipt("start")))).toBe("malformed_result");
  });

  it("requires agreement with the request: the requested registration, else mismatched_result", () => {
    for (const id of runtimeMutationIds) {
      const action = id.slice("runtime.".length);
      expect(parseRuntimeResult(id, target(id) as never, receipt(action)), id).toEqual(receipt(action));
      expect(fault(() => parseRuntimeResult(id, { ...target(id), registrationId: "reg-a2" } as never, receipt(action))), id).toBe("mismatched_result");
    }
    // An input that does not parse is the input contract's plain error, before the value is looked at.
    expect(fault(() => parseRuntimeResult("runtime.start", { registrationId: REG } as never, receipt("start")))).toBe("other");
  });

  it("decodes a metrics page: unique registrations, bounded history and items, a safe cursor", () => {
    const page = { items: [{ registrationId: REG, resources: sample() }, { registrationId: "reg-a2", resources: sample({ status: "idle", history: [] }) }], nextCursor: "c1" };
    expect(runtimeResultOf("runtime.metrics", page)).toEqual(page);
    expect(parseRuntimeResult("runtime.metrics", {} as never, page)).toEqual(page);
    expect(runtimeMetricsSampleOf(sample())).toEqual(sample());
    const history = Array.from({ length: RUNTIME_METRICS_HISTORY_MAX + 1 }, () => ({ sampledAt: AT, rssBytes: 1 }));
    for (const value of [
      { items: [page.items[0], page.items[0]], nextCursor: null }, { items: page.items, nextCursor: "" }, { items: page.items, nextCursor: "a\u0000" },
      { items: page.items }, { items: [{ registrationId: REG, resources: sample({ history }) }], nextCursor: null },
      { items: [{ registrationId: REG, resources: sample({ status: "busy" }) }], nextCursor: null },
      { items: [{ registrationId: REG, resources: sample({ cpuPercent: -1 }) }], nextCursor: null },
      { items: [{ registrationId: REG, resources: sample({ pid: 1 }) }], nextCursor: null },
      { items: Array.from({ length: 101 }, (_, index) => ({ registrationId: `reg-${index}`, resources: sample() })), nextCursor: null },
    ]) {
      expect(fault(() => runtimeResultOf("runtime.metrics", value)), JSON.stringify(value).slice(0, 80)).toBe("malformed_result");
    }
    expect(fault(() => runtimeMetricsSampleOf({ ...sample(), extra: 1 }))).toBe("malformed_result");
  });

  it("carries only its fault, never the value", () => {
    const error = new RuntimeResultError("malformed_result");
    expect(error).toBeInstanceOf(Error);
    expect({ name: error.name, message: error.message, reason: error.reason }).toEqual({ name: "RuntimeResultError", message: "malformed_result", reason: "malformed_result" });
    try { runtimeResultOf("runtime.start", receipt("start", { registrationId: "secret value" })); } catch (thrown) {
      expect(JSON.stringify(thrown)).not.toContain("secret");
      expect(String(thrown)).not.toContain("secret");
    }
  });
});
