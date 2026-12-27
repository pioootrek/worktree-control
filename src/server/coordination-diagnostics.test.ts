import { describe, expect, it } from "vitest";
import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import { projectCoordinationDiagnostics } from "./coordination-diagnostics";

/**
 * The strict projection both D1c-3 read boundaries apply to a shared budget
 * reading: a fresh plain copy of exactly the contract's fields, or null.
 */

/** A complete reading in the shape `CoordinationBudget.diagnostics()` returns. */
const READING: McpCoordinationDiagnostics = {
  observedAt: "2026-12-20T12:00:00.000Z",
  slots: 4, limit: 64, ownerLimit: 32, largestOwnerSlots: 3,
  pending: 2, live: 2, unused: 1, draining: 0,
  oldestUnusedSeconds: 5, firstUseSeconds: 120,
  limiter: { trackedOwners: 2, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
  attempts: { admitted: 4, rateRefused: 1, ownerRefused: 0, globalRefused: 0 },
};
type Mutable = Record<string, unknown> & { limiter: Record<string, unknown>; attempts: Record<string, unknown> };
/** A deep copy of {@link READING} changed by `change`. */
const variant = (change: (reading: Mutable) => void): unknown => {
  const reading = structuredClone(READING) as unknown as Mutable;
  change(reading);
  return reading;
};

describe("projectCoordinationDiagnostics", () => {
  it("returns a fresh plain copy of a complete reading, sharing no object with it", () => {
    const source = structuredClone(READING);
    const projected = projectCoordinationDiagnostics(source)!;
    expect(projected).toEqual(READING);
    expect(projected).not.toBe(source);
    expect(projected.limiter).not.toBe(source.limiter);
    expect(projected.attempts).not.toBe(source.attempts);
    for (const value of [projected, projected.limiter, projected.attempts]) expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    source.slots = 99; source.limiter.trackedOwners = 99; source.attempts.admitted = 99;
    expect(projected).toEqual(READING);
    expect(JSON.parse(JSON.stringify(projected))).toEqual(READING);
  });

  it("keeps honest readings above the configured bounds and any configured bounds, without assuming defaults", () => {
    // After a clock rollback or a restart over stored rows the pool can read above its bounds.
    const above = variant(r => Object.assign(r, { slots: 70, pending: 0, live: 70, unused: 1, largestOwnerSlots: 40, oldestUnusedSeconds: 9_000 }));
    expect(projectCoordinationDiagnostics(above)).toMatchObject({ slots: 70, limit: 64, largestOwnerSlots: 40, ownerLimit: 32, oldestUnusedSeconds: 9_000 });
    const configured = variant(r => {
      Object.assign(r, { limit: 3, ownerLimit: 1, firstUseSeconds: 1 });
      Object.assign(r.limiter, { trackedOwners: 1, maxOwners: 1, ownerBurst: 1, ownerRefillMs: 1, globalBurst: 1, globalRefillMs: 1 });
    });
    expect(projectCoordinationDiagnostics(configured)).toMatchObject({ limit: 3, ownerLimit: 1, firstUseSeconds: 1, limiter: { maxOwners: 1, trackedOwners: 1 } });
  });

  it("distinguishes an empty pool, a zero age and no unused binding", () => {
    const empty = variant(r => Object.assign(r, { slots: 0, largestOwnerSlots: 0, pending: 0, live: 0, unused: 0, draining: 0, oldestUnusedSeconds: null }));
    expect(projectCoordinationDiagnostics(empty)).toMatchObject({ slots: 0, largestOwnerSlots: 0, unused: 0, oldestUnusedSeconds: null });
    expect(projectCoordinationDiagnostics(variant(r => { r.oldestUnusedSeconds = 0; }))).toMatchObject({ unused: 1, oldestUnusedSeconds: 0 });
    // Negative zero is a count of zero, as JSON would carry it.
    const zero = projectCoordinationDiagnostics(variant(r => { r.draining = -0; r.attempts.globalRefused = -0; }))!;
    expect(Object.is(zero.draining, 0) && Object.is(zero.attempts.globalRefused, 0)).toBe(true);
    // A null-prototype reading is a plain reading; the copy has the ordinary prototype.
    const bare = Object.assign(Object.create(null) as object, structuredClone(READING));
    expect(Object.getPrototypeOf(projectCoordinationDiagnostics(bare))).toBe(Object.prototype);
  });

  const malformed: Array<[string, () => unknown]> = [
    ["a primitive", () => 7], ["a string", () => "reading"], ["undefined", () => undefined], ["null", () => null], ["an array", () => [READING]],
    ["an extra identifier", () => variant(r => { r.credentialId = "credential-sentinel"; })],
    ["an extra limiter field", () => variant(r => { r.limiter.accountId = "account-sentinel"; })],
    ["an extra attempts field", () => variant(r => { r.attempts.sessionId = "session-sentinel"; })],
    ["a toJSON key", () => variant(r => { r.toJSON = () => ({ sentinel: "tojson-sentinel" }); })],
    ["the count of a retired holder", () => variant(r => { r.legacy = 0; })],
    ["a symbol key", () => variant(r => { r[Symbol("sentinel") as unknown as string] = 1; })],
    ["a missing field", () => variant(r => { delete r.draining; })],
    ["a missing nested field", () => variant(r => { delete r.limiter.globalRefillMs; })],
    ["a non-enumerable field", () => { const r = variant(() => {}) as object; Object.defineProperty(r, "slots", { value: 4, enumerable: false }); return r; }],
    ["a class instance", () => Object.assign(new (class Reading {})(), structuredClone(READING))],
    ["an inheriting object", () => Object.assign(Object.create({ inherited: true }) as object, structuredClone(READING))],
    ["a Date instant", () => variant(r => { r.observedAt = new Date(READING.observedAt); })],
    ["an instant without milliseconds", () => variant(r => { r.observedAt = "2026-12-20T12:00:00Z"; })],
    ["an instant with an offset", () => variant(r => { r.observedAt = "2026-12-20T13:00:00.000+01:00"; })],
    ["a rolled-over calendar date", () => variant(r => { r.observedAt = "2026-02-30T12:00:00.000Z"; })],
    ["an epoch number instant", () => variant(r => { r.observedAt = Date.parse(READING.observedAt); })],
    ["a negative count", () => variant(r => { r.draining = -1; r.slots = 3; })],
    ["a fractional count", () => variant(r => { r.pending = 1.5; r.slots = 3.5; })],
    ["a numeric string count", () => variant(r => { r.pending = "2"; })],
    ["a NaN count", () => variant(r => { r.attempts.admitted = Number.NaN; })],
    ["an unsafe count", () => variant(r => { r.attempts.rateRefused = 2 ** 53; })],
    ["an infinite count", () => variant(r => { r.limiter.trackedOwners = Number.POSITIVE_INFINITY; })],
    ["a bigint count", () => variant(r => { r.attempts.ownerRefused = 0n; })],
    ["a zero limit", () => variant(r => { r.limit = 0; })],
    ["a negative owner limit", () => variant(r => { r.ownerLimit = -32; })],
    ["a zero first-use deadline", () => variant(r => { r.firstUseSeconds = 0; })],
    ["a zero refill interval", () => variant(r => { r.limiter.ownerRefillMs = 0; })],
    ["a fractional burst", () => variant(r => { r.limiter.globalBurst = 1.5; })],
    ["a negative age", () => variant(r => { r.oldestUnusedSeconds = -1; })],
    ["a fractional age", () => variant(r => { r.oldestUnusedSeconds = 1.5; })],
    ["an undefined age", () => variant(r => { r.oldestUnusedSeconds = undefined; })],
    ["slots above their sum", () => variant(r => { r.slots = 5; })],
    ["slots below their sum", () => variant(r => { r.slots = 3; r.largestOwnerSlots = 3; })],
    ["a busiest owner above all slots", () => variant(r => { r.largestOwnerSlots = 5; })],
    ["slots without a busiest owner", () => variant(r => { r.largestOwnerSlots = 0; })],
    ["a busiest owner without slots", () => variant(r => Object.assign(r, { slots: 0, pending: 0, live: 0, unused: 0, oldestUnusedSeconds: null, largestOwnerSlots: 1 }))],
    ["more unused than live", () => variant(r => { r.unused = 3; })],
    ["an age without an unused binding", () => variant(r => { r.unused = 0; })],
    ["an unused binding without an age", () => variant(r => { r.oldestUnusedSeconds = null; })],
    ["more tracked owners than retained", () => variant(r => { r.limiter.trackedOwners = 257; })],
    ["a null limiter", () => variant(r => { r.limiter = null as never; })],
    ["an array of attempts", () => variant(r => { r.attempts = [4, 1, 0, 0] as never; })],
    ["a string limiter", () => variant(r => { r.limiter = "limiter" as never; })],
    ["a proxy whose keys throw", () => new Proxy(structuredClone(READING), { ownKeys: () => { throw new Error("keys-sentinel"); } })],
    ["a revoked proxy", () => { const { proxy, revoke } = Proxy.revocable(structuredClone(READING), {}); revoke(); return proxy; }],
    ["a resolved promise", () => Promise.resolve(structuredClone(READING))],
  ];

  it.each(malformed)("answers null for %s", (_, value) => {
    expect(projectCoordinationDiagnostics(value())).toBeNull();
  });

  it("rejects an accessor without invoking it, throwing or not", () => {
    let reads = 0;
    const counted = variant(() => {}) as object;
    Object.defineProperty(counted, "slots", { enumerable: true, get: () => { reads += 1; return 4; } });
    const throwing = variant(() => {}) as Mutable;
    Object.defineProperty(throwing.limiter, "maxOwners", { enumerable: true, get: () => { reads += 1; throw new Error("getter-sentinel"); } });
    expect(projectCoordinationDiagnostics(counted)).toBeNull();
    expect(projectCoordinationDiagnostics(throwing)).toBeNull();
    expect(reads).toBe(0);
  });

  it("handles an asynchronous answer's rejection and answers null", async () => {
    const rejected = Promise.reject(new Error("asynchronous-sentinel"));
    expect(projectCoordinationDiagnostics(rejected)).toBeNull();
    // The rejection was handled: awaiting a turn reports no unhandled rejection to the runner.
    await new Promise(resolve => setTimeout(resolve, 0));
    // A non-native thenable is not called.
    let called = 0;
    expect(projectCoordinationDiagnostics({ then: () => { called += 1; } })).toBeNull();
    await Promise.resolve();
    expect(called).toBe(0);
  });
});
