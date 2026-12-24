import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { ProcessManager } from "@/server/process-manager";
import { OwnedProcessGroup } from "@/server/owned-process-group";
import { nullLogWriter } from "@/server/log-writer";
import { lifecycleProof } from "./lifecycle-proof";
import { cleanupStrictRoots, gate, sleep, strictProof } from "./strict-fixture";

// Keep the real manager, lifecycle and gate; replace only OS process/network effects.
vi.mock("node:child_process", async original => ({ ...await original<typeof import("node:child_process")>(),
  spawn: vi.fn(() => Object.assign(new EventEmitter(), { stdout: null, stderr: null, pid: undefined })) }));
vi.mock("node:net", async original => ({ ...await original<typeof import("node:net")>(), createConnection: () => {
  const socket = Object.assign(new EventEmitter(), { setTimeout() {}, destroy() {} });
  queueMicrotask(() => socket.emit("error", new Error("fixture port is closed"))); return socket;
} }));
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); cleanupStrictRoots(); });

describe("PR117 real process completion under admission contention", () => {
  for (const contention of ["ordinary-full", "reserve-full", "timeout"] as const) {
    it.each(["start", "stop", "restart", "switch"] as const)(`completes %s once after ${contention}`, async operation => {
      const f = await strictProof({}, { maxQueued: 32, reservedQueued: 2, admissionTimeoutMs: 1_000 });
      const entered = gate(), finishEffect = gate(), borrowed = gate(), releaseBorrow = gate();
      let armed = false;
      const waitEffect = async () => { if (armed) { armed = false; entered.open(); await finishEffect.opened; } };
      const fetchMock = vi.fn(async () => { if (operation === "start") await waitEffect(); return new Response("ok"); });
      vi.stubGlobal("fetch", fetchMock);
      const stopGroup = vi.spyOn(OwnedProcessGroup.prototype, "stop").mockImplementation(async () => { if (operation !== "start") await waitEffect(); });
      const admission = f.store.admission;
      const processes = new ProcessManager(undefined, nullLogWriter, { admission });
      const x = await lifecycleProof(f, processes);
      try {
        const built = buildOperationsRuntime(x.options);
        if (!built.supported) throw new Error("Missing operations runtime");
        const run = async (action: typeof operation) => {
          const definition = built.registry.get(`runtime.${action}`);
          if (definition?.kind !== "mutation") throw new Error("Missing runtime mutation");
          const minted = await built.mint("api", { bearers: [{ class: "installation_token", secret: x.token }],
            providerSession: null, legacySecret: false, browserHeaders: false }, null, {});
          if (!minted.ok) throw new Error(minted.error.reason);
          return built.runner.run(definition, minted.context, action === "start" || action === "switch" ? x.target : x.registration);
        };
        if (operation !== "start") await expect(run("start")).resolves.toMatchObject({ ok: true, value: { outcome: "completed", occupiesCapacity: true } });
        vi.mocked(spawn).mockClear(); fetchMock.mockClear(); stopGroup.mockClear(); x.publish.mockClear();
        const errors: string[] = [], idle = admission.idle.bind(admission);
        vi.spyOn(admission, "idle").mockImplementation(async (callback, options) => {
          try { return await idle(callback, options); }
          catch (error) { errors.push((error as { code: string }).code); throw error; }
        });
        armed = true;
        let settled = false;
        const pending = run(operation).finally(() => { settled = true; });
        await Promise.race([entered.opened, pending.then(result => { throw new Error(`Effect never entered: ${JSON.stringify(result)}`); })]);
        const storage = f.store.authenticationProviderStorage();
        const hold = storage.borrow(async () => { borrowed.open(); await releaseBorrow.opened; });
        await borrowed.opened;
        const queue = contention === "timeout" ? [] : Array.from({ length: contention === "reserve-full" ? 34 : 32 }, (_, i) =>
          f.store.admission.detached(() => undefined, { reserved: i >= 32 }));
        try {
          expect(f.store.admissionSnapshot().queuedCore).toBe(queue.length);
          finishEffect.open();
          await sleep(contention === "timeout" ? 1_150 : 120);
          expect(processes.snapshot(x.registrationId).phase).toBe(operation === "start" ? "running" : "stopped");
          expect(settled).toBe(false);
          if (contention === "reserve-full") expect(errors).toContain("queue_full");
          if (contention === "timeout") expect(errors).toContain("admission_timeout");
          releaseBorrow.open(); await hold; await Promise.all(queue);
          expect(await pending).toMatchObject({ ok: true, value: { action: operation, outcome: "completed", error: null,
            occupiesCapacity: operation !== "stop", capacity: { used: operation === "stop" ? 0 : 1 } } });
          expect(spawn).toHaveBeenCalledTimes(operation === "stop" ? 0 : 1);
          expect(stopGroup).toHaveBeenCalledTimes(operation === "start" ? 0 : 1);
          expect(fetchMock).toHaveBeenCalledTimes(operation === "stop" ? 0 : 1);
          expect(processes.snapshot(x.registrationId).phase).toBe(operation === "stop" ? "stopped" : "running");
          expect(processes.statusSummary(x.registrationId).ownsProcess).toBe(operation !== "stop");
          expect(x.publish).toHaveBeenCalledWith({ kinds: ["runtime", "reservation"], registrationIds: [x.registrationId] });
          expect(x.publish).toHaveBeenCalledTimes(operation === "switch" ? 3 : operation === "restart" ? 2 : 1);
          if (operation !== "stop") expect(await f.run(() => f.store.listWorktreeLaunches(x.registrationId))).toHaveProperty(f.root);
        } finally {
          finishEffect.open(); releaseBorrow.open(); await hold; await Promise.allSettled(queue); await pending;
        }
      } finally {
        finishEffect.open(); releaseBorrow.open();
        await x.close();
      }
    });
  }
});
