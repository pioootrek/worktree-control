import { describe, expect, it, vi } from "vitest";

import { ProjectLifecycle } from "./index";

type Phase = "stopped" | "starting" | "running" | "stopping" | "failed";

const resources = {
  status: "idle" as const, currentRssBytes: null, peakRssBytes: null, cpuPercent: null,
  processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [],
};

function snapshotOf(phase: Phase, pid: number | null) {
  return { phase, pid, worktreePath: null, startedAt: null, error: null, failure: null, logs: [], resources };
}

function summaryOf(phase: Phase, ownsProcess: boolean) {
  return { phase, worktreePath: null, startedAt: null, failureCode: null, ownsProcess };
}

function store() {
  return {
    getProject: () => null,
    listProjects: () => [],
    authorizeReservation: () => null,
    getServerCapacitySettings: () => ({ enabled: false, limit: 2 }),
  };
}

function lifecycleWith(processes: object = { snapshot: () => snapshotOf("stopped", null), statusSummary: () => summaryOf("stopped", false) }) {
  return new ProjectLifecycle(store(), processes as never);
}

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

describe("registration lease on the shared project lifecycle", () => {
  it("holds one registration exclusively, leaves others free and releases idempotently", () => {
    const lifecycle = lifecycleWith();
    const lease = lifecycle.tryAcquireRegistration("web");
    expect(lease).not.toBeNull();
    expect(Object.isFrozen(lease)).toBe(true);
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    const other = lifecycle.tryAcquireRegistration("api");
    expect(other).not.toBeNull();

    lease!.release();
    lease!.release();
    const again = lifecycle.tryAcquireRegistration("web");
    expect(again).not.toBeNull();
    // A stale release of the earlier hold must not free the new one.
    lease!.release();
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    again!.release();
    other!.release();
    expect(lifecycle.tryAcquireRegistration("api")).not.toBeNull();
  });

  it("refuses an empty id and a closing controller", () => {
    const lifecycle = lifecycleWith();
    expect(lifecycle.tryAcquireRegistration("")).toBeNull();
    lifecycle.closeAdmission();
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
  });

  it.each([
    ["stopped without a process", summaryOf("stopped", false), true],
    ["failed after the process was released", summaryOf("failed", false), true],
    ["starting", summaryOf("starting", true), false],
    ["running", summaryOf("running", true), false],
    ["stopping", summaryOf("stopping", true), false],
    ["starting before a process exists", summaryOf("starting", false), false],
    ["failed while cleanup still owns the process", summaryOf("failed", true), false],
    ["stopped while ownership is still reported", summaryOf("stopped", true), false],
    ["an unknown phase", { ...summaryOf("stopped", false), phase: "paused" }, false],
    ["missing ownership", { phase: "stopped", worktreePath: null, startedAt: null, failureCode: null }, false],
    ["a non-boolean ownership", { ...summaryOf("stopped", false), ownsProcess: 0 }, false],
    ["no summary", null, false],
  ])("decides from the status summary when the runtime is %s", (_label, summary, allowed) => {
    const snapshot = vi.fn(() => snapshotOf("stopped", null));
    const lifecycle = lifecycleWith({ snapshot, statusSummary: vi.fn(() => summary) });
    expect(lifecycle.tryAcquireRegistration("web") !== null).toBe(allowed);
    expect(snapshot).not.toHaveBeenCalled();
  });

  it("refuses when reading the status summary fails", () => {
    const lifecycle = lifecycleWith({ snapshot: () => snapshotOf("stopped", null), statusSummary: () => { throw new Error("unavailable"); } });
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
  });

  it.each([
    ["stopped without a pid", snapshotOf("stopped", null), true],
    ["failed without a pid", snapshotOf("failed", null), true],
    ["failed with a retained pid", snapshotOf("failed", 4321), false],
    ["stopped with a retained pid", snapshotOf("stopped", 4321), false],
    ["running", snapshotOf("running", 4321), false],
    ["starting", snapshotOf("starting", null), false],
    ["stopping", snapshotOf("stopping", 4321), false],
  ])("falls back to the snapshot when it is %s", (_label, snapshot, allowed) => {
    const lifecycle = lifecycleWith({ snapshot: () => snapshot });
    expect(lifecycle.tryAcquireRegistration("web") !== null).toBe(allowed);
  });

  it("refuses when the snapshot fallback fails", () => {
    const lifecycle = lifecycleWith({ snapshot: () => { throw new Error("unavailable"); } });
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
  });

  it("refuses during a pending start and accepts after its capacity is released", () => {
    const lifecycle = lifecycleWith();
    lifecycle.acquireCapacity({ id: "web", name: "Web" } as never);
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    expect(lifecycle.tryAcquireRegistration("api")).not.toBeNull();
    lifecycle.releaseCapacity("web");
    expect(lifecycle.tryAcquireRegistration("web")).not.toBeNull();
  });

  it("refuses while any maintenance or scan permit of the project exists", () => {
    const lifecycle = lifecycleWith();
    const maintenance = lifecycle.acquireMaintenance("web", "/code/web");
    const scan = lifecycle.acquireScan("web", "/code/web-feature");
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    maintenance!();
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    // A permit of a different project with a similar id does not interfere.
    const neighbour = lifecycle.acquireScan("web-2", "/code/web");
    scan!();
    const lease = lifecycle.tryAcquireRegistration("web");
    expect(lease).not.toBeNull();
    neighbour!();
    lease!.release();
  });

  it("refuses while serialized work holds or queues on the project lock", async () => {
    const lifecycle = lifecycleWith();
    const first = gate();
    const second = gate();
    const running = lifecycle.serialized("web", () => first.promise);
    const queued = lifecycle.serialized("web", () => second.promise);
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    const other = lifecycle.tryAcquireRegistration("api");
    expect(other).not.toBeNull();
    other!.release();

    first.open();
    await running;
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    second.open();
    await queued;
    const lease = lifecycle.tryAcquireRegistration("web");
    expect(lease).not.toBeNull();
    lease!.release();
  });

  it("is refused from inside serialized work of the same project", async () => {
    const lifecycle = lifecycleWith();
    const results = await lifecycle.serialized("web", async () => {
      const same = lifecycle.tryAcquireRegistration("web");
      const other = lifecycle.tryAcquireRegistration("api");
      other?.release();
      return { same, other };
    });
    expect(results.same).toBeNull();
    expect(results.other).not.toBeNull();
  });

  it("queues serialized work until release and keeps maintenance and scans out meanwhile", async () => {
    const lifecycle = lifecycleWith();
    const order: string[] = [];
    const lease = lifecycle.tryAcquireRegistration("web")!;
    expect(lifecycle.acquireMaintenance("web", "/code/web")).toBeNull();
    expect(lifecycle.acquireScan("web", "/code/web")).toBeNull();
    const otherProject = lifecycle.acquireMaintenance("api", "/code/api");
    expect(otherProject).not.toBeNull();
    otherProject!();

    let insideMaintenance: (() => void) | null = null;
    const successor = lifecycle.serialized("web", async () => {
      order.push("successor");
      insideMaintenance = lifecycle.acquireMaintenance("web", "/code/web");
      insideMaintenance?.();
    });
    const later = lifecycle.serialized("web", async () => { order.push("later"); });
    await settle();
    expect(order).toEqual([]);
    // The hold stays effective after successors replace the head of the chain.
    expect(lifecycle.acquireMaintenance("web", "/code/web")).toBeNull();
    expect(lifecycle.acquireScan("web", "/code/web")).toBeNull();

    lease.release();
    await successor;
    await later;
    expect(order).toEqual(["successor", "later"]);
    // Legacy maintenance inside serialized work proceeds once the hold is gone.
    expect(insideMaintenance).not.toBeNull();
    const after = lifecycle.acquireScan("web", "/code/web");
    expect(after).not.toBeNull();
    after!();
  });

  it("keeps maintenance inside ordinary serialized work unchanged when no hold exists", async () => {
    const lifecycle = lifecycleWith();
    const permits = await lifecycle.serialized("web", async () => {
      const maintenance = lifecycle.acquireMaintenance("web", "/code/web");
      maintenance?.();
      const scan = lifecycle.acquireScan("web", "/code/web");
      scan?.();
      return { maintenance, scan };
    });
    expect(permits.maintenance).not.toBeNull();
    expect(permits.scan).not.toBeNull();
  });

  it("does not let a repeated release drop the lock of a queued or running successor", async () => {
    const lifecycle = lifecycleWith();
    const order: string[] = [];
    const lease = lifecycle.tryAcquireRegistration("web")!;
    const running = gate();
    const successor = lifecycle.serialized("web", async () => {
      order.push("successor:start");
      await running.promise;
      order.push("successor:end");
    });
    lease.release();
    await settle();
    expect(order).toEqual(["successor:start"]);
    lease.release();
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    const queued = lifecycle.serialized("web", async () => { order.push("queued"); });
    await settle();
    expect(order).toEqual(["successor:start"]);

    running.open();
    await successor;
    await queued;
    expect(order).toEqual(["successor:start", "successor:end", "queued"]);
    const next = lifecycle.tryAcquireRegistration("web");
    expect(next).not.toBeNull();
    next!.release();
  });

  it("lets a successor rejection leave the lock reusable", async () => {
    const lifecycle = lifecycleWith();
    const lease = lifecycle.tryAcquireRegistration("web")!;
    const failing = lifecycle.serialized("web", async () => { throw new Error("move failed"); });
    const rejection = expect(failing).rejects.toThrow("move failed");
    lease.release();
    await rejection;
    const next = lifecycle.tryAcquireRegistration("web");
    expect(next).not.toBeNull();
    next!.release();
  });

  it("makes shutdown drain wait for the hold and for work queued behind it", async () => {
    const lifecycle = lifecycleWith();
    const order: string[] = [];
    const lease = lifecycle.tryAcquireRegistration("web")!;
    const successor = lifecycle.serialized("web", async () => { order.push("successor"); });
    let drained = false;
    const draining = lifecycle.closeAndDrain().then(() => { drained = true; });

    expect(lifecycle.tryAcquireRegistration("api")).toBeNull();
    await expect(lifecycle.serialized("api", async () => undefined)).rejects.toThrow("zamykany");
    await settle();
    expect(drained).toBe(false);
    expect(order).toEqual([]);

    lease.release();
    await successor;
    await draining;
    expect(order).toEqual(["successor"]);
    expect(drained).toBe(true);
  });

  it("does not wait for or touch the store or database admission", () => {
    const sql = () => { throw new Error("SQL must not run"); };
    const statements = {
      getProject: vi.fn(sql), listProjects: vi.fn(sql),
      authorizeReservation: vi.fn(sql), getServerCapacitySettings: vi.fn(sql),
    };
    const admission = {
      run: vi.fn(sql), detached: vi.fn(sql), idle: vi.fn(sql), tryRun: vi.fn(sql), outside: vi.fn(sql),
    };
    const statusSummary = vi.fn(() => summaryOf("stopped", false));
    const lifecycle = new ProjectLifecycle({ ...statements, admission } as never, { snapshot: vi.fn(), statusSummary } as never);

    const lease = lifecycle.tryAcquireRegistration("web");
    expect(lease).not.toBeNull();
    expect(lifecycle.tryAcquireRegistration("web")).toBeNull();
    lease!.release();
    lease!.release();

    expect(statusSummary).toHaveBeenCalledWith("web");
    for (const spy of [...Object.values(statements), ...Object.values(admission)]) expect(spy).not.toHaveBeenCalled();
  });
});
