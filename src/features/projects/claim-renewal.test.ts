import { describe, expect, it } from "vitest";
import {
  ACTIVITY_WINDOW_MS, CLAIM_TTL_MS, CONSIDER_EVERY_MS, ClaimRenewer, MAX_PARALLEL_RENEWALS, MAX_SINCE_ACTIVITY_MS, RENEW_WITHIN_MS, RETRY_AFTER_MS, renewalDue,
} from "./claim-renewal";
import { emptyView, type RegistrationView } from "./registry-claims";

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-22T10:00:00.000Z");

describe("renewalDue", () => {
  it("never renews without activity, and not once the last activity is older than 15 minutes", () => {
    expect(renewalDue(T0, null, T0 + MINUTE, null)).toBe(false);
    expect(renewalDue(T0 + ACTIVITY_WINDOW_MS, T0, T0 + MINUTE, null)).toBe(true);
    expect(renewalDue(T0 + ACTIVITY_WINDOW_MS + 1, T0, T0 + MINUTE, null)).toBe(false);
  });

  it("renews only when 20 minutes or less remain", () => {
    expect(renewalDue(T0, T0, T0 + RENEW_WITHIN_MS + 1, null)).toBe(false);
    expect(renewalDue(T0, T0, T0 + RENEW_WITHIN_MS, null)).toBe(true);
    expect(renewalDue(T0, T0, null, null)).toBe(true);
  });

  it("counts the renewal this page made, since the registry's expiry goes stale", () => {
    expect(renewalDue(T0 + MINUTE, T0 + MINUTE, T0, T0)).toBe(false);
    expect(renewalDue(T0 + 11 * MINUTE, T0 + 11 * MINUTE, T0, T0)).toBe(true);
  });

  it("never extends a claim beyond 45 minutes after the last activity", () => {
    expect(MAX_SINCE_ACTIVITY_MS).toBe(45 * MINUTE);
    expect(CLAIM_TTL_MS).toBe(30 * MINUTE);
    expect(renewalDue(T0 + ACTIVITY_WINDOW_MS, T0, null, null)).toBe(true);
  });
});

const ownView = (id: string, expiresAt: number, claimId = `c-${id}`): RegistrationView => ({
  ...emptyView(id), relation: "own", own: { claimId, worktreePath: "/wt", expiresAt: new Date(expiresAt).toISOString() },
});
const views = (...list: RegistrationView[]) => new Map(list.map(view => [view.registrationId, view]));

function setup(options: { stops?: (error: unknown) => boolean; allowed?: (view: RegistrationView) => boolean } = {}) {
  const clock = { now: T0 };
  const calls: string[] = [];
  const pending: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  const renewer = new ClaimRenewer({
    now: () => clock.now,
    allowed: options.allowed ?? (() => true),
    stops: options.stops ?? (error => error instanceof TypeError),
    renew: id => { calls.push(id); return new Promise<void>((resolve, reject) => { pending.push({ resolve, reject }); }); },
  });
  const settle = async (index: number, error?: unknown) => {
    if (error === undefined) pending[index]!.resolve(); else pending[index]!.reject(error);
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  return { clock, calls, renewer, settle };
}

describe("ClaimRenewer", () => {
  it("renews nothing until the user acts, and a views update alone is no activity", () => {
    const { renewer, calls } = setup();
    renewer.setViews(views(ownView("r1", T0 + MINUTE)));
    renewer.setViews(views(ownView("r1", T0 + 2 * MINUTE)));
    expect(calls).toEqual([]);
    renewer.activity();
    expect(calls).toEqual(["r1"]);
  });

  it("renews only own claims that run low", () => {
    const { renewer, calls } = setup();
    renewer.setViews(views(ownView("low", T0 + 5 * MINUTE), ownView("fresh", T0 + 29 * MINUTE), { ...emptyView("other"), relation: "other" }));
    renewer.activity();
    expect(calls).toEqual(["low"]);
  });

  it("sends one request at a time per registration, however many actions arrive", async () => {
    const { renewer, calls, settle } = setup();
    renewer.setViews(views(ownView("r1", T0 + MINUTE)));
    renewer.activity();
    renewer.activity();
    renewer.activity();
    expect(calls).toEqual(["r1"]);
    await settle(0);
    // The renewal granted 30 minutes: the next action finds nothing due, though the registry still shows the old expiry.
    renewer.activity();
    expect(calls).toEqual(["r1"]);
  });

  it("renews again once the granted lifetime runs low and the user is still working", async () => {
    const { renewer, calls, clock, settle } = setup();
    renewer.setViews(views(ownView("r1", T0 + MINUTE)));
    renewer.activity();
    await settle(0);
    clock.now = T0 + 11 * MINUTE;
    renewer.activity();
    expect(calls).toEqual(["r1", "r1"]);
  });

  it("renews nothing later without a new action, however the registry's expiry moves", () => {
    const { renewer, calls, clock } = setup();
    renewer.setViews(views(ownView("r1", T0 + 25 * MINUTE)));
    renewer.activity();
    expect(calls).toEqual([]);
    clock.now = T0 + 20 * MINUTE;
    renewer.setViews(views(ownView("r1", T0 + 21 * MINUTE)));
    renewer.setViews(views(ownView("r1", T0 + 21 * MINUTE)));
    expect(calls).toEqual([]);
    renewer.activity();
    expect(calls).toEqual(["r1"]);
  });

  it("stops renewing a claim for good after a terminal refusal, until the claim is another one", async () => {
    const { renewer, calls, clock, settle } = setup();
    renewer.setViews(views(ownView("r1", T0 + MINUTE)));
    renewer.activity();
    await settle(0, new TypeError("access"));
    clock.now = T0 + 5 * MINUTE;
    renewer.activity();
    expect(calls).toEqual(["r1"]);
    renewer.setViews(views(ownView("r1", T0 + MINUTE, "c-new")));
    renewer.activity();
    expect(calls).toEqual(["r1", "r1"]);
  });

  it("tries a transient failure again only after a minute, on an action", async () => {
    const { renewer, calls, clock, settle } = setup();
    renewer.setViews(views(ownView("r1", T0 + MINUTE)));
    renewer.activity();
    await settle(0, new Error("busy"));
    clock.now = T0 + RETRY_AFTER_MS - 1;
    renewer.activity();
    expect(calls).toEqual(["r1"]);
    clock.now = T0 + RETRY_AFTER_MS;
    renewer.activity();
    expect(calls).toEqual(["r1", "r1"]);
  });

  it("retries at the exact minute even when the set was looked at a millisecond before", async () => {
    const { renewer, calls, clock, settle } = setup();
    renewer.setViews(views(ownView("r1", T0 + MINUTE)));
    renewer.activity();
    await settle(0, new Error("busy"));
    clock.now = T0 + RETRY_AFTER_MS - 1;
    renewer.activity();
    expect(calls).toEqual(["r1"]);
    // The pace of the scans does not hold back a claim whose retry time has just come.
    clock.now = T0 + RETRY_AFTER_MS;
    renewer.activity();
    expect(calls).toEqual(["r1", "r1"]);
  });

  describe("a claim that replaces another", () => {
    it("is not held back by the renewal or the retry time of the claim before it", async () => {
      const { renewer, calls, clock, settle } = setup();
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c1")));
      renewer.activity();
      await settle(0);
      // The old claim was renewed; a successor under the same registration is its own claim, due on its own expiry.
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c2")));
      clock.now = T0 + CONSIDER_EVERY_MS;
      renewer.activity();
      expect(calls).toEqual(["r1", "r1"]);
      await settle(1, new Error("busy"));
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c3")));
      clock.now = T0 + 2 * CONSIDER_EVERY_MS;
      renewer.activity();
      expect(calls).toEqual(["r1", "r1", "r1"]);
    });

    it("ignores a late reply that was asked for the claim before it", async () => {
      const { renewer, calls, clock, settle } = setup();
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c1")));
      renewer.activity();
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c2")));
      // The old request ends in a terminal refusal after the successor appeared: the successor is not blocked by it.
      await settle(0, new TypeError("refused"));
      clock.now = T0 + CONSIDER_EVERY_MS;
      renewer.activity();
      expect(calls).toEqual(["r1", "r1"]);
      // Nor does a late success or a late transient failure make it look renewed or retried.
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c3")));
      await settle(1);
      clock.now = T0 + 2 * CONSIDER_EVERY_MS;
      renewer.activity();
      expect(calls).toEqual(["r1", "r1", "r1"]);
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c4")));
      await settle(2, new Error("busy"));
      clock.now = T0 + 3 * CONSIDER_EVERY_MS;
      renewer.activity();
      expect(calls).toHaveLength(4);
    });

    it("keeps what it learned about the same claim across views that only move its expiry", async () => {
      const { renewer, calls, clock, settle } = setup();
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c1")));
      renewer.activity();
      await settle(0);
      renewer.setViews(views(ownView("r1", T0 + MINUTE, "c1")));
      clock.now = T0 + CONSIDER_EVERY_MS;
      renewer.activity();
      expect(calls).toEqual(["r1"]);
    });
  });

  it("asks nothing for a claim the permission or the project forbids", () => {
    const { renewer, calls } = setup({ allowed: view => view.registrationId !== "archived" });
    renewer.setViews(views(ownView("archived", T0 + MINUTE), ownView("ok", T0 + MINUTE)));
    renewer.activity();
    expect(calls).toEqual(["ok"]);
  });

  it("does nothing after it was stopped, and an answer after the stop is not looked at", async () => {
    const { renewer, calls, settle } = setup();
    renewer.setViews(views(ownView("r1", T0 + MINUTE)));
    renewer.activity();
    renewer.stop();
    await settle(0, new TypeError("late"));
    renewer.activity();
    expect(calls).toEqual(["r1"]);
  });

  describe("large sets", () => {
    const many = (count: number) => views(...Array.from({ length: count }, (_, index) => ownView(`r${String(index).padStart(3, "0")}`, T0 + (count - index) * MINUTE / 10)));

    it("sends at most a few renewals at once, nearest expiry first, and the rest follow as slots free", async () => {
      const { renewer, calls, settle } = setup();
      renewer.setViews(many(6));
      renewer.activity();
      expect(MAX_PARALLEL_RENEWALS).toBe(2);
      expect(calls).toEqual(["r005", "r004"]);
      await settle(0);
      expect(calls).toEqual(["r005", "r004", "r003"]);
      await settle(1);
      await settle(2);
      await settle(3);
      await settle(4);
      expect(calls).toEqual(["r005", "r004", "r003", "r002", "r001", "r000"]);
    });

    it("lets a waiting claim go when it stopped being due, and a terminal refusal does not stall the rest", async () => {
      const { renewer, calls, settle } = setup();
      renewer.setViews(many(4));
      renewer.activity();
      expect(calls).toEqual(["r003", "r002"]);
      // r001 is released by the user while it waits; r000 is next.
      renewer.setViews(views(...[...many(4).values()].filter(view => view.registrationId !== "r001"), { ...emptyView("r001") }));
      await settle(0, new TypeError("refused"));
      expect(calls).toEqual(["r003", "r002", "r000"]);
    });

    it("keeps scanning at that pace while claims wait for a slot", () => {
      let looked = 0;
      const { renewer, clock } = setup({ allowed: () => { looked += 1; return true; } });
      renewer.setViews(many(6));
      renewer.activity();
      const afterFirst = looked;
      expect(afterFirst).toBeGreaterThan(0);
      clock.now = T0 + 500;
      for (let index = 0; index < 20; index++) renewer.activity();
      expect(looked).toBe(afterFirst);
      clock.now = T0 + CONSIDER_EVERY_MS;
      renewer.activity();
      expect(looked).toBeGreaterThan(afterFirst);
    });

    it("looks at the whole set at most once a second for a burst of actions, but again when the views change", () => {
      const { renewer, calls, clock } = setup();
      renewer.setViews(views(ownView("r1", T0 + RENEW_WITHIN_MS + 300)));
      renewer.activity();
      expect(calls).toEqual([]);
      // 500 ms on, r1 is due, but the same burst is not looked at again yet.
      clock.now = T0 + 500;
      renewer.activity();
      expect(calls).toEqual([]);
      clock.now = T0 + CONSIDER_EVERY_MS;
      renewer.activity();
      expect(calls).toEqual(["r1"]);
      // New views are looked at at once.
      renewer.setViews(views(ownView("r1", T0 + RENEW_WITHIN_MS + 300), ownView("r2", T0 + MINUTE)));
      renewer.activity();
      expect(calls).toEqual(["r1", "r2"]);
    });
  });
});
