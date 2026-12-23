import { describe, expect, it } from "vitest";

import { ReservationError } from "@/server/state-store";
import { LifecycleHoldRefused, ProjectLifecycle } from "./index";

/**
 * D3-5: the registration's lifecycle hold of the operations runtime
 * (`holdRegistration`) and the cutover fence of every legacy reservation
 * check (`assertNoSessionClaim`). The hold shares the one lock chain of
 * `serialized` and of registration holds; no second lock map exists.
 */
function thrown(action: () => unknown): unknown {
  try { action(); } catch (error) { return error; }
  throw new Error("expected a throw");
}

function settle(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function stored(slot: { claim: unknown } | null | Error = null) {
  const reads: Array<{ id: string; now: number }> = [];
  return {
    reads,
    store: {
      getProject: () => null,
      listProjects: () => [],
      authorizeReservation: () => null,
      getServerCapacitySettings: () => ({ enabled: false, limit: 2 }),
      claimSlots: () => ({
        readSlot(id: string, now: number) {
          reads.push({ id, now });
          if (slot instanceof Error) throw slot;
          return slot;
        },
      }),
    },
  };
}

const settled = { snapshot: () => ({ phase: "stopped", pid: null }), statusSummary: () => ({ phase: "stopped", ownsProcess: false }) };

function lifecycle(slot: { claim: unknown } | null | Error = null, now = () => 1_000) {
  const { store, reads } = stored(slot);
  return { lifecycle: new ProjectLifecycle(store, settled as never, { now }), reads };
}

describe("registration lifecycle hold", () => {
  it("queues behind serialized work of the same registration only, and serialized work queues behind it", async () => {
    const { lifecycle: life } = lifecycle();
    const order: string[] = [];
    let openFirst!: () => void;
    const first = life.serialized("reg", () => new Promise<void>(resolve => { openFirst = () => { order.push("serialized"); resolve(); }; }));
    const held = life.holdRegistration("reg").then(lease => { order.push("held"); return lease; });
    const other = await life.holdRegistration("other");
    other.release();
    await settle();
    expect(order).toEqual([]);
    openFirst();
    await first;
    const lease = await held;
    expect(order).toEqual(["serialized", "held"]);
    let after = false;
    const later = life.serialized("reg", async () => { after = true; });
    await settle();
    expect(after).toBe(false);
    expect(life.tryAcquireRegistration("reg")).toBeNull();
    lease.release();
    await later;
    expect(after).toBe(true);
  });

  it("releases exactly once and leaves the chain at once when it is the head", async () => {
    const { lifecycle: life } = lifecycle();
    const lease = await life.holdRegistration("reg");
    expect(life.tryAcquireRegistration("reg")).toBeNull();
    lease.release();
    lease.release();
    const registration = life.tryAcquireRegistration("reg");
    expect(registration).not.toBeNull();
    registration!.release();
  });

  it("stops waiting on abort without blocking its successors", async () => {
    const { lifecycle: life } = lifecycle();
    const first = await life.holdRegistration("reg");
    const controller = new AbortController();
    const waiting = life.holdRegistration("reg", controller.signal);
    let thirdHeld = false;
    const third = life.holdRegistration("reg").then(lease => { thirdHeld = true; return lease; });
    controller.abort();
    await expect(waiting).rejects.toBeInstanceOf(LifecycleHoldRefused);
    await expect(waiting).rejects.toMatchObject({ reason: "cancelled" });
    await settle();
    expect(thirdHeld).toBe(false);
    first.release();
    (await third).release();
    expect(thirdHeld).toBe(true);
    await settle();
    expect(life.tryAcquireRegistration("reg")).not.toBeNull();
  });

  it("refuses an aborted signal and a closing controller before queueing, and a hold granted after closing began", async () => {
    const { lifecycle: life } = lifecycle();
    const controller = new AbortController();
    controller.abort();
    await expect(life.holdRegistration("reg", controller.signal)).rejects.toMatchObject({ reason: "cancelled" });
    await expect(life.holdRegistration("")).rejects.toThrow(TypeError);
    const first = await life.holdRegistration("reg");
    const queued = life.holdRegistration("reg");
    const draining = life.closeAndDrain();
    await expect(life.holdRegistration("reg")).rejects.toMatchObject({ reason: "closing" });
    let drained = false;
    void draining.then(() => { drained = true; });
    await settle();
    expect(drained).toBe(false);
    first.release();
    await expect(queued).rejects.toMatchObject({ reason: "closing" });
    await draining;
    expect(drained).toBe(true);
  });

  it("keeps a registration hold's state for maintenance while queued behind it", async () => {
    const { lifecycle: life } = lifecycle();
    const registration = life.tryAcquireRegistration("reg")!;
    const queued = life.holdRegistration("reg");
    expect(life.acquireMaintenance("reg", "/w")).toBeNull();
    registration.release();
    const lease = await queued;
    lease.release();
    const maintenance = life.acquireMaintenance("reg", "/w");
    expect(maintenance).not.toBeNull();
    maintenance!();
  });
});

/** Whether a new maintenance and a new scan permit of `id` would be granted now; any granted permit is released at once. */
function permits(life: ProjectLifecycle, id = "reg", path = "/w"): { maintenance: boolean; scan: boolean } {
  const maintenance = life.acquireMaintenance(id, path);
  maintenance?.();
  const scan = life.acquireScan(id, path);
  scan?.();
  return { maintenance: maintenance !== null, scan: scan !== null };
}
const fenced = { maintenance: false, scan: false }, open = { maintenance: true, scan: true };

describe("maintenance and scans under a lifecycle hold", () => {
  it("refuses new maintenance and scans of the registration from the grant to the release, and of no other registration", async () => {
    const { lifecycle: life } = lifecycle();
    expect(permits(life)).toEqual(open);
    const lease = await life.holdRegistration("reg");
    expect(permits(life)).toEqual(fenced);
    expect(permits(life, "reg", "/other-worktree")).toEqual(fenced);
    expect(permits(life, "other")).toEqual(open);
    lease.release();
    expect(permits(life)).toEqual(open);
  });

  it("fences behind a registration hold and behind another lifecycle hold, each holder from its own grant", async () => {
    const { lifecycle: life } = lifecycle();
    const registration = life.tryAcquireRegistration("reg")!;
    const second = life.holdRegistration("reg");
    const third = life.holdRegistration("reg");
    expect(permits(life)).toEqual(fenced);
    registration.release();
    const secondLease = await second;
    expect(permits(life)).toEqual(fenced);
    secondLease.release();
    const thirdLease = await third;
    expect(permits(life)).toEqual(fenced);
    thirdLease.release();
    expect(permits(life)).toEqual(open);
  });

  it("fences serialized work queued behind a granted hold until the release, which then takes its own maintenance permit", async () => {
    const { lifecycle: life } = lifecycle();
    const lease = await life.holdRegistration("reg");
    const inside: Array<{ maintenance: boolean; scan: boolean }> = [];
    const later = life.serialized("reg", async () => { inside.push(permits(life)); });
    await settle();
    expect(inside).toEqual([]);
    expect(permits(life)).toEqual(fenced);
    lease.release();
    await later;
    // As `deleteWorktreeCache` does: the released hold no longer fences work queued behind it.
    expect(inside).toEqual([open]);
  });

  it("never fences serialized work ahead of a queued hold, which takes maintenance inside it", async () => {
    const { lifecycle: life } = lifecycle();
    let openFirst!: () => void;
    const inside: Array<{ maintenance: boolean; scan: boolean }> = [];
    const first = life.serialized("reg", async () => {
      await new Promise<void>(resolve => { openFirst = resolve; });
      inside.push(permits(life));
    });
    await settle();
    let granted = false;
    const queued = life.holdRegistration("reg").then(lease => { granted = true; return lease; });
    await settle();
    expect(granted).toBe(false);
    expect(permits(life)).toEqual(open);
    openFirst();
    await first;
    expect(inside).toEqual([open]);
    const lease = await queued;
    expect(permits(life)).toEqual(fenced);
    lease.release();
  });

  it("keeps an earlier holder's fence when a hold queued behind it is cancelled", async () => {
    const { lifecycle: life } = lifecycle();
    for (const take of [async () => life.tryAcquireRegistration("reg")!, () => life.holdRegistration("reg")]) {
      const predecessor = await take();
      const controller = new AbortController();
      const waiting = life.holdRegistration("reg", controller.signal);
      controller.abort();
      await expect(waiting).rejects.toMatchObject({ reason: "cancelled" });
      expect(permits(life)).toEqual(fenced);
      predecessor.release();
      await settle();
      expect(permits(life)).toEqual(open);
      // The chain is free again: nothing of the cancelled hold stays in it.
      const after = life.tryAcquireRegistration("reg");
      expect(after).not.toBeNull();
      after!.release();
    }
  });

  it("neither waits for nor refuses because of permits taken before the grant, which stay valid", async () => {
    const { lifecycle: life } = lifecycle();
    const scan = life.acquireScan("reg", "/scanned")!;
    const maintenance = life.acquireMaintenance("reg", "/remote-workspace")!;
    expect(scan).not.toBeNull();
    expect(maintenance).not.toBeNull();
    // A registration hold refuses here; a runtime change is not denied for a background measurement.
    expect(life.tryAcquireRegistration("reg")).toBeNull();
    const lease = await life.holdRegistration("reg");
    expect(permits(life, "reg", "/scanned")).toEqual(fenced);
    scan();
    maintenance();
    expect(permits(life, "reg", "/scanned")).toEqual(fenced);
    lease.release();
    expect(permits(life, "reg", "/scanned")).toEqual(open);
    expect(permits(life, "reg", "/remote-workspace")).toEqual(open);
  });

  it("uncounts each hold exactly once: a repeated release never lifts a later holder's fence", async () => {
    const { lifecycle: life } = lifecycle();
    const first = await life.holdRegistration("reg");
    const second = life.holdRegistration("reg");
    first.release();
    const secondLease = await second;
    first.release();
    first.release();
    expect(permits(life)).toEqual(fenced);
    const thirdQueued = life.holdRegistration("reg");
    secondLease.release();
    secondLease.release();
    const third = await thirdQueued;
    expect(permits(life)).toEqual(fenced);
    third.release();
    third.release();
    expect(permits(life)).toEqual(open);
    const after = life.tryAcquireRegistration("reg");
    expect(after).not.toBeNull();
    after!.release();
  });

  it("leaves no fence after a hold refused once granted on a closing controller", async () => {
    const { lifecycle: life } = lifecycle();
    const first = await life.holdRegistration("reg");
    const queued = life.holdRegistration("reg");
    life.closeAdmission();
    first.release();
    await expect(queued).rejects.toMatchObject({ reason: "closing" });
    // Closing refuses every permit anyway; the count itself must be empty.
    expect((life as unknown as { heldRegistrations: Map<string, number> }).heldRegistrations.size).toBe(0);
  });
});

describe("cutover fence of legacy reservation checks", () => {
  it("refuses every legacy actor while a session claim is live, at the lifecycle's clock", () => {
    const { lifecycle: life, reads } = lifecycle({ claim: { claimId: "c", worktreePath: "/w" } }, () => 4_242);
    for (const actor of [{ owner: "local-user" }, { owner: "agent:mcp:x", leaseToken: "t" }, { owner: "human:alice", humanTestReservation: () => undefined }]) {
      expect(() => life.assertReservationAllows("reg", "/w", actor)).toThrow(ReservationError);
    }
    expect(thrown(() => life.assertNoSessionClaim("reg"))).toMatchObject({ code: "claim_conflict" });
    expect(reads.every(read => read.id === "reg" && read.now === 4_242)).toBe(true);
  });

  it("allows an empty or missing slot, and refuses when the slot read fails", () => {
    for (const slot of [null, { claim: null }]) expect(() => lifecycle(slot).lifecycle.assertReservationAllows("reg", "/w", { owner: "local-user" })).not.toThrow();
    expect(thrown(() => lifecycle(new Error("reversed")).lifecycle.assertNoSessionClaim("reg"))).toMatchObject({ code: "claim_stale" });
  });

  it("names the worktree a live claim pins, and fails closed on a claim without one", () => {
    expect(lifecycle({ claim: { claimId: "c", worktreePath: "/w" } }).lifecycle.sessionClaimWorktree("reg")).toBe("/w");
    expect(lifecycle({ claim: null }).lifecycle.sessionClaimWorktree("reg")).toBeNull();
    expect(thrown(() => lifecycle({ claim: { claimId: "c" } }).lifecycle.sessionClaimWorktree("reg"))).toMatchObject({ code: "claim_stale" });
  });

  it("has no claims on a store without the claim slot port", () => {
    const life = new ProjectLifecycle({
      getProject: () => null, listProjects: () => [], authorizeReservation: () => null, getServerCapacitySettings: () => ({ enabled: false, limit: 2 }),
    }, settled as never);
    expect(() => life.assertNoSessionClaim("reg")).not.toThrow();
  });
});
