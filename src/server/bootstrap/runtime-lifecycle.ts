import { LifecycleHoldRefused } from "../modules/lifecycle";
import { OperationError, type Lease } from "../modules/operations";
import type { RuntimeEffects, RuntimeEffectsPorts } from "../modules/runtime";
import { localPortInUse } from "../process-manager";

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
 *   the port probe below and the change notification.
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

export interface RuntimeLifecyclePorts {
  hold(registrationId: string, signal: AbortSignal | undefined): Promise<Lease>;
  liveClaim: RuntimeEffects["liveClaim"];
  start: RuntimeEffects["start"];
  restart: RuntimeEffects["restart"];
  stop: RuntimeEffects["stop"];
  switch: RuntimeEffects["switch"];
  forceStop: RuntimeEffects["forceStop"];
  metrics: RuntimeEffects["metrics"];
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
  const effects = service.runtimeEffects({
    git: { listTrees: (repositoryPath, listOptions) => git.listTrees(repositoryPath, listOptions) },
    processes,
    portInUse: options.portInUse ?? localPortInUse,
    changed: changed ? (registrationId: string) => changed(registrationId) : undefined,
  });
  return Object.freeze({
    hold: registrationHold(service),
    liveClaim: (registrationId: string, now: number) => effects.liveClaim(registrationId, now),
    start: (input, gate) => effects.start(input, gate),
    restart: (input, gate) => effects.restart(input, gate),
    stop: (input, gate) => effects.stop(input, gate),
    switch: (input, gate) => effects.switch(input, gate),
    forceStop: (input, gate) => effects.forceStop(input, gate),
    metrics: () => effects.metrics(),
  } satisfies RuntimeLifecyclePorts);
}
