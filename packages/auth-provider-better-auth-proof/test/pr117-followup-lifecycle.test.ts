import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { lifecycleProof, simulatedRuntime } from "./lifecycle-proof";
import { cleanupStrictRoots, gate, strictProof } from "./strict-fixture";

afterEach(() => { vi.restoreAllMocks(); cleanupStrictRoots(); });

async function fixture() {
  const x = await lifecycleProof(await strictProof());
  await x.listen(buildOperationsRuntime(x.options));
  return x;
}

describe("PR117 completed lifecycle effects", () => {
  for (const cause of ["rotation", "maintenance"] as const) {
    const refusal = {
      status: cause === "rotation" ? 401 : 503,
      body: { error: { reason: cause === "rotation" ? "credential_no_longer_valid" : "release_not_eligible", effect: "committed" } },
    };
    it.each(["start", "stop", "restart", "switch"] as const)(`retains completed %s evidence and notification after ${cause}, without a new unauthorized effect`, async operation => {
      const x = await fixture(), entered = gate(), resume = gate();
      const runtime = simulatedRuntime(x, operation !== "start");
      const pause = async () => {
        entered.open();
        await x.f.store.admission.idle(() => resume.opened);
      };
      const start = vi.spyOn(x.processes, "start").mockImplementation(async (_project, _path, beforeSpawn) => {
        beforeSpawn!(); runtime.started(); await pause();
      });
      const stop = runtime.stop.mockImplementationOnce(async () => { runtime.stopped(); await pause(); });
      const pending = x.call(`runtime.${operation}`, operation === "start" || operation === "switch" ? x.target : x.registration);
      try {
        await Promise.race([entered.opened, pending.then(answer => { throw new Error(`Effect never entered: ${answer.status}`); })]);
        if (cause === "rotation") await x.f.run(() => x.authentication.rotateToken("fixture"));
        else x.maintain();
        resume.open();
        expect(await pending).toMatchObject(refusal);
        expect(start).toHaveBeenCalledTimes(operation === "start" ? 1 : 0);
        expect(stop).toHaveBeenCalledTimes(operation === "start" ? 0 : 1);
        expect(x.processes.statusSummary(x.registrationId)).toMatchObject({
          phase: operation === "start" ? "running" : "stopped", ownsProcess: operation === "start",
        });
        const launches = await x.f.run(() => x.f.store.listWorktreeLaunches(x.registrationId));
        if (operation === "start") expect(launches).toHaveProperty(x.f.root);
        else expect(launches).not.toHaveProperty(x.f.root);
        expect(x.publish).toHaveBeenCalledExactlyOnceWith({ kinds: ["runtime", "reservation"], registrationIds: [x.registrationId] });
      } finally { resume.open(); await x.close(); }
    });

    it.each(["acquire", "release", "force_release"] as const)(`notifies a completed claim %s before denying the caller after ${cause}`, async action => {
      const x = await fixture();
      try {
        const session = await x.openSession();
        let input: object = x.target;
        if (action !== "acquire") {
          const acquired = await x.call("claim.acquire", x.target, session);
          expect(acquired).toMatchObject({ status: 200, body: { claimId: expect.any(String) } });
          input = { ...x.registration, claimId: acquired.body.claimId };
          x.publish.mockClear();
        }
        // Claim writes and their notification are synchronous in one admitted phase.
        // Invalidate immediately after the write, ahead of the runner's release decision.
        x.publish.mockImplementationOnce(() => {
          if (cause === "rotation") x.authentication.rotateToken("fixture");
          else x.maintain();
        });
        const reply = await x.call(`claim.${action}`, input, action === "force_release" ? undefined : session);
        expect(reply).toMatchObject(refusal);
        const { claim } = await x.slot();
        if (action === "acquire") expect(claim).toMatchObject({ ...x.target, holder: { binding: { path: "installation_token" } } });
        else expect(claim).toBeNull();
        expect(x.publish).toHaveBeenCalledExactlyOnceWith({ kinds: ["runtime", "reservation"], registrationIds: [x.registrationId] });
        expect(x.processes.statusSummary(x.registrationId).ownsProcess).toBe(false);
      } finally { await x.close(); }
    });
  }
});
