import { createServer } from "node:net";
import { describe, expect, it } from "vitest";

import { LifecycleHoldRefused, ProjectLifecycle } from "../modules/lifecycle";
import { localPortInUse, registrationHold, runtimeLifecycle } from "./runtime-lifecycle";

/** D3-5: the bootstrap adapter of the runtime effects: the hold's refusals, construction checks and the port probe. */
async function refusal(promise: Promise<unknown>): Promise<unknown> {
  try { await promise; } catch (error) { return error; }
  throw new Error("expected a refusal");
}

describe("registration hold adapter", () => {
  it("maps the lifecycle's refusals to the operations' and releases at most once", async () => {
    const cases: Array<[unknown, object]> = [
      [new LifecycleHoldRefused("cancelled"), { category: "unavailable", reason: "request_cancelled", retry: "retry" }],
      [new LifecycleHoldRefused("closing"), { category: "unavailable", reason: "controller_closing" }],
      [new Error("anything"), { category: "internal", reason: "lifecycle_hold_failed" }],
    ];
    for (const [error, expected] of cases) {
      expect(await refusal(registrationHold({ holdRegistration: async () => { throw error; } })("reg", undefined))).toMatchObject(expected);
    }
    let releases = 0;
    const lease = await registrationHold({ holdRegistration: async () => ({ release: () => { releases += 1; } }) })("reg", undefined);
    lease.release();
    lease.release();
    expect(releases).toBe(1);
  });

  it("holds through the controller's lifecycle chain", async () => {
    const lifecycle = new ProjectLifecycle({
      getProject: () => null, listProjects: () => [], authorizeReservation: () => null, getServerCapacitySettings: () => ({ enabled: false, limit: 1 }),
    }, { snapshot: () => ({ phase: "stopped", pid: null }) } as never);
    const hold = registrationHold(lifecycle);
    const first = await hold("reg", undefined);
    const controller = new AbortController();
    const second = hold("reg", controller.signal);
    controller.abort();
    expect(await refusal(second)).toMatchObject({ category: "unavailable", reason: "request_cancelled" });
    first.release();
  });
});

describe("runtime lifecycle ports", () => {
  it("refuses a missing service, Git reader or process manager at construction", () => {
    const service = { holdRegistration: async () => ({ release: () => undefined }), runtimeEffects: () => ({}) as never };
    const git = { listTrees: async () => [] };
    const processes = { snapshot: () => ({}) as never, start: async () => undefined, stop: async () => undefined };
    expect(() => runtimeLifecycle({ service: {} as never, git, processes })).toThrow(TypeError);
    expect(() => runtimeLifecycle({ service, git: {} as never, processes })).toThrow(TypeError);
    expect(() => runtimeLifecycle({ service, git, processes: { snapshot: processes.snapshot } as never })).toThrow(TypeError);
    expect(Object.keys(runtimeLifecycle({ service, git, processes })).sort())
      .toEqual(["forceStop", "hold", "liveClaim", "metrics", "restart", "start", "stop", "switch"]);
  });
});

describe("local port probe", () => {
  it("sees a listening port, not a closed one, and refuses a value that is no TCP port", async () => {
    const server = createServer();
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    expect(await localPortInUse(port, undefined)).toBe(true);
    await new Promise<void>(resolve => server.close(() => resolve()));
    expect(await localPortInUse(port, undefined)).toBe(false);
    await expect(localPortInUse(0, undefined)).rejects.toThrow(TypeError);
    const aborted = new AbortController();
    aborted.abort();
    expect(await localPortInUse(port, aborted.signal)).toBe(false);
  });
});
