import { describe, expect, it } from "vitest";
import { workerRecoveryOperationIds, type WorkerRecoveryOperationId } from "@/shared/contracts/worker-recovery-operations";
import type { WorkerRecoveryAttemptDto, WorkerRecoveryAuditDto } from "@/shared/contracts/worker-recovery-results";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import type { Operation } from "./operation";
import { createWorld, presented } from "./operations-fixture";
import { OperationRunner } from "./runner";
import { createWorkerRecoveryOperations } from "./worker-recovery";
import type { WorkerRecoveryOperationPorts } from "./worker-recovery-ports";

const INSPECT = "worker.recovery_inspect", RECONCILE = "worker.recovery_reconcile", BOOT = "22222222-2222-4222-8222-222222222222";
const audit: WorkerRecoveryAuditDto = { operationId: "operation", attemptId: "attempt", principalId: "operator", authenticationMethod: "local_lock", reconciledAt: "2026-12-26T10:00:00.000Z",
  boot: BOOT, processExit: "same-host-different-boot", artifacts: "retained-excluded" };
const attempt: WorkerRecoveryAttemptDto = { attemptId: "attempt", localRunId: "run", workerId: "worker", lastPhase: "uncertain", cleanup: "unknown", acknowledgedSequence: 1,
  blocked: true, recoverable: true, code: "recovery_ready_after_reboot", provenance: null, recovery: null };
const inputs: Record<WorkerRecoveryOperationId, object> = { [INSPECT]: { attemptId: "attempt" }, [RECONCILE]: { attemptId: "attempt", operationId: "operation" } };
const effectOf = (id: WorkerRecoveryOperationId) => id === RECONCILE ? "not_started" as const : null;
const refusal = (category: string, reason: string, effect: PublicOperationError["effect"]) => ({ ok: false, error: { category, reason, effect } });

function fixture(configured = true) {
  const world = createWorld(), calls: string[] = [];
  const hooks: { beforeCommit?: () => void; committed?: () => void; answer?: (raw: object) => unknown } = {};
  const answered = <T extends object>(raw: T): T => (hooks.answer ? hooks.answer(raw) : raw) as T;
  const ports: WorkerRecoveryOperationPorts = {
    inspect() { calls.push("inspect"); return answered({ attempts: [attempt], truncated: false }); },
    reconcile(_input, commit) { calls.push("assess"); hooks.beforeCommit?.(); commit(); calls.push("effect"); hooks.committed?.(); return answered(audit); },
  };
  const definitions = createWorkerRecoveryOperations(configured ? ports : undefined), runner = new OperationRunner(world.runtime());
  const call = (id: WorkerRecoveryOperationId, context: AuthenticationContext, input: object = inputs[id]) =>
    runner.run(definitions[id] as unknown as Operation<unknown, unknown, object>, context, input);
  const offline = (held = () => true, mode: "open" | "token" | "better-auth" = "better-auth") => mintOfflineContext({ mode, lockHeld: held });
  return { world, calls, hooks, definitions, call, offline };
}

describe("worker recovery", () => {
  it("needs the installation's workers:manage and names no resource", () => {
    const { definitions } = fixture();
    expect(Object.keys(definitions).sort()).toEqual([...workerRecoveryOperationIds].sort());
    for (const id of workerRecoveryOperationIds) {
      expect(definitions[id].requirement, id).toEqual({ require: { kind: "installation", permission: "workers:manage" } });
      expect((definitions[id].resources as (input: object) => object)(inputs[id]), id).toEqual({});
    }
    expect(definitions[RECONCILE]).toMatchObject({ kind: "mutation", retain: true, effect: { mode: "admitted", commitPoint: "declared" } });
  });

  it("is absent from every listener, for full authority too, whatever the input", async () => {
    const f = fixture();
    f.world.verifier.register(null, "anonymous_installation", "anonymous-installation", { kind: "installation" });
    const contexts = [f.world.operator(), f.world.installation().context, f.world.installation("api").context, f.world.installation("worker").context,
      f.world.boundary("open", "mcp").mint(presented()), f.world.boundary("open", "api").mint(presented())];
    for (const id of workerRecoveryOperationIds) for (const context of contexts) for (const input of [inputs[id], { invalid: true }]) {
      expect(await f.call(id, context, input), `${id} ${context.listener}`).toMatchObject(refusal("not_found", "operation_not_registered", effectOf(id)));
    }
    expect(f.calls).toEqual([]);
  });

  it("answers the operator that holds the lock, in every mode", async () => {
    const f = fixture();
    for (const mode of ["open", "token", "better-auth"] as const) {
      expect(await f.call(INSPECT, f.offline(undefined, mode))).toMatchObject({ ok: true, value: { attempts: [attempt], truncated: false } });
      expect(await f.call(RECONCILE, f.offline(undefined, mode))).toMatchObject({ ok: true, value: audit });
    }
  });

  it("refuses without the lock before a port runs, and a lock lost before the commit point before the effect", async () => {
    const f = fixture();
    expect(() => f.offline(() => false)).toThrow("offline_lock_not_held");
    for (const id of workerRecoveryOperationIds) {
      let held = true;
      const context = f.offline(() => held); held = false;
      expect(await f.call(id, context), id).toMatchObject({ ok: false, error: { effect: effectOf(id) } });
    }
    expect(f.calls).toEqual([]);
    let held = true;
    f.hooks.beforeCommit = () => { held = false; };
    expect(await f.call(RECONCILE, f.offline(() => held))).toMatchObject(refusal("unauthenticated", "offline_lock_not_held", "not_started"));
    expect(f.calls).toEqual(["assess"]);
  });

  it("reports a refusal before the commit as not started and a failure after it as unknown, without its message", async () => {
    const before = fixture();
    before.hooks.beforeCommit = () => { throw new OperationError("conflict", "recovery_same_boot_unconfirmed"); };
    expect(await before.call(RECONCILE, before.offline())).toMatchObject(refusal("conflict", "recovery_same_boot_unconfirmed", "not_started"));
    const after = fixture();
    after.hooks.committed = () => { throw new Error("EACCES /srv/secret"); };
    const failed = await after.call(RECONCILE, after.offline());
    expect(failed).toMatchObject({ ok: false, error: { category: "outcome_unknown", effect: "unknown", retry: "inspect_first" } });
    expect(JSON.stringify(failed)).not.toContain("secret");
  });

  it("releases no answer about another attempt or with a field outside the result", async () => {
    const wrong: Array<[WorkerRecoveryOperationId, (raw: object) => unknown]> = [
      [INSPECT, () => ({ attempts: [], truncated: false })], [INSPECT, () => ({ attempts: [{ ...attempt, attemptId: "other" }], truncated: false })],
      [INSPECT, () => ({ attempts: [{ ...attempt, signature: "/srv/secret" }], truncated: false })], [INSPECT, async raw => raw],
      [RECONCILE, raw => ({ ...raw, attemptId: "other" })], [RECONCILE, raw => ({ ...raw, operationId: "other" })], [RECONCILE, raw => ({ ...raw, credentialId: "/srv/secret" })],
    ];
    for (const [id, answer] of wrong) {
      const f = fixture(); f.hooks.answer = answer;
      const failed = await f.call(id, f.offline());
      expect(failed.ok, `${id} ${String(answer)}`).toBe(false); expect(JSON.stringify(failed)).not.toContain("secret");
    }
  });

  it("refuses invalid input and a composition without ports with fixed codes", async () => {
    const f = fixture(), bare = fixture(false);
    for (const id of workerRecoveryOperationIds) {
      expect(await f.call(id, f.offline(), { attemptId: "../secret" }), id).toMatchObject(refusal("invalid_request", "invalid_worker_recovery_input", effectOf(id)));
      expect(await bare.call(id, bare.offline()), id).toMatchObject(refusal("unavailable", "worker_recovery_unavailable", effectOf(id)));
    }
    expect(f.calls).toEqual([]);
  });
});
