import { afterEach, describe, expect, it, vi } from "vitest";

import { ControlService } from "./control-service";
import type { DatabaseAdmissionOptions } from "./database-admission";
import { nullLogWriter } from "./log-writer";
import { DashboardQueryService } from "./modules/dashboard";

type Phase = "stopped" | "starting" | "running" | "stopping" | "failed";

const resources = {
  status: "idle" as const, currentRssBytes: null, peakRssBytes: null, cpuPercent: null,
  processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [],
};

function gate() {
  let open!: () => void;
  const promise = new Promise<void>((resolve) => { open = resolve; });
  return { promise, open };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

interface FixtureOptions {
  tests?: object | null;
  godotWeb?: object | null;
  getProject?: (id: string) => unknown;
  admission?: object;
}

function fixture(options: FixtureOptions = {}) {
  const events: string[] = [];
  const phase: { value: Phase } = { value: "stopped" };
  const store = {
    getProject: vi.fn(options.getProject ?? (() => null)),
    listProjects: () => [],
    authorizeReservation: () => null,
    getServerCapacitySettings: () => ({ enabled: false, limit: 2 }),
    close: vi.fn(() => { events.push("store.close"); }),
    ...(options.admission ? { admission: options.admission } : {}),
  };
  const processes = {
    snapshot: () => ({ phase: phase.value, pid: null, worktreePath: null, startedAt: null, error: null, failure: null, logs: [], resources }),
    statusSummary: () => ({ phase: phase.value, worktreePath: null, startedAt: null, failureCode: null, ownsProcess: phase.value !== "stopped" && phase.value !== "failed" }),
    stopAll: vi.fn(async () => { events.push("processes.stopAll"); }),
  };
  const git = { list: vi.fn(async () => []) };
  const controller = vi.fn<(event: string, details?: Record<string, unknown>) => void>();
  const logs = { ...nullLogWriter, controller, close: vi.fn(async () => { events.push("logs.close"); }) };
  const tests = options.tests === null ? undefined : options.tests ?? {
    registrationSettled: vi.fn(() => true),
    pruneLogs: vi.fn(async () => { events.push("tests.pruneLogs"); }),
    shutdown: vi.fn(async () => { events.push("tests.shutdown"); }),
  };
  const godotWeb = options.godotWeb === null ? undefined : options.godotWeb ?? {
    registrationSettled: vi.fn(() => true),
    forget: vi.fn(async (id: string) => { events.push(`godot.forget:${id}`); }),
    close: vi.fn(async () => { events.push("godot.close"); }),
    status: () => null,
  };
  const service = new ControlService(store as never, git as never, processes as never, logs, undefined, undefined, undefined, undefined,
    tests as never, undefined, undefined, undefined, undefined, godotWeb as never);
  const detached = () => controller.mock.calls.filter(([event]) => event === "registration.detached").map(([, details]) => details);
  return { service, store, processes, phase, logs, controller, tests: tests as Record<string, ReturnType<typeof vi.fn>> | undefined,
    godotWeb: godotWeb as Record<string, ReturnType<typeof vi.fn>> | undefined, events, detached };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("ControlService.tryAcquireRegistration", () => {
  it("holds one registration exclusively and releases only its own hold", () => {
    const { service } = fixture();
    const lease = service.tryAcquireRegistration("web");
    expect(lease).not.toBeNull();
    expect(service.tryAcquireRegistration("web")).toBeNull();
    const other = service.tryAcquireRegistration("api");
    expect(other).not.toBeNull();

    lease!.release();
    lease!.release();
    const again = service.tryAcquireRegistration("web");
    expect(again).not.toBeNull();
    // A stale release of the earlier hold never frees the new one.
    lease!.release();
    expect(service.tryAcquireRegistration("web")).toBeNull();
    again!.release();
    other!.release();
  });

  it("refuses an unsettled runtime, an empty ID and a closing controller", () => {
    const { service, phase } = fixture();
    phase.value = "running";
    expect(service.tryAcquireRegistration("web")).toBeNull();
    phase.value = "stopped";
    expect(service.tryAcquireRegistration("")).toBeNull();
    service.closeAdmission();
    expect(service.tryAcquireRegistration("web")).toBeNull();
  });
});

describe("ControlService.registrationSettled", () => {
  const answer = (value: unknown) => ({ registrationSettled: vi.fn(() => value) });

  it("is settled when both present services answer true and passes the ID to each", () => {
    const tests = answer(true), godotWeb = answer(true);
    const { service } = fixture({ tests, godotWeb });
    expect(service.registrationSettled("web")).toBe(true);
    expect(tests.registrationSettled).toHaveBeenCalledWith("web");
    expect(godotWeb.registrationSettled).toHaveBeenCalledWith("web");
  });

  it("treats an absent service as having no work", () => {
    expect(fixture({ tests: null, godotWeb: null }).service.registrationSettled("web")).toBe(true);
    expect(fixture({ tests: answer(true), godotWeb: null }).service.registrationSettled("web")).toBe(true);
    expect(fixture({ tests: null, godotWeb: answer(true) }).service.registrationSettled("web")).toBe(true);
  });

  it.each([
    ["the test queue has work", answer(false), answer(true)],
    ["Godot Web has work", answer(true), answer(false)],
    ["an answer is not a boolean", answer("true"), answer(true)],
    ["an answer is a promise", answer(true), answer(Promise.resolve(true))],
    ["an answer throws", { registrationSettled: () => { throw new Error("unreadable"); } }, answer(true)],
    ["a present service lacks the answer", {}, answer(true)],
    ["the answer is not a function", { registrationSettled: true }, answer(true)],
    ["reading the answer throws", { get registrationSettled() { throw new Error("unreadable"); } }, answer(true)],
  ])("is unsettled when %s", (_name, tests, godotWeb) => {
    expect(fixture({ tests, godotWeb }).service.registrationSettled("web")).toBe(false);
  });

  it("refuses an empty or non-string ID without asking either service", () => {
    const tests = answer(true), godotWeb = answer(true);
    const { service } = fixture({ tests, godotWeb });
    expect(service.registrationSettled("")).toBe(false);
    expect(service.registrationSettled(7 as never)).toBe(false);
    expect(tests.registrationSettled).not.toHaveBeenCalled();
    expect(godotWeb.registrationSettled).not.toHaveBeenCalled();
  });
});

describe("ControlService.registrationDetached", () => {
  it("waits behind the writer's hold, then cleans up with a minimal log", async () => {
    const remove = vi.spyOn(DashboardQueryService.prototype, "remove");
    const { service, tests, godotWeb, controller, detached } = fixture();
    const lease = service.tryAcquireRegistration("web")!;

    expect(service.registrationDetached("web", "/code/web")).toBeUndefined();
    await settle();
    expect(godotWeb!.forget).not.toHaveBeenCalled();
    expect(tests!.pruneLogs).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();

    lease.release();
    await vi.waitFor(() => expect(detached()).toEqual([{ registrationId: "web", cleanup: "completed" }]));
    expect(remove).toHaveBeenCalledWith("/code/web");
    expect(godotWeb!.forget).toHaveBeenCalledExactlyOnceWith("web");
    expect(tests!.pruneLogs).toHaveBeenCalledOnce();
    expect(JSON.stringify(controller.mock.calls)).not.toContain("/code/web");
    await settle();
    // The cleanup has left the ID's chain.
    expect(service.tryAcquireRegistration("web")).not.toBeNull();
  });

  it("keeps the ID's chain while it runs, so no new hold interleaves with it", async () => {
    const forgetting = gate();
    const forget = vi.fn(async () => { await forgetting.promise; });
    const { service, detached } = fixture({ godotWeb: { registrationSettled: () => true, forget, close: vi.fn(async () => undefined), status: () => null } });
    service.registrationDetached("web", "/code/web");
    await vi.waitFor(() => expect(forget).toHaveBeenCalledOnce());
    expect(service.tryAcquireRegistration("web")).toBeNull();
    expect(service.tryAcquireRegistration("api")).not.toBeNull();

    forgetting.open();
    await vi.waitFor(() => expect(detached()).toHaveLength(1));
    await settle();
    expect(service.tryAcquireRegistration("web")).not.toBeNull();
  });

  it("attempts every step once and logs failures by step name only, without rejecting", async () => {
    vi.spyOn(DashboardQueryService.prototype, "remove").mockImplementation(() => { throw new Error("/secret/cache"); });
    const forget = vi.fn(async () => { throw new Error("/secret/generations"); });
    const pruneLogs = vi.fn(() => { throw new Error("/secret/logs"); });
    const { service, controller, detached } = fixture({
      tests: { registrationSettled: () => true, pruneLogs, shutdown: vi.fn(async () => undefined) },
      godotWeb: { registrationSettled: () => true, forget, close: vi.fn(async () => undefined), status: () => null },
    });
    service.registrationDetached("web", "/code/web");
    await vi.waitFor(() => expect(detached()).toHaveLength(1));
    expect(detached()[0]).toEqual({ registrationId: "web", cleanup: "incomplete", failedSteps: ["dashboard_cache", "godot_web", "test_logs"] });
    expect(forget).toHaveBeenCalledOnce();
    expect(pruneLogs).toHaveBeenCalledOnce();
    expect(JSON.stringify(controller.mock.calls)).not.toContain("secret");
  });

  it("survives a throwing log writer", async () => {
    const { service, controller, godotWeb } = fixture();
    controller.mockImplementation(() => { throw new Error("log closed"); });
    service.registrationDetached("web", "/code/web");
    await vi.waitFor(() => expect(controller).toHaveBeenCalled());
    expect(godotWeb!.forget).toHaveBeenCalledOnce();
    await expect(service.shutdown()).resolves.toBeUndefined();
  });

  it("skips the absent services and an empty repository path", async () => {
    const remove = vi.spyOn(DashboardQueryService.prototype, "remove");
    const { service, detached } = fixture({ tests: null, godotWeb: null });
    service.registrationDetached("web", "");
    await vi.waitFor(() => expect(detached()).toEqual([{ registrationId: "web", cleanup: "completed" }]));
    expect(remove).not.toHaveBeenCalled();
  });

  it("ignores an empty or non-string ID", async () => {
    const { service, controller, godotWeb, tests } = fixture();
    service.registrationDetached("", "/code/web");
    service.registrationDetached(null as never, "/code/web");
    await settle();
    expect(controller).not.toHaveBeenCalled();
    expect(godotWeb!.forget).not.toHaveBeenCalled();
    expect(tests!.pruneLogs).not.toHaveBeenCalled();
  });

  it("starts outside the caller's admission and holds none while cleaning up", async () => {
    const calls: string[] = [];
    let depth = 0;
    // Records which admission calls the cleanup makes; `depth` counts admitted phases it is inside.
    const admission = {
      run: async (operation: () => unknown) => { calls.push("run"); depth += 1; try { return await operation(); } finally { depth -= 1; } },
      detached: async (operation: () => unknown) => { calls.push("detached"); return operation(); },
      idle: async (operation: () => Promise<unknown>, options?: DatabaseAdmissionOptions) => {
        calls.push(`idle:${options?.reserved === true}:${depth}`);
        const held = depth; depth = 0;
        try { return await operation(); } finally { depth = held; }
      },
      tryRun: (operation: () => unknown) => ({ ran: true as const, value: operation() }),
      outside: (operation: () => unknown) => { calls.push("outside"); return operation(); },
    };
    const observed: number[] = [];
    const { service, detached } = fixture({
      admission,
      godotWeb: { registrationSettled: () => true, forget: vi.fn(async () => { observed.push(depth); }), close: vi.fn(async () => undefined), status: () => null },
    });
    service.registrationDetached("web", "/code/web");
    expect(calls[0]).toBe("outside");
    await vi.waitFor(() => expect(detached()).toHaveLength(1));
    // The lifecycle admits its chain entry; the cleanup releases it through a reserved idle.
    expect(calls).toContain("run");
    expect(calls).toContain("idle:true:1");
    expect(observed).toEqual([0]);
  });

  describe("when the lifecycle refuses before the cleanup runs", () => {
    it("cleans up off the chain when no registration has the ID", async () => {
      const { service, store, godotWeb, tests, detached } = fixture();
      service.closeAdmission();
      service.registrationDetached("web", "/code/web");
      await vi.waitFor(() => expect(detached()).toEqual([{ registrationId: "web", cleanup: "completed" }]));
      expect(store.getProject).toHaveBeenCalledWith("web");
      expect(godotWeb!.forget).toHaveBeenCalledExactlyOnceWith("web");
      expect(tests!.pruneLogs).toHaveBeenCalledOnce();
    });

    it.each([
      ["a registration with the ID is present again", () => ({ id: "web" })],
      ["its presence cannot be read", () => { throw new Error("unmappable"); }],
    ])("keeps the Godot Web generations when %s", async (_name, getProject) => {
      const { service, godotWeb, tests, detached } = fixture({ getProject });
      service.closeAdmission();
      service.registrationDetached("web", "/code/web");
      await vi.waitFor(() => expect(detached()).toEqual([{ registrationId: "web", cleanup: "incomplete", skippedSteps: ["godot_web"] }]));
      expect(godotWeb!.forget).not.toHaveBeenCalled();
      expect(tests!.pruneLogs).toHaveBeenCalledOnce();
    });
  });
});

describe("ControlService.shutdown with detach cleanups", () => {
  it("drains a pending cleanup before closing Godot Web, the test queue and the store", async () => {
    const { service, events } = fixture();
    const lease = service.tryAcquireRegistration("web")!;
    service.registrationDetached("web", "/code/web");
    const done = service.shutdown();
    await settle();
    expect(events).not.toContain("godot.close");
    expect(events).not.toContain("tests.shutdown");

    lease.release();
    await done;
    const at = (event: string) => events.indexOf(event);
    expect(at("godot.forget:web")).toBeGreaterThanOrEqual(0);
    expect(at("godot.forget:web")).toBeLessThan(at("godot.close"));
    expect(at("tests.pruneLogs")).toBeLessThan(at("tests.shutdown"));
    expect(at("tests.pruneLogs")).toBeLessThan(at("store.close"));
  });

  it("drains a cleanup scheduled while it is draining", async () => {
    const forgetting = gate();
    const ids: string[] = [];
    const forget = vi.fn(async (id: string) => { ids.push(id); if (id === "web") await forgetting.promise; });
    const close = vi.fn(async () => { ids.push("close"); });
    const { service } = fixture({ godotWeb: { registrationSettled: () => true, forget, close, status: () => null } });
    service.registrationDetached("web", "/code/web");
    await vi.waitFor(() => expect(forget).toHaveBeenCalledOnce());
    const done = service.shutdown();
    service.registrationDetached("api", "/code/api");
    await settle();
    forgetting.open();
    await done;
    expect(ids).toEqual(["web", "api", "close"]);
  });

  it("skips and logs a detach reported after shutdown", async () => {
    const { service, controller, godotWeb, tests } = fixture();
    await service.shutdown();
    service.registrationDetached("web", "/code/web");
    await settle();
    expect(controller).toHaveBeenCalledWith("registration.cleanup_skipped", { registrationId: "web" });
    expect(godotWeb!.forget).not.toHaveBeenCalled();
    expect(tests!.pruneLogs).not.toHaveBeenCalled();
  });
});
