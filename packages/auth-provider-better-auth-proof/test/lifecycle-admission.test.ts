import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenAdminSocket, requestAdminSocket } from "@/server/admin-socket";
import { authenticationAdminHandler } from "@/server/authentication-admin";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import { ProcessManager } from "@/server/process-manager";
import type { ProofFaultInjection } from "../src/index";
import { lifecycleProof, simulatedRuntime } from "./lifecycle-proof";
import { cleanupStrictRoots, closeStrictProof, gate, pauseProvisioning, sleep, strictProof } from "./strict-fixture";
import { addRegistration, installationActor } from "../../../tests/support/stored-state";

afterEach(() => { vi.restoreAllMocks(); cleanupStrictRoots(); });

async function readinessFixture(beforeSpawnWait = false) {
  const faults: ProofFaultInjection = {}, f = await strictProof(faults);
  const x = await lifecycleProof(f);
  await x.listen(buildOperationsRuntime(x.options));
  const runtime = simulatedRuntime(x);
  const entered = gate(), ready = gate(), spawned = vi.fn();
  const start = vi.spyOn(x.processes, "start").mockImplementation(async (_project, _path, beforeSpawn) => {
    const spawn = () => { beforeSpawn!(); spawned(); runtime.started(); };
    if (!beforeSpawnWait) spawn();
    entered.open();
    await f.store.admission.idle(() => ready.opened);
    if (beforeSpawnWait) spawn();
  });
  async function begin(session?: string) {
    const pending = x.call("runtime.start", x.target, session);
    await Promise.race([entered.opened, pending.then(answer => { throw new Error(`Start never entered: ${answer.status}`); })]);
    return { pending };
  }
  return { ...x, faults, ready, start, stop: runtime.stop, spawned, begin };
}

describe("project lock and strict database admission ordering", () => {
  // A release has to name a live claim at the initial decision. Queue the two
  // competitors separately, with the appropriate initial slot in each case.
  for (const action of ["acquire", "force_release"] as const) {
    it.each([[false, false], [true, false], [true, true]])(`serializes HTTP claim.${action} behind a start and revalidates waits (rotation: %s, before spawn: %s)`, async (rotate, beforeSpawnWait) => {
      const x = await readinessFixture(beforeSpawnWait);
      const { f, authentication, service, registrationId, ready } = x;
      const initialActor = await f.run(() => installationActor(f.store));
      const adminHandler = authenticationAdminHandler({ authentication, closeMcpSessions: async () => undefined, disconnectEvents: () => undefined });
      const adminPath = join(f.root, "readiness-admin.sock");
      const admin = await listenAdminSocket(adminPath, value => f.store.admission.run(() => adminHandler(value)));
      let hold: ReturnType<typeof pauseProvisioning> | undefined;
      try {
        const session = await x.openSession();
        if (action === "force_release") {
          expect(await x.call("claim.acquire", x.target, session)).toMatchObject({ status: 200 });
          x.publish.mockClear();
        }
        const original = await x.slot();
        const slots = await f.run(() => f.store.claimSlots());
        vi.spyOn(f.store, "claimSlots").mockReturnValue(slots);
        const write = vi.spyOn(slots, action === "acquire" ? "acquire" : "forceRelease");
        const { pending } = await x.begin(session);
        const waiting = vi.spyOn(service, "holdRegistration");
        let settled = false;
        const competitor = (action === "acquire" ? x.call("claim.acquire", x.target, session)
          : x.call("claim.force_release", { ...x.registration, claimId: original.claim!.claimId }))
          .finally(() => { settled = true; });
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
        hold = pauseProvisioning(f, x.faults, "rollback");
        await hold.paused;
        expect(write).not.toHaveBeenCalled();
        expect(settled).toBe(false);
        expect(f.store.admissionSnapshot()).toMatchObject({ providerActive: true, coreActive: 0, queuedCore: 0 });
        const rotated = rotate ? requestAdminSocket(adminPath, { command: "token rotate" }) : Promise.resolve();
        if (rotate) await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedCore).toBe(1));
        hold.resume(); await hold.pending; await rotated;
        expect(await f.run(() => installationActor(f.store).credentialId === initialActor.credentialId)).toBe(!rotate);
        expect(write).not.toHaveBeenCalled();
        expect(x.publish).not.toHaveBeenCalled();
        ready.open();
        const [operation, claim] = await Promise.all([pending, competitor]);
        if (rotate) {
          expect(operation).toMatchObject({ status: 401, body: { error: { reason: "credential_no_longer_valid", effect: "committed" } } });
          expect(claim).toMatchObject({ status: 401, body: { error: { reason: "credential_no_longer_valid", effect: "not_started" } } });
          expect(await x.slot()).toEqual(original);
          expect(write).not.toHaveBeenCalled();
        } else {
          expect(operation).toMatchObject({ status: 200, body: { outcome: "completed", occupiesCapacity: true } });
          expect(claim).toMatchObject({ status: 200, body: { registrationId, claimId: expect.any(String) } });
          expect(write).toHaveBeenCalledOnce();
          expect(x.publish.mock.invocationCallOrder[0]).toBeLessThan(write.mock.invocationCallOrder[0]);
          const current = await x.slot();
          if (action === "acquire") expect(current.claim?.claimId).toBe(claim.body.claimId);
          else expect(current.claim).toBeNull();
        }
        expect(x.spawned).toHaveBeenCalledTimes(beforeSpawnWait ? 0 : 1);
        expect(x.start).toHaveBeenCalledOnce();
        expect(x.processes.statusSummary(registrationId).ownsProcess).toBe(!beforeSpawnWait);
      } finally {
        ready.open(); hold?.resume(); await hold?.pending; await admin.close(); await x.close();
      }
    });
  }

  it("serializes two operations without retaining admission in a project-lock wait, lets the provider run during readiness, and drains accepted work", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults);
    const project = await f.run(() => addRegistration(f.store, { name: "lifecycle", repositoryPath: f.root, port: 3895, executable: "node", args: [] }));
    const lifecycle = new ProjectLifecycle(f.store, new ProcessManager()), ready = gate(), reached = gate();
    const effects: string[] = [];
    const first = lifecycle.serialized(project.id, async () => {
      expect(f.store.getProject(project.id)?.name).toBe("lifecycle"); effects.push("first-start"); reached.open();
      await f.store.admission.idle(() => ready.opened);
      effects.push("first-finish"); f.store.recordProjectEvent(project.id, "fixture.first", "test", {});
    });
    await reached.opened;
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const second = lifecycle.serialized(project.id, async () => {
        expect(f.store.getProject(project.id)?.name).toBe("lifecycle"); effects.push("second"); f.store.recordProjectEvent(project.id, "fixture.second", "test", {});
      });
      await sleep(20); expect(effects).toEqual(["first-start"]);
      // Second is waiting on the project, not holding a database participant.
      expect(f.store.admissionSnapshot()).toMatchObject({ providerActive: true, coreActive: 0, queuedCore: 0 });
      lifecycle.closeAdmission();
      await expect(lifecycle.serialized(project.id, async () => { effects.push("forbidden"); })).rejects.toThrow("zamykany");
      let drained = false; const draining = lifecycle.closeAndDrain().then(() => { drained = true; });
      ready.open(); await sleep(20); expect(drained).toBe(false);
      hold.resume(); await hold.pending; await Promise.all([first, second, draining]);
      expect(effects).toEqual(["first-start", "first-finish", "second"]); expect(drained).toBe(true);
      expect(f.store.admissionSnapshot()).toMatchObject({ coreActive: 0, queuedCore: 0 });
    } finally { ready.open(); hold.resume(); await hold.pending; await first; await lifecycle.closeAndDrain(); await closeStrictProof(f); }
  });

  it("rejects SQL in a concurrent joined branch while its sibling idles; detached branches remain independently admitted", async () => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults), idle = gate(), resume = gate();
    let waiting!: Promise<unknown>;
    const root = f.run(async () => {
      waiting = f.store.admission.run(async () => { await f.store.admission.idle(async () => { idle.open(); await resume.opened; }); });
      await idle.opened;
      // Intentional contract probe: a shared participant is sequential across idle.
      expect(() => f.store.listProjects()).toThrow(expect.objectContaining({ code: "unadmitted" }));
      await waiting;
    });
    await idle.opened;
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      let executions = 0;
      const independent = f.store.admission.detached(() => { executions++; return f.store.listProjects(); });
      resume.open(); await sleep(20); expect(executions).toBe(0);
      hold.resume(); await hold.pending; expect(await independent).toEqual([]); await root;
      expect(executions).toBe(1);
    } finally { resume.open(); hold.resume(); await hold.pending; await root; await closeStrictProof(f); }
  });

  it("drains the granted start but refuses queued and new holds during service shutdown", async () => {
    const x = await readinessFixture();
    const { f, service, ready, registrationId } = x;
    const { pending } = await x.begin();
    const queued = expect(service.holdRegistration(registrationId)).rejects.toMatchObject({ reason: "closing" });
    const hold = pauseProvisioning(f, x.faults, "rollback");
    let shutdown: Promise<void> | undefined;
    try {
      await hold.paused;
      let closed = false;
      shutdown = service.shutdown().then(() => { closed = true; });
      await expect(service.holdRegistration(registrationId)).rejects.toMatchObject({ reason: "closing" });
      expect(existsSync(`${f.path}.owner.lock`)).toBe(true);
      ready.open(); await sleep(20); expect(closed).toBe(false);
      hold.resume(); await hold.pending;
      await queued;
      expect(await pending).toMatchObject({ status: 200, body: { outcome: "completed" } });
      await shutdown;
      expect(x.start).toHaveBeenCalledOnce();
      expect(x.stop).toHaveBeenCalledExactlyOnceWith(registrationId);
      expect(x.processes.statusSummary(registrationId).ownsProcess).toBe(false);
      expect(existsSync(`${f.path}.owner.lock`)).toBe(false);
    } finally { ready.open(); hold.resume(); await hold.pending; await x.close(shutdown); }
  });

  it("refuses the completed start receipt when a foreign session takes the slot during readiness", async () => {
    const x = await readinessFixture();
    const { f, ready, registrationId } = x;
    const { pending } = await x.begin();
    const hold = pauseProvisioning(f, x.faults, "rollback");
    try {
      await hold.paused;
      // Inject an independent state change while the start holds the lifecycle lock.
      const claimId = randomUUID();
      const changed = f.run(() => f.store.claimSlots().acquire({ ...x.target, claimId, reason: "fixture takeover",
        holder: { id: randomUUID(), generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: randomUUID(), generation: 1 } },
        ttlMs: 60_000, now: Date.now() }));
      ready.open(); hold.resume(); await hold.pending;
      expect(await changed).toMatchObject({ outcome: "acquired" });
      expect(await pending).toMatchObject({ status: 409, body: { error: { reason: "claim_held_by_another_session", effect: "committed" } } });
      expect((await x.slot()).claim?.claimId).toBe(claimId);
      expect(x.start).toHaveBeenCalledOnce();
      expect(x.processes.statusSummary(registrationId)).toMatchObject({ phase: "running", ownsProcess: true });
      expect(await f.run(() => f.store.listWorktreeLaunches(registrationId))).toHaveProperty(f.root);
    } finally { ready.open(); hold.resume(); await hold.pending; await x.close(); }
  });
});
