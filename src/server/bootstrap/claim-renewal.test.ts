import { describe, expect, it } from "vitest";

import {
  claimRenewalPlan, createClaimRenewal, RENEWAL_MAX_TRACKED,
  type ClaimRenewalEntry, type ClaimRenewalRequest,
} from "./claim-renewal";

/**
 * D3-4/D3-5: the one background renewal of session-held claims. Renewal
 * stops 15 minutes after the last qualifying activity, a requested TTL never
 * reaches past 45 minutes after it, and a tracked claim renews at a third of
 * its TTL. Timers and the clock are manual.
 */
const MINUTE = 60_000;
const T0 = 1_800_000_000_000;

function scheduler(answer: (request: ClaimRenewalRequest<string>) => Promise<number | null> | number | null = request => T0 + 10 * MINUTE + request.renewTtlSeconds * 1000) {
  const clock = { now: T0 };
  const timers = new Map<number, { at: number; callback: () => void }>();
  let next = 0;
  const requests: Array<ClaimRenewalRequest<string>> = [];
  const renewal = createClaimRenewal<string>({
    now: () => clock.now,
    renew: async request => { requests.push(request); return answer(request); },
    setTimer: (callback, delay) => { const id = ++next; timers.set(id, { at: clock.now + delay, callback }); return id; },
    clearTimer: handle => { timers.delete(handle as number); },
  });
  /** Moves the clock to `to`, firing every due timer in order, and lets renewals settle. */
  const advance = async (to: number) => {
    for (;;) {
      const due = [...timers.entries()].filter(([, timer]) => timer.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      clock.now = due[1].at;
      due[1].callback();
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
    }
    clock.now = to;
  };
  return { renewal, clock, timers, requests, advance };
}

const entry = (overrides: Partial<ClaimRenewalEntry<string>> = {}): ClaimRenewalEntry<string> => ({
  registrationId: "reg-a", claimId: "claim-1", sessionId: "session-1:1", expiresAt: T0 + 30 * MINUTE,
  lastQualifyingActivityAt: T0, ttlSeconds: 1800, context: "minted-context", ...overrides,
});

describe("claimRenewalPlan", () => {
  it("renews only within 15 minutes of the last qualifying activity and caps the TTL at the 45-minute bound", () => {
    expect(claimRenewalPlan({ now: T0 + 10 * MINUTE, lastQualifyingActivityAt: T0, expiresAt: T0 + 30 * MINUTE, ttlSeconds: 1800 })).toEqual({ renew: true, ttlSeconds: 1800 });
    expect(claimRenewalPlan({ now: T0 + 15 * MINUTE, lastQualifyingActivityAt: T0, expiresAt: T0 + 30 * MINUTE, ttlSeconds: 1800 })).toEqual({ renew: true, ttlSeconds: 1800 });
    expect(claimRenewalPlan({ now: T0 + 15 * MINUTE + 1, lastQualifyingActivityAt: T0, expiresAt: T0 + 30 * MINUTE, ttlSeconds: 1800 })).toEqual({ renew: false, reason: "inactive" });
    expect(claimRenewalPlan({ now: T0 + 10 * MINUTE, lastQualifyingActivityAt: T0, expiresAt: T0 + 30 * MINUTE, ttlSeconds: 600 })).toEqual({ renew: true, ttlSeconds: 600 });
    expect(claimRenewalPlan({ now: T0 + 10 * MINUTE, lastQualifyingActivityAt: T0, expiresAt: T0 + 10 * MINUTE, ttlSeconds: 1800 })).toEqual({ renew: false, reason: "expired" });
    // Activity later than the clock is never trusted.
    expect(claimRenewalPlan({ now: T0, lastQualifyingActivityAt: T0 + 1, expiresAt: T0 + MINUTE, ttlSeconds: 1800 })).toEqual({ renew: false, reason: "inactive" });
    for (const ttlSeconds of [29, 1801, 30.5]) {
      expect(claimRenewalPlan({ now: T0, lastQualifyingActivityAt: T0, expiresAt: T0 + MINUTE, ttlSeconds })).toEqual({ renew: false, reason: "invalid" });
    }
  });

  it("never lets a renewal reach past 45 minutes after the last qualifying activity", () => {
    for (let minute = 0; minute <= 15; minute += 1) {
      const now = T0 + minute * MINUTE;
      const plan = claimRenewalPlan({ now, lastQualifyingActivityAt: T0, expiresAt: now + 1, ttlSeconds: 1800 });
      expect(plan.renew).toBe(true);
      if (plan.renew) expect(now + plan.ttlSeconds * 1000).toBeLessThanOrEqual(T0 + 45 * MINUTE);
    }
  });
});

describe("createClaimRenewal", () => {
  it("renews at a third of the TTL with the caller's opaque context and stops 15 minutes after the last activity", async () => {
    const { renewal, requests, advance } = scheduler();
    expect(renewal.track(entry())).toBe(true);
    await advance(T0 + 10 * MINUTE);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ registrationId: "reg-a", claimId: "claim-1", context: "minted-context", renewTtlSeconds: 1800 });
    // The next renewal would be due at 20 minutes, past the 15-minute window: tracking ends and the claim expires on its own.
    await advance(T0 + 60 * MINUTE);
    expect(requests).toHaveLength(1);
    expect(renewal.size()).toBe(0);
  });

  it("keeps renewing while qualifying activity continues, never later than the clock", async () => {
    const { renewal, requests, advance } = scheduler(request => Date.UTC(2100, 0, 1) + request.renewTtlSeconds);
    renewal.track(entry());
    await advance(T0 + 9 * MINUTE);
    renewal.activity("session-1:1", T0 + 9 * MINUTE);
    renewal.activity("session-1:1", T0 + 99 * MINUTE);
    await advance(T0 + 21 * MINUTE);
    expect(requests.map(request => request.lastQualifyingActivityAt)).toEqual([T0 + 9 * MINUTE, T0 + 9 * MINUTE]);
    await advance(T0 + 60 * MINUTE);
    expect(requests).toHaveLength(2);
  });

  it("stops tracking a claim on a refusal, a throw or an earlier expiry, and never on its own releases anything", async () => {
    for (const answer of [() => null, () => { throw new Error("refused"); }, () => T0]) {
      const { renewal, requests, advance } = scheduler(answer);
      renewal.track(entry());
      await advance(T0 + 11 * MINUTE);
      expect(requests).toHaveLength(1);
      expect(renewal.size()).toBe(0);
    }
  });

  it("refuses malformed, inactive, expired and excess entries, and untracks by claim and by session", () => {
    const { renewal } = scheduler();
    expect(renewal.track(entry({ registrationId: "" }))).toBe(false);
    expect(renewal.track(entry({ ttlSeconds: 10 }))).toBe(false);
    expect(renewal.track(entry({ lastQualifyingActivityAt: T0 - 16 * MINUTE }))).toBe(false);
    expect(renewal.track(entry({ expiresAt: T0 }))).toBe(false);
    for (let index = 0; index < RENEWAL_MAX_TRACKED; index += 1) expect(renewal.track(entry({ claimId: `claim-${index}`, sessionId: `s-${index % 2}` }))).toBe(true);
    expect(renewal.track(entry({ claimId: "one-too-many" }))).toBe(false);
    // Replacing an entry of the same claim stays within the bound.
    expect(renewal.track(entry({ claimId: "claim-0", sessionId: "s-0" }))).toBe(true);
    renewal.untrack("reg-a", "claim-1");
    expect(renewal.size()).toBe(RENEWAL_MAX_TRACKED - 1);
    renewal.endSession("s-0");
    expect(renewal.size()).toBe(RENEWAL_MAX_TRACKED / 2 - 1);
  });

  it("keeps the timer and the minted context when the same claim of the same session is tracked again, so replays never defer a renewal", async () => {
    const { renewal, requests, timers, advance } = scheduler();
    expect(renewal.track(entry())).toBe(true);
    const [timer] = [...timers.keys()];
    for (const minute of [3, 6, 9, 9.5]) {
      await advance(T0 + minute * MINUTE);
      expect(renewal.track(entry({ context: `replay-${minute}`, lastQualifyingActivityAt: T0 + minute * MINUTE }))).toBe(true);
      expect([...timers.keys()]).toEqual([timer]);
    }
    // A malformed replay changes nothing and is refused.
    expect(renewal.track(entry({ ttlSeconds: 10 }))).toBe(false);
    await advance(T0 + 10 * MINUTE);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ context: "minted-context", lastQualifyingActivityAt: T0 + 9.5 * MINUTE });
    expect(renewal.size()).toBe(1);
  });

  it("merges only a later expiry on a replay, and starts no second renewal while one is in flight", async () => {
    let finish!: (value: number) => void;
    const { renewal, requests, advance } = scheduler(() => new Promise<number>(resolve => { finish = resolve; }));
    renewal.track(entry());
    renewal.track(entry({ expiresAt: T0 + 20 * MINUTE }));
    const firing = advance(T0 + 10 * MINUTE);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(requests).toHaveLength(1);
    expect(requests[0]!.expiresAt).toBe(T0 + 30 * MINUTE);
    expect(renewal.track(entry({ expiresAt: T0 + 31 * MINUTE }))).toBe(true);
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(requests).toHaveLength(1);
    finish(T0 + 40 * MINUTE);
    await firing;
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
    expect(renewal.size()).toBe(1);
    renewal.activity("session-1:1", T0 + 10 * MINUTE);
    await advance(T0 + 20 * MINUTE);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.expiresAt).toBe(T0 + 40 * MINUTE);
  });

  it("renews a newly tracked stale receipt within a third of its remaining lifetime", async () => {
    const { renewal, requests, clock, advance } = scheduler(() => T0 + 60 * MINUTE);
    clock.now = T0 + 24 * MINUTE;
    // A replayed acquisition receipt: the claim expires in six minutes, its holder was active a minute ago.
    expect(renewal.track(entry({ lastQualifyingActivityAt: T0 + 23 * MINUTE }))).toBe(true);
    await advance(T0 + 26 * MINUTE - 1);
    expect(requests).toHaveLength(0);
    await advance(T0 + 26 * MINUTE);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.expiresAt).toBe(T0 + 30 * MINUTE);
  });

  it("replaces a tracked claim reported for another session", async () => {
    const { renewal, requests, advance } = scheduler();
    renewal.track(entry());
    expect(renewal.track(entry({ sessionId: "session-2:1", context: "other-context" }))).toBe(true);
    expect(renewal.size()).toBe(1);
    await advance(T0 + 10 * MINUTE);
    expect(requests.map(request => request.context)).toEqual(["other-context"]);
  });

  it("disposes: clears every timer, refuses new entries and waits for renewals in flight", async () => {
    let finish!: (value: number) => void;
    const { renewal, timers, advance } = scheduler(() => new Promise<number>(resolve => { finish = resolve; }));
    renewal.track(entry());
    renewal.track(entry({ claimId: "claim-2" }));
    const firing = advance(T0 + 10 * MINUTE);
    await Promise.resolve();
    let disposed = false;
    const disposing = renewal.dispose().then(() => { disposed = true; });
    for (let i = 0; i < 5; i += 1) await Promise.resolve();
    expect(disposed).toBe(false);
    finish(T0 + 40 * MINUTE);
    await disposing;
    await firing;
    expect(disposed).toBe(true);
    expect(renewal.size()).toBe(0);
    expect(timers.size).toBe(0);
    expect(renewal.track(entry())).toBe(false);
  });
});
