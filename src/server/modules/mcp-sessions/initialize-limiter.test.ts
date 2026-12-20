import { describe, expect, it } from "vitest";

import { defaultMcpInitializeLimits, McpInitializeLimiter, type McpInitializeDecision } from "./initialize-limiter";

const START = Date.parse("2026-10-07T12:00:00.000Z");
const ALLOWED: McpInitializeDecision = { allowed: true };
const denied = (retryAfterSeconds: number): McpInitializeDecision => ({ allowed: false, retryAfterSeconds });

/** Take `count` attempts at one instant and return how many were admitted. */
function burst(limiter: McpInitializeLimiter, owner: string | null, now: number, count: number): number {
  let admitted = 0;
  for (let index = 0; index < count; index += 1) if (limiter.take(owner, now).allowed) admitted += 1;
  return admitted;
}

describe("MCP initialize limiter", () => {
  it("uses the proposed defaults", () => {
    expect(defaultMcpInitializeLimits).toEqual({
      owner: { burst: 8, refillMs: 10_000 }, global: { burst: 16, refillMs: 5_000 }, maxOwners: 256,
    });
    expect(new McpInitializeLimiter().diagnostics()).toEqual({ trackedOwners: 0, maxOwners: 256 });
  });

  it("admits an owner burst of 8 at one instant, then 1 per 10 s with exact boundaries", () => {
    const limiter = new McpInitializeLimiter();
    expect(burst(limiter, "account-a", START, 8)).toBe(8);
    expect(limiter.take("account-a", START)).toEqual(denied(10));
    expect(limiter.take("account-a", START + 1)).toEqual(denied(10));
    expect(limiter.take("account-a", START + 9_000)).toEqual(denied(1));
    expect(limiter.take("account-a", START + 9_999)).toEqual(denied(1));
    expect(limiter.take("account-a", START + 10_000)).toEqual(ALLOWED);
    expect(limiter.take("account-a", START + 10_000)).toEqual(denied(10));
    expect(limiter.take("account-a", START + 20_000)).toEqual(ALLOWED);
  });

  it("admits a global burst of 16 across owners, then 1 per 5 s", () => {
    const limiter = new McpInitializeLimiter();
    expect(burst(limiter, "account-a", START, 8)).toBe(8);
    expect(burst(limiter, "account-b", START, 8)).toBe(8);
    expect(limiter.take("account-c", START)).toEqual(denied(5));
    expect(limiter.take(null, START)).toEqual(denied(5));
    // Both limits apply: the owner wait is longer than the global one.
    expect(limiter.take("account-a", START)).toEqual(denied(10));
    expect(limiter.take("account-c", START + 4_999)).toEqual(denied(1));
    expect(limiter.take("account-c", START + 5_000)).toEqual(ALLOWED);
    expect(limiter.take("account-d", START + 5_000)).toEqual(denied(5));
    expect(limiter.take("account-a", START + 5_000)).toEqual(denied(5));
    expect(limiter.take("account-a", START + 10_000)).toEqual(ALLOWED);
    // An owner that was refused globally was not created.
    expect(limiter.diagnostics().trackedOwners).toBe(3);
  });

  it("gives the installation its own bucket that shares the global limit", () => {
    const limiter = new McpInitializeLimiter();
    expect(burst(limiter, null, START, 9)).toBe(8);
    expect(limiter.take(null, START)).toEqual(denied(10));
    expect(burst(limiter, "account-a", START, 9)).toBe(8);
    expect(limiter.take("account-b", START)).toEqual(denied(5));
    // The installation does not occupy an account slot.
    expect(limiter.diagnostics().trackedOwners).toBe(1);
  });

  it("keeps the charge of an admitted attempt whose downstream work failed", () => {
    const limiter = new McpInitializeLimiter();
    for (let index = 0; index < 8; index += 1) {
      expect(limiter.take("account-a", START)).toEqual(ALLOWED);
      // The caller would now fail to construct or persist the session; there is no refund call.
    }
    expect(limiter.take("account-a", START)).toEqual(denied(10));
    expect(burst(limiter, "account-b", START, 9)).toBe(8);
    expect(limiter.take("account-c", START)).toEqual(denied(5));
  });

  it("charges nothing for denied attempts, so a refused owner cannot starve others", () => {
    const limiter = new McpInitializeLimiter();
    expect(burst(limiter, "account-a", START, 8)).toBe(8);
    expect(burst(limiter, "account-a", START, 1_000)).toBe(0);
    expect(burst(limiter, "account-b", START, 8)).toBe(8);

    // Hammering every 100 ms for a minute still yields exactly one attempt per 10 s.
    let hammered = 0;
    for (let at = START + 100; at <= START + 60_000; at += 100) if (limiter.take("account-a", at).allowed) hammered += 1;
    expect(hammered).toBe(6);
    // The global bucket only paid for those 6: account-c regains the rest of it.
    // 60 s refill 12 global attempts, 6 went to account-a.
    expect(burst(limiter, "account-c", START + 60_000, 8)).toBe(6);
  });

  it("refuses new owners at the cap without evicting owners that still hold charges", () => {
    const limiter = new McpInitializeLimiter({ owner: { burst: 2, refillMs: 1_000 }, global: { burst: 1_000, refillMs: 1 }, maxOwners: 3 });
    for (const owner of ["account-a", "account-b", "account-c"]) expect(limiter.take(owner, START)).toEqual(ALLOWED);
    expect(limiter.take("account-d", START)).toEqual(denied(1));
    expect(limiter.diagnostics()).toEqual({ trackedOwners: 3, maxOwners: 3 });
    // Retained owners keep working at the cap, and their state is intact.
    expect(limiter.take("account-a", START + 500)).toEqual(ALLOWED);
    expect(limiter.take("account-a", START + 500)).toEqual(denied(1));
    expect(limiter.take("account-d", START + 999)).toEqual(denied(1));

    // account-b and account-c are fully replenished at +1 s and are reclaimed; account-a is not.
    expect(limiter.take("account-d", START + 1_000)).toEqual(ALLOWED);
    expect(limiter.diagnostics().trackedOwners).toBe(2);
    expect(limiter.take("account-a", START + 1_000)).toEqual(ALLOWED);
    expect(limiter.take("account-a", START + 1_000)).toEqual(denied(1));
    // A reclaimed owner returns with the full bucket it was dropped with.
    expect(burst(limiter, "account-b", START + 1_000, 3)).toBe(2);
  });

  it("gives a cap refusal the wait until the soonest reclaimable owner, within one window", () => {
    const limiter = new McpInitializeLimiter({ owner: { burst: 8, refillMs: 10_000 }, global: { burst: 1_000, refillMs: 1 }, maxOwners: 2 });
    expect(burst(limiter, "account-a", START, 8)).toBe(8);
    expect(burst(limiter, "account-b", START + 30_000, 2)).toBe(2);
    // account-a is full at +80 s, account-b at +50 s.
    expect(limiter.take("account-c", START + 30_000)).toEqual(denied(20));
    expect(limiter.take("account-c", START + 49_001)).toEqual(denied(1));
    expect(limiter.take("account-c", START + 50_000)).toEqual(ALLOWED);
  });

  it("never lets the default cap refuse a sustained stream of distinct owners", () => {
    const limiter = new McpInitializeLimiter();
    let largest = 0;
    for (let index = 0; index < 600; index += 1) {
      expect(limiter.take(`account-${index}`, START + index * 5_000)).toEqual(ALLOWED);
      largest = Math.max(largest, limiter.diagnostics().trackedOwners);
    }
    expect(largest).toBe(256);
    expect(limiter.diagnostics().trackedOwners).toBeLessThanOrEqual(256);
  });

  it("grants nothing for a short step back or for its later correction", () => {
    const limiter = new McpInitializeLimiter();
    expect(burst(limiter, "account-a", START, 8)).toBe(8);
    expect(limiter.take("account-a", START - 30_000)).toEqual(denied(10));
    // Movement below the highest reading adds no time.
    expect(limiter.take("account-a", START - 20_000)).toEqual(denied(10));
    expect(limiter.take("account-a", START)).toEqual(denied(10));
    expect(limiter.take("account-a", START + 9_999)).toEqual(denied(1));
    expect(limiter.take("account-a", START + 10_000)).toEqual(ALLOWED);

    // A clock oscillating by 1 ms never refills.
    for (let index = 0; index < 10_000; index += 1) {
      expect(limiter.take("account-a", START + 10_000 - (index % 2)).allowed).toBe(false);
    }
  });

  it("freezes refill after a long step back until the clock passes the highest reading", () => {
    const limiter = new McpInitializeLimiter();
    const earlier = START - 3_600_000;
    expect(burst(limiter, "account-a", START, 8)).toBe(8);
    expect(limiter.take("account-a", earlier)).toEqual(denied(10));
    // Frozen: an hour of readings below the mark still gives the same bounded wait.
    for (let at = earlier; at < START; at += 60_000) expect(limiter.take("account-a", at)).toEqual(denied(10));
    expect(limiter.take("account-a", START + 9_999)).toEqual(denied(1));
    expect(limiter.take("account-a", START + 10_000)).toEqual(ALLOWED);
    expect(limiter.take("account-a", START + 10_000)).toEqual(denied(10));
  });

  it("refills nothing under a repeated large oscillation", () => {
    const limiter = new McpInitializeLimiter();
    expect(burst(limiter, null, 100_000, 8)).toBe(8);
    for (let cycle = 0; cycle < 1_000; cycle += 1) {
      for (const at of [0, 100_000]) {
        const decision = limiter.take(null, at);
        expect(decision).toEqual(denied(10));
      }
    }
    // The global bucket earned nothing either: 8 attempts are left for everyone else.
    expect(burst(limiter, "account-a", 100_000, 16)).toBe(8);
    expect(limiter.take("account-b", 100_000)).toEqual(denied(5));
    expect(limiter.take(null, 110_000)).toEqual(ALLOWED);
    expect(limiter.take(null, 110_000)).toEqual(denied(10));
  });

  it("stays bounded at the largest safe time", () => {
    const limiter = new McpInitializeLimiter();
    const end = Number.MAX_SAFE_INTEGER;
    expect(burst(limiter, null, end, 8)).toBe(8);
    expect(limiter.take(null, end)).toEqual(denied(10));
    expect(limiter.take(null, 0)).toEqual(denied(10));
  });

  it("returns bounded positive integer waits under mixed load, within both rates", () => {
    const limiter = new McpInitializeLimiter();
    const owners: Array<string | null> = [null, ...Array.from({ length: 24 }, (_, index) => `account-${index}`)];
    const perOwner = new Map<string | null, number>();
    let seed = 7;
    // Park-Miller: the product stays below 2^53, so the sequence is exact.
    const next = () => (seed = (seed * 48_271) % 2_147_483_647);
    let now = START;
    let total = 0;
    for (let step = 0; step < 20_000; step += 1) {
      now += next() % 700;
      const owner = owners[next() % owners.length] ?? null;
      const decision = limiter.take(owner, now);
      if (decision.allowed) {
        total += 1;
        perOwner.set(owner, (perOwner.get(owner) ?? 0) + 1);
      } else {
        expect(Number.isInteger(decision.retryAfterSeconds)).toBe(true);
        expect(decision.retryAfterSeconds).toBeGreaterThanOrEqual(1);
        expect(decision.retryAfterSeconds).toBeLessThanOrEqual(10);
      }
    }
    const elapsed = now - START;
    expect(total).toBeLessThanOrEqual(16 + Math.floor(elapsed / 5_000));
    for (const count of perOwner.values()) expect(count).toBeLessThanOrEqual(8 + Math.floor(elapsed / 10_000));
    expect(total).toBeGreaterThan(Math.floor(elapsed / 5_000) / 2);
  });

  it("rejects malformed input without echoing it", () => {
    const limiter = new McpInitializeLimiter();
    const secret = `account-secret-${"x".repeat(256)}`;
    for (const owner of ["", secret, 42 as unknown as string, undefined as unknown as string]) {
      expect(() => limiter.take(owner, START)).toThrow(TypeError);
    }
    try {
      limiter.take(secret, START);
    } catch (error) {
      expect(String((error as Error).message)).not.toContain("secret");
    }
    for (const now of [Number.NaN, Number.POSITIVE_INFINITY, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(() => limiter.take("account-a", now)).toThrow("non-negative integer time");
    }
    expect(limiter.diagnostics().trackedOwners).toBe(0);
    expect(JSON.stringify(limiter.diagnostics())).not.toContain("account");
  });

  it("reads its configured limits as a frozen copy that charges nothing and keeps the old diagnostics shape", () => {
    expect(new McpInitializeLimiter().limits()).toEqual(defaultMcpInitializeLimits);
    const custom = { owner: { burst: 2, refillMs: 3_000 }, global: { burst: 5, refillMs: 700 }, maxOwners: 4 };
    const limiter = new McpInitializeLimiter(custom);
    const control = new McpInitializeLimiter(custom);
    custom.owner.burst = 99;
    const limits = limiter.limits();
    expect(limits).toEqual({ owner: { burst: 2, refillMs: 3_000 }, global: { burst: 5, refillMs: 700 }, maxOwners: 4 });
    expect(Object.isFrozen(limits) && Object.isFrozen(limits.owner) && Object.isFrozen(limits.global)).toBe(true);
    expect(limiter.limits()).not.toBe(limits);
    // Reads between attempts, also after a step back, change no decision and no clock mark.
    for (const [owner, now] of [["account-a", START], ["account-a", START], ["account-b", START + 5_000], ["account-a", START + 1_000], ["account-a", START + 6_000]] as const) {
      limiter.limits();
      limiter.diagnostics();
      expect(limiter.take(owner, now)).toEqual(control.take(owner, now));
    }
    expect(limiter.diagnostics()).toEqual(control.diagnostics());
    expect(Object.keys(limiter.diagnostics()).sort()).toEqual(["maxOwners", "trackedOwners"]);
  });

  it("rejects unusable configuration", () => {
    const limits = defaultMcpInitializeLimits;
    expect(() => new McpInitializeLimiter({ ...limits, maxOwners: 0 })).toThrow("maxOwners");
    expect(() => new McpInitializeLimiter({ ...limits, owner: { burst: 0, refillMs: 1 } })).toThrow("owner.burst");
    expect(() => new McpInitializeLimiter({ ...limits, global: { burst: 1, refillMs: 1.5 } })).toThrow("global.refillMs");
    expect(() => new McpInitializeLimiter({ ...limits, owner: { burst: 1_000_000, refillMs: 1_000_000 } })).toThrow("too long");
  });
});
