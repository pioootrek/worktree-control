import { randomUUID } from "node:crypto";
import type { ControlService } from "./control-service";
import type { RuntimeClaimPin, RuntimeEffectGate, RuntimeEffectResult, RuntimeEffects, RuntimeProcesses } from "./modules/runtime";
import type { ClaimHolder, ClaimSlotPort } from "./state-store";

/**
 * Test support (D3-5): the facade's runtime effects as the runtime
 * operations drive them, for suites that need a managed server in a given
 * state. Every step runs under the registration's lifecycle hold
 * (`ControlService.holdRegistration`) with the slot's current pin and a gate
 * that always allows, standing in for the runner's (whose decisions the
 * operations module covers). Git answers the given worktrees, the port is
 * free. Nothing here writes to the store directly.
 */
export type RuntimeFixtureAction = "start" | "restart" | "stop" | "switch" | "force_stop";

/** An allowing gate at the real clock; `calls` records the gate calls in order. */
export function allowingGate(): RuntimeEffectGate & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    signal: undefined, calls,
    async commit() { calls.push("commit"); },
    async recheck() { calls.push("recheck"); },
    decideNow() { calls.push("decide"); return { now: Date.now() }; },
    slotSwitched() { calls.push("slot-switched"); },
  };
}

/** The pin of the registration's claim slot now, as the definitions read it. */
export function runtimePin(store: { claimSlots(): Pick<ClaimSlotPort, "readSlot"> }, registrationId: string): RuntimeClaimPin {
  const slot = store.claimSlots().readSlot(registrationId, Date.now());
  const claim = slot?.claim ?? null;
  return { registrationId, version: slot?.version ?? 0, claimId: claim?.claimId ?? null, holder: claim?.holder ?? null, worktreePath: claim?.worktreePath ?? null };
}

/** Runs `body` under the registration's lifecycle hold, as every runtime mutation does. */
export async function underHold<T>(service: Pick<ControlService, "holdRegistration">, registrationId: string, body: () => Promise<T>): Promise<T> {
  const lease = await service.holdRegistration(registrationId);
  try { return await body(); } finally { lease.release(); }
}

/** The effects of `service` over `processes`, Git answering `trees(repositoryPath)`, and a free port. */
export function runtimeEffectsOf(service: Pick<ControlService, "runtimeEffects">, processes: RuntimeProcesses,
  trees: (repositoryPath: string) => ReadonlyArray<{ path: string; prunable: boolean }>): RuntimeEffects {
  return service.runtimeEffects({
    git: { listTrees: async repositoryPath => trees(repositoryPath).map(tree => ({ path: tree.path, prunable: tree.prunable })) },
    processes, portInUse: async () => false,
  });
}

/**
 * One runtime step of `registrationId` with `effects`: start and switch need
 * `worktreePath`. The pin is read in its own admitted phase, as the runner
 * reads it, so the step also runs under strict database admission. Resolves
 * with the effect's result, rejects with its refusal.
 */
export function runtimeStep(service: Pick<ControlService, "holdRegistration" | "admission">, store: { claimSlots(): Pick<ClaimSlotPort, "readSlot"> }, effects: RuntimeEffects,
  registrationId: string, action: RuntimeFixtureAction, worktreePath?: string, actor = "installation"): Promise<RuntimeEffectResult> {
  return underHold(service, registrationId, async () => {
    const gate = allowingGate(), pin = await service.admission.run(() => runtimePin(store, registrationId));
    const target = (): string => {
      if (worktreePath === undefined) throw new TypeError(`A ${action} needs a worktree.`);
      return worktreePath;
    };
    switch (action) {
      case "start": return effects.start({ registrationId, worktreePath: target(), pin, actor }, gate);
      case "restart": return effects.restart({ registrationId, pin, actor }, gate);
      case "stop": return effects.stop({ registrationId, pin }, gate);
      case "switch": return effects.switch({ registrationId, worktreePath: target(), pin, actor }, gate);
      default: return effects.forceStop({ registrationId, actor }, gate);
    }
  });
}

/** A live session claim of `worktreePath` written straight through the store's claim slot port, as `claim.acquire` stores one. */
export function sessionClaimFixture(store: { claimSlots(): Pick<ClaimSlotPort, "acquire"> }, registrationId: string, worktreePath: string,
  holder: ClaimHolder = fixtureHolder()): string {
  const claimId = randomUUID();
  const answer = store.claimSlots().acquire({ registrationId, claimId, worktreePath, reason: "fixture", holder, ttlMs: 30 * 60_000, now: Date.now() });
  if (answer.outcome !== "acquired") throw new Error(`The fixture claim was not acquired: ${answer.outcome}.`);
  return claimId;
}

/** A fresh agent-token coordination session reference. */
export function fixtureHolder(): ClaimHolder {
  return { id: randomUUID(), generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: randomUUID(), generation: 1 } };
}
