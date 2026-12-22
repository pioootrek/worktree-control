import { LifecycleHoldRefused } from "../modules/lifecycle";
import { OperationError, type Lease, type StoredPrincipal } from "../modules/operations";
import type { RuntimeClaimPin, RuntimeEffectGate, RuntimeEffectResult, RuntimeEffects, RuntimeEffectsPorts } from "../modules/runtime";
import { localPortInUse } from "../process-manager";
import { claimAuditActor } from "./claims";

export { localPortInUse };

/**
 * The runtime and lifecycle ports of the operations runtime (D3-5, joint
 * claims and runtime cutover variant A), as the operations definitions take
 * them (`createRuntimeOperations` for `runtime.*`, and `hold` for the claim
 * slot changes).
 *
 * - `hold`: the registration's lifecycle hold (`ProjectLifecycle.holdRegistration`
 *   through the service): the one lock chain runtime changes, claim changes,
 *   test admission and cache maintenance share. A closing controller is
 *   `unavailable`/`controller_closing`; an abort while queued is
 *   `unavailable`/`request_cancelled` (retry). Exactly one hold per mutation:
 *   every `runtime.*` mutation and `claim.renew`, `claim.release`,
 *   `claim.force_release` take it in their `acquire`; `claim.acquire` takes it
 *   inside its preparation (`claimPorts`), never twice.
 * - `start`, `restart`, `stop`, `switch`, `forceStop`, `liveClaim`, `metrics`:
 *   the service's {@link RuntimeEffects} over its store, launch resolver and
 *   lifecycle capacity, with this controller's Git reader, process manager,
 *   the port probe below and the change notification. The definitions pass
 *   the acting stored principal (`by`); the audit actor of the launch and
 *   selection writes, the launch history of a start, restart or switch, a
 *   switch's move and the audit of a force stop is {@link claimAuditActor}
 *   of it (`account:<ID>`, `installation`, `operator`), computed before the
 *   effect starts, so a principal the store cannot record refuses with
 *   `internal`/`invalid_audit_actor` and nothing done.
 */
export interface RuntimeLifecycleService {
  holdRegistration(id: string, signal?: AbortSignal): Promise<{ release(): void }>;
  runtimeEffects(ports: Pick<RuntimeEffectsPorts, "git" | "processes" | "portInUse" | "changed">): RuntimeEffects;
}

export interface RuntimeLifecycleOptions {
  service: RuntimeLifecycleService;
  git: RuntimeEffectsPorts["git"];
  processes: RuntimeEffectsPorts["processes"];
  /** Registration change notification (runtime and claim kinds); never reaches the caller. */
  changed?(registrationId: string): unknown;
  /** The port probe; {@link localPortInUse} by default. */
  portInUse?: RuntimeEffectsPorts["portInUse"];
}

/** A runtime step as the definitions hand it (`RuntimeStepInput` of the operations module). */
export interface RuntimeLifecycleStep { readonly registrationId: string; readonly pin: RuntimeClaimPin; readonly by: StoredPrincipal }
/** A step with its destination (`RuntimeTargetInput`). */
export interface RuntimeLifecycleTarget extends RuntimeLifecycleStep { readonly worktreePath: string }

/** Structurally the operations module's `RuntimeOperationPorts`. */
export interface RuntimeLifecyclePorts {
  hold(registrationId: string, signal: AbortSignal | undefined): Promise<Lease>;
  liveClaim: RuntimeEffects["liveClaim"];
  start(input: RuntimeLifecycleTarget, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  restart(input: RuntimeLifecycleStep, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  stop(input: RuntimeLifecycleStep, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  switch(input: RuntimeLifecycleTarget, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  forceStop(input: { readonly registrationId: string; readonly by: StoredPrincipal }, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  metrics: RuntimeEffects["metrics"];
  /** The change notification this adapter was built with (absent when none), for the claim ports of the same composition. */
  readonly changed?: (registrationId: string) => void;
}

/** The hold with the operations' refusals. */
export function registrationHold(service: Pick<RuntimeLifecycleService, "holdRegistration">):
  (registrationId: string, signal: AbortSignal | undefined) => Promise<Lease> {
  if (typeof service?.holdRegistration !== "function") throw new TypeError("The lifecycle hold needs the service.");
  return async (registrationId, signal) => {
    let lease: { release(): void };
    try { lease = await service.holdRegistration(registrationId, signal); } catch (error) {
      if (error instanceof LifecycleHoldRefused) {
        throw error.reason === "cancelled"
          ? new OperationError("unavailable", "request_cancelled", { retry: "retry" })
          : new OperationError("unavailable", "controller_closing");
      }
      throw new OperationError("internal", "lifecycle_hold_failed");
    }
    let released = false;
    return Object.freeze({ release: () => { if (released) return; released = true; lease.release(); } });
  };
}

/** The ports over `options`. Construction builds the effects once and touches no store method. */
export function runtimeLifecycle(options: RuntimeLifecycleOptions): RuntimeLifecyclePorts {
  const { service, git, processes } = options ?? ({} as RuntimeLifecycleOptions);
  if (typeof service?.runtimeEffects !== "function") throw new TypeError("Runtime lifecycle needs the service.");
  if (typeof git?.listTrees !== "function") throw new TypeError("Runtime lifecycle needs a Git reader.");
  if (typeof processes?.start !== "function" || typeof processes.stop !== "function" || typeof processes.snapshot !== "function") {
    throw new TypeError("Runtime lifecycle needs the process manager.");
  }
  const changed = options.changed;
  if (changed !== undefined && typeof changed !== "function") throw new TypeError("The runtime change notification must be a function.");
  /** Total: a throw or a rejected promise of the notification never reaches the effect. */
  const publish = changed === undefined ? undefined : (registrationId: string): void => {
    try {
      const returned: unknown = changed(registrationId);
      if (typeof returned === "object" && returned !== null && typeof (returned as { then?: unknown }).then === "function") {
        Promise.resolve(returned).catch(() => undefined);
      }
    } catch { /* best effort */ }
  };
  const effects = service.runtimeEffects({
    git: { listTrees: (repositoryPath, listOptions) => git.listTrees(repositoryPath, listOptions) },
    processes,
    portInUse: options.portInUse ?? localPortInUse,
    changed: publish,
  });
  const step = (input: RuntimeLifecycleStep) => ({ registrationId: input.registrationId, pin: input.pin, actor: claimAuditActor(input.by) });
  const target = (input: RuntimeLifecycleTarget) => ({ ...step(input), worktreePath: input.worktreePath });
  return Object.freeze({
    hold: registrationHold(service),
    liveClaim: (registrationId: string, now: number) => effects.liveClaim(registrationId, now),
    // The actor is computed before the effect is called: an unrecordable principal refuses with nothing started.
    start: async (input, gate) => effects.start(target(input), gate),
    restart: async (input, gate) => effects.restart(step(input), gate),
    // A stop writes nothing to audit: the acting principal is not needed.
    stop: async (input, gate) => effects.stop({ registrationId: input.registrationId, pin: input.pin }, gate),
    switch: async (input, gate) => effects.switch(target(input), gate),
    // A force stop is audited with its actor.
    forceStop: async (input, gate) => effects.forceStop({ registrationId: input.registrationId, actor: claimAuditActor(input.by) }, gate),
    metrics: () => effects.metrics(),
    ...(publish ? { changed: publish } : {}),
  } satisfies RuntimeLifecyclePorts);
}
