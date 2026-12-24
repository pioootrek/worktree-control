import type { DatabaseAdmission } from "@/server/database-admission";
import type { LaunchCommandResolver } from "@/server/launch-command";
import type { ClaimHolder, ClaimSlotPort } from "@/server/state-store";
import type { Project, RuntimePhase, RuntimeResourceMetrics, RuntimeSnapshot, ServerCapacityStatus } from "@/shared/contracts";
import type { ProjectLifecycle } from "../lifecycle";
import { OperationError } from "../operations";

/**
 * The runtime effects of the operations runtime (D3-5, joint claims and
 * runtime cutover variant A): `runtime.start`, `runtime.restart`,
 * `runtime.stop`, `runtime.switch`, `runtime.force_stop` and the samples of
 * `runtime.metrics`. The operation definitions (operations module) own
 * authorization, input, the claim pin, the gate and the receipt; this class
 * owns the order of the steps, their preflight refusals and their actual
 * outcome.
 *
 * Every mutation runs outside admission, from an `idle` effect, while the
 * caller holds the registration's lifecycle hold (`ProjectLifecycle.holdRegistration`,
 * the one coordination that serializes runtime changes, claim changes, test
 * admission and cache maintenance). It takes its own admitted phases.
 *
 * Rechecks. Immediately before every irreversible step (the spawn, inside the
 * process manager's synchronous `beforeSpawn`; the signal of a stop; the
 * claim's move in a switch) the effect calls `gate.decideNow()` on its own
 * stack, inside one synchronous admitted section, and with the phase time it
 * returns compares the exact pin with the store (`claimSlots().recheck`), then
 * does the step in that same section. A runner refusal is rethrown unchanged;
 * a store answer that disagrees with an allowing decision is
 * `internal`/`claim_store_disagreed`, nothing spawned or signalled.
 *
 * Every mutation declares its commit point (`gate.commit()`, once, after its
 * own preflight refusals and before its first irreversible step). A stop or
 * force stop with no owned process tree and no transition in progress
 * returns `noop` without committing; the definitions commit it on a fresh
 * decision. Refusals before the commit point, all with nothing changed:
 *
 * | Reason | Category |
 * | --- | --- |
 * | registration gone | `not_found`/`resource_not_found` |
 * | launch preset `none` | `conflict`/`no_managed_server` |
 * | the caller's claim pins another worktree (start, restart) | `conflict`/`claim_worktree_mismatch` |
 * | starting or stopping; start while a server is owned elsewhere or failed with an owned process | `conflict`/`runtime_busy` |
 * | not a discovered, not prunable worktree of the registration | `conflict`/`worktree_unavailable` |
 * | the Git listing failed | `unavailable`/`worktree_discovery_failed` (retry) |
 * | the cache of the worktree is being deleted, on behalf of any registration (start, restart, switch) | `conflict`/`worktree_busy` |
 * | the port is occupied while no owned process holds it | `conflict`/`port_in_use` (an occupied port never proves ownership) |
 * | no free capacity slot | `busy`/`capacity_exhausted` (retry) |
 * | the signal aborted | `unavailable`/`request_cancelled` (retry) |
 *
 * Past the commit point a refusal of `gate.recheck()` or `gate.decideNow()`
 * is rethrown (the runner reports it with effect `committed`: earlier steps
 * happened, the refused one did not begin). A verified process failure is a
 * returned `outcome: "failed"` with a safe code: a stop whose cleanup is
 * unconfirmed (`cleanup_unconfirmed`), a launch that failed with no owned
 * process left (`port_in_use`, `startup_timeout`, `process_exit`, ...). A
 * state that cannot be verified (a failed launch that still owns a process
 * tree) rejects with `internal`/`runtime_state_unverified`, an unknown
 * outcome. A retry under the same idempotency key replays the retained
 * result, so a completed stop or spawn is never repeated.
 */

/** The exact claim slot state the decision resolved; the store must still match it before each step. */
export interface RuntimeClaimPin {
  readonly registrationId: string;
  /** The slot's version at resolution (0: no slot row). */
  readonly version: number;
  /** The live claim, or null when the slot is empty. */
  readonly claimId: string | null;
  /** Its holder (the whole coordination session reference), null when empty. */
  readonly holder: ClaimHolder | null;
  /** Its pinned worktree, null when empty. */
  readonly worktreePath: string | null;
}

/** The store's answer to the claim move of a switch, as `slotSwitched` takes it. */
export interface RuntimeSlotSwitchAnswer {
  readonly slotVersion: number;
  readonly claim: { readonly claimId: string; readonly worktreePath: string; readonly version: number } | null;
}

/** What the operation definitions hand an effect; structurally the operations module's `RuntimeEffectGate`. */
export interface RuntimeEffectGate {
  readonly signal: AbortSignal | undefined;
  /** The commit point, once, a fresh decision; after the preflight refusals and before the first irreversible step. */
  commit(): Promise<void>;
  /** A fresh decision in its own admitted phase, between steps. */
  recheck(): Promise<void>;
  /** A synchronous fresh decision at a new clock sample; call only inside an admitted synchronous section. */
  decideNow(): { readonly now: number };
  /**
   * `runtime.switch` only: the store's answer of the claim's move, reported
   * synchronously right after the store answered, before any further gate
   * call. Absent on the other gates; may throw (`claim_store_disagreed`).
   */
  slotSwitched?(answer: RuntimeSlotSwitchAnswer): void;
}

export type RuntimeEffectAction = "start" | "restart" | "stop" | "switch" | "force_stop";

/** The internal, retained result of one runtime mutation. */
export interface RuntimeEffectResult {
  readonly registrationId: string;
  readonly action: RuntimeEffectAction;
  readonly outcome: "completed" | "noop" | "failed";
  /** Non-null exactly when `outcome` is `failed`. */
  readonly error: { readonly code: string } | null;
  readonly runtime: { readonly phase: RuntimePhase; readonly worktreePath: string | null; readonly startedAt: string | null };
  /** Whether a stop step ran (it may have failed; see `error`). */
  readonly stopped: boolean;
  /** Whether a spawn happened. */
  readonly spawned: boolean;
  /** The claim after the effect: the moved one for a switch, the pinned one otherwise; null when the slot is empty. */
  readonly claim: { readonly claimId: string; readonly worktreePath: string; readonly version: number } | null;
  /** The slot version after the effect: the store's answer for a switch, the pin's otherwise (0 for force stop). */
  readonly slotVersion: number;
  readonly occupiesCapacity: boolean;
  readonly capacity: { readonly enabled: boolean; readonly limit: number | null; readonly used: number; readonly available: number | null };
}

export interface RuntimeMetricsSample {
  readonly registrationId: string;
  readonly resources: RuntimeResourceMetrics;
}

/** The process manager surface the effects use. */
export interface RuntimeProcesses {
  snapshot(projectId: string): RuntimeSnapshot;
  statusSummary?(projectId: string): { phase: RuntimePhase; worktreePath: string | null; ownsProcess: boolean; failureCode: string | null };
  start(project: Project, worktreePath: string, beforeSpawn?: () => void): Promise<void>;
  stop(projectId: string): Promise<void>;
}

export interface RuntimeEffectsPorts {
  /** The store's core admission. */
  admission: Pick<DatabaseAdmission, "run">;
  store: {
    getProject(id: string): Project | null;
    listProjects(): Project[];
    updateProjectLaunch(id: string, launch: Pick<Project, "tlsMode" | "tlsKeyPath" | "tlsCertPath" | "tlsCaPath" | "executable" | "args">, actor?: string): unknown;
    setSelectedWorktree(id: string, path: string, actor?: string): unknown;
    /** Audit evidence: `worktree.launched` (the launch history) and `runtime.force_stopped`. */
    recordProjectEvent(projectId: string, eventType: string, actor: string, details: unknown): void;
    claimSlots(): Pick<ClaimSlotPort, "readSlot" | "recheck" | "switchWorktree">;
  };
  /** The Git listing only; never a status read. */
  git: { listTrees(repositoryPath: string, options: { signal?: AbortSignal }): Promise<ReadonlyArray<{ path: string; prunable: boolean }>> };
  processes: RuntimeProcesses;
  commands: Pick<LaunchCommandResolver, "resolve">;
  lifecycle: Pick<ProjectLifecycle, "acquireCapacity" | "releaseCapacity" | "capacityStatus" | "underMaintenance">;
  /** Whether something accepts connections on the port; outside admission, bounded. */
  portInUse(port: number, signal: AbortSignal | undefined): Promise<boolean>;
  /** Change notification of a registration (runtime and claim kinds); may throw, never reaches the caller. */
  changed?(registrationId: string): unknown;
}

/** History points a metrics sample may carry. */
const METRICS_HISTORY_LIMIT = 120;
/**
 * Registrations one metrics read samples: the registration catalog's limit
 * (`PROJECT_CATALOG_REGISTRATION_LIMIT`, `PROJECT_CREATION_REGISTRATION_LIMIT`).
 * More is refused, never truncated, so the last registrations are never silently left out.
 */
export const RUNTIME_METRICS_ROW_LIMIT = 5000;
const FAILURE_CODE = /^[a-z][a-z0-9_]{0,63}$/;
const LAUNCH_FAILURES: ReadonlySet<string> = new Set([
  "port_in_use", "missing_dev_script", "missing_dependency", "invalid_arguments", "missing_executable", "resource_limit",
  "startup_timeout", "process_exit", "launch_failed",
]);

const refuse = (category: "conflict" | "not_found", reason: string) => new OperationError(category, reason);
const cancelled = () => new OperationError("unavailable", "request_cancelled", { retry: "retry" });
const internal = (reason: string) => new OperationError("internal", reason);

interface ServerState { phase: RuntimePhase; worktreePath: string | null; owned: boolean }

/** The audit actor of a runtime write when the definitions give none. */
const DEFAULT_ACTOR = "operations:runtime";

export class RuntimeEffects {
  readonly #ports: RuntimeEffectsPorts;

  constructor(ports: RuntimeEffectsPorts) {
    for (const key of ["admission", "store", "git", "processes", "commands", "lifecycle"] as const) {
      if (!ports?.[key]) throw new TypeError(`Runtime effects need ${key}.`);
    }
    if (typeof ports.portInUse !== "function") throw new TypeError("Runtime effects need a port probe.");
    this.#ports = ports;
  }

  /** `runtime.start`: declared commit point, after the preflight refusals. */
  async start(input: { registrationId: string; worktreePath: string; pin: RuntimeClaimPin; actor?: string }, gate: RuntimeEffectGate): Promise<RuntimeEffectResult> {
    const { registrationId, worktreePath, pin } = input;
    this.#pinFor(registrationId, pin);
    const { project, server } = await this.#read(registrationId, gate);
    if (project.launchPreset === "none") throw refuse("conflict", "no_managed_server");
    if (pin.claimId !== null && pin.worktreePath !== worktreePath) throw refuse("conflict", "claim_worktree_mismatch");
    if (server.phase === "starting" || server.phase === "stopping") throw refuse("conflict", "runtime_busy");
    const running = server.owned && server.phase === "running" && server.worktreePath === worktreePath;
    if (server.owned && !running) throw refuse("conflict", "runtime_busy");
    await this.#requireWorktree(project, worktreePath, gate);
    if (running) {
      // Nothing to do; the commit point still decides, and the result is the observed state.
      await this.#commit(gate);
      return this.#result(registrationId, "start", "noop", null, { stopped: false, spawned: false, pin });
    }
    await this.#requirePortFree(project, gate);
    const launched = await this.#withCapacity(project, worktreePath, async () => {
      await this.#commit(gate);
      return this.#launch(registrationId, worktreePath, pin, gate, input.actor, true);
    });
    return this.#result(registrationId, "start", launched.failure ? "failed" : "completed", launched.failure, { stopped: false, spawned: launched.spawned, pin });
  }

  /** `runtime.restart`: declared; the stop is past the point. Keeps the capacity slot and the claim. */
  async restart(input: { registrationId: string; pin: RuntimeClaimPin; actor?: string }, gate: RuntimeEffectGate): Promise<RuntimeEffectResult> {
    const { registrationId, pin } = input;
    this.#pinFor(registrationId, pin);
    const { project, server } = await this.#read(registrationId, gate);
    if (project.launchPreset === "none") throw refuse("conflict", "no_managed_server");
    if (server.phase === "starting" || server.phase === "stopping") throw refuse("conflict", "runtime_busy");
    const target = server.owned ? server.worktreePath : project.selectedWorktreePath;
    if (target === null) throw refuse("conflict", "worktree_unavailable");
    if (pin.claimId !== null && pin.worktreePath !== target) throw refuse("conflict", "claim_worktree_mismatch");
    await this.#requireWorktree(project, target, gate);
    if (!server.owned) await this.#requirePortFree(project, gate);
    const done = await this.#withCapacity(project, target, async () => {
      await this.#commit(gate);
      if (server.owned) {
        const failure = await this.#stopStep(registrationId, pin, gate);
        if (failure) return { failure, stopped: true, spawned: false };
      }
      // The claim's absence (or the holder's claim) is decided again after the stop, before the start.
      await gate.recheck();
      const launched = await this.#launch(registrationId, target, pin, gate, input.actor, false);
      return { failure: launched.failure, stopped: server.owned, spawned: launched.spawned };
    });
    return this.#result(registrationId, "restart", done.failure ? "failed" : "completed", done.failure, { stopped: done.stopped, spawned: done.spawned, pin });
  }

  /** `runtime.stop`: declared, committed right before the stop step. Stops only the verified owned process tree; the claim stays. */
  async stop(input: { registrationId: string; pin: RuntimeClaimPin }, gate: RuntimeEffectGate): Promise<RuntimeEffectResult> {
    this.#pinFor(input.registrationId, input.pin);
    return this.#stopOperation(input.registrationId, input.pin, gate, "stop");
  }

  /**
   * `runtime.force_stop`: declared as stop, no claim predicate. Never signals
   * an unverified process, never releases a claim. A stop step that ran is
   * audited as `runtime.force_stopped` with its actor and outcome.
   */
  async forceStop(input: { registrationId: string; actor?: string }, gate: RuntimeEffectGate): Promise<RuntimeEffectResult> {
    const result = await this.#stopOperation(input.registrationId, null, gate, "force_stop");
    if (result.stopped) {
      await this.#evidence(input.registrationId, "runtime.force_stopped", input.actor, { outcome: result.outcome, errorCode: result.error?.code ?? null });
    }
    return result;
  }

  /**
   * `runtime.switch`: declared. After the stop and its recheck, the store
   * moves the selected worktree and the holder's claim in one write
   * (`claimSlots().switchWorktree`); with an empty slot none is created.
   */
  async switch(input: { registrationId: string; worktreePath: string; pin: RuntimeClaimPin; actor?: string }, gate: RuntimeEffectGate): Promise<RuntimeEffectResult> {
    const { registrationId, worktreePath, pin } = input;
    this.#pinFor(registrationId, pin);
    const { project, server } = await this.#read(registrationId, gate);
    if (project.launchPreset === "none") throw refuse("conflict", "no_managed_server");
    if (server.phase === "starting" || server.phase === "stopping") throw refuse("conflict", "runtime_busy");
    await this.#requireWorktree(project, worktreePath, gate);
    if (!server.owned) await this.#requirePortFree(project, gate);
    const done = await this.#withCapacity(project, worktreePath, async () => {
      await this.#commit(gate);
      if (server.owned) {
        const failure = await this.#stopStep(registrationId, pin, gate);
        if (failure) return { failure, stopped: true, spawned: false, pin, moved: null };
      }
      await gate.recheck();
      const moved = await this.#admitted(() => {
        const { now } = gate.decideNow();
        const answer: unknown = this.#ports.store.claimSlots().switchWorktree({
          registrationId, expectedVersion: pin.version, claimId: pin.claimId, holder: pin.holder, now, worktreePath, by: input.actor ?? DEFAULT_ACTOR,
        });
        const outcome = (answer as { outcome?: unknown } | null)?.outcome;
        if (outcome === "clock_reversal") throw internal("claim_clock_reversal");
        if (outcome !== "switched") throw internal("claim_store_disagreed");
        const { version, claim } = answer as { version: unknown; claim: unknown };
        if (!Number.isSafeInteger(version) || (version as number) < 0) throw internal("claim_store_disagreed");
        const movedClaim = claim === null ? null : this.#claimOf(claim);
        gate.slotSwitched?.(Object.freeze({ slotVersion: version as number, claim: movedClaim }));
        return { version: version as number, claim: movedClaim };
      });
      this.#changed(registrationId);
      const next: RuntimeClaimPin = Object.freeze({
        registrationId, version: moved.version, claimId: moved.claim?.claimId ?? null, holder: moved.claim ? pin.holder : null,
        worktreePath: moved.claim?.worktreePath ?? null,
      });
      const launched = await this.#launch(registrationId, worktreePath, next, gate, input.actor, false);
      return { failure: launched.failure, stopped: server.owned, spawned: launched.spawned, pin: next, moved };
    });
    return this.#result(registrationId, "switch", done.failure ? "failed" : "completed", done.failure, {
      stopped: done.stopped, spawned: done.spawned, pin: done.pin,
      ...(done.moved ? { slotVersion: done.moved.version, claim: done.moved.claim } : {}),
    });
  }

  /**
   * The live claim of the registration's slot at `now`, or null: synchronous,
   * inside the caller's admitted phase. The definitions build the pin from it.
   */
  liveClaim(registrationId: string, now: number): { claimId: string; worktreePath: string; version: number; holder: ClaimHolder } | null {
    const slot = this.#ports.store.claimSlots().readSlot(registrationId, now);
    const claim = slot?.claim ?? null;
    if (claim === null) return null;
    return Object.freeze({ claimId: claim.claimId, worktreePath: claim.worktreePath, version: claim.version, holder: claim.holder });
  }

  /**
   * `runtime.metrics`: synchronous, inside the read's admitted phase. Every
   * registration, at most {@link RUNTIME_METRICS_ROW_LIMIT}; more is
   * `internal`/`runtime_metrics_limit_exceeded`.
   */
  metrics(): readonly RuntimeMetricsSample[] {
    const projects = this.#ports.store.listProjects();
    if (projects.length > RUNTIME_METRICS_ROW_LIMIT) throw internal("runtime_metrics_limit_exceeded");
    const rows: RuntimeMetricsSample[] = [];
    for (const project of projects) {
      const resources = this.#ports.processes.snapshot(project.id).resources;
      rows.push(Object.freeze({
        registrationId: project.id,
        resources: Object.freeze({ ...resources, history: resources.history.slice(-METRICS_HISTORY_LIMIT).map(point => ({ ...point })) }),
      }));
    }
    return Object.freeze(rows);
  }

  async #stopOperation(registrationId: string, pin: RuntimeClaimPin | null, gate: RuntimeEffectGate, action: "stop" | "force_stop"): Promise<RuntimeEffectResult> {
    const server = await this.#admitted(() => this.#server(registrationId));
    if (!server.owned && server.phase !== "starting" && server.phase !== "stopping") {
      // Nothing to stop and nothing touched: the definitions commit the noop on a fresh decision.
      return this.#result(registrationId, action, "noop", null, { stopped: false, spawned: false, pin });
    }
    await this.#commit(gate);
    const failure = await this.#stopStep(registrationId, pin, gate);
    return this.#result(registrationId, action, failure ? "failed" : "completed", failure, { stopped: true, spawned: false, pin });
  }

  /**
   * The stop step: the last decision and the store's pin comparison, then the
   * signal, on one synchronous admitted stack. A failed cleanup is a safe
   * code; the process manager keeps the group owned so capacity stays held.
   */
  async #stopStep(registrationId: string, pin: RuntimeClaimPin | null, gate: RuntimeEffectGate): Promise<string | null> {
    let decided = false;
    try {
      // The admitted operation awaits the stop, so the manager's own idle wait stays inside it.
      await this.#ports.admission.run(() => {
        const { now } = gate.decideNow();
        if (pin) this.#recheck(pin, now);
        decided = true;
        return this.#ports.processes.stop(registrationId);
      });
    } catch (error) {
      // A refusal of the last decision or of the pin: nothing was signalled.
      if (!decided) throw error;
      this.#changed(registrationId);
      const code = this.#failureCode(registrationId);
      return code && code !== "process_exit" ? code : "cleanup_unconfirmed";
    }
    this.#changed(registrationId);
    return null;
  }

  /**
   * Updates the launch command and selection, then spawns with the last
   * decision and pin comparison inside the process manager's `beforeSpawn`,
   * and waits for readiness. Answers the failure code of a verified failed
   * launch; rethrows a refusal of the gate; rejects on an unverified state.
   */
  async #launch(registrationId: string, worktreePath: string, pin: RuntimeClaimPin, gate: RuntimeEffectGate, actor: string | undefined, select: boolean):
    Promise<{ failure: string | null; spawned: boolean }> {
    let spawned = false;
    let refusal: unknown;
    const project = await this.#admitted(() => {
      const { now } = gate.decideNow();
      this.#recheck(pin, now);
      const current = this.#project(registrationId);
      const launch = this.#ports.commands.resolve(worktreePath, current.port, current.launchPreset, {
        mode: current.tlsMode, keyPath: current.tlsKeyPath, certPath: current.tlsCertPath, caPath: current.tlsCaPath,
      }, { projectId: registrationId, godotWeb: current.godotWeb });
      if (current.executable !== launch.executable || JSON.stringify(current.args) !== JSON.stringify(launch.args)) {
        this.#ports.store.updateProjectLaunch(registrationId, {
          tlsMode: launch.tls.mode, tlsKeyPath: launch.tls.keyPath, tlsCertPath: launch.tls.certPath, tlsCaPath: launch.tls.caPath,
          executable: launch.executable, args: launch.args,
        }, actor ?? DEFAULT_ACTOR);
      }
      if (select && current.selectedWorktreePath !== worktreePath) this.#ports.store.setSelectedWorktree(registrationId, worktreePath, actor ?? DEFAULT_ACTOR);
      return this.#project(registrationId);
    });
    try {
      await this.#ports.admission.run(() => this.#ports.processes.start(project, worktreePath, () => {
        try {
          const { now } = gate.decideNow();
          this.#recheck(pin, now);
          this.#requireUnmaintained(worktreePath);
        } catch (error) {
          refusal = error;
          throw error;
        }
        spawned = true;
      }));
    } catch (error) {
      if (refusal !== undefined) throw refusal;
      this.#changed(registrationId);
      const state = await this.#admitted(() => this.#server(registrationId));
      // A failed launch is reported only when no owned process tree remains; anything else is unknown.
      if (state.owned) throw internal("runtime_state_unverified");
      const code = this.#failureCode(registrationId);
      return { failure: code && LAUNCH_FAILURES.has(code) ? code : "launch_failed", spawned };
    }
    // The launch history (`listWorktreeLaunches`, the worktree's last launch) records each successful start.
    await this.#evidence(registrationId, "worktree.launched", actor, { worktreePath });
    this.#changed(registrationId);
    return { failure: null, spawned };
  }

  #recheck(pin: RuntimeClaimPin, now: number): void {
    let same: unknown;
    try {
      same = this.#ports.store.claimSlots().recheck({ registrationId: pin.registrationId, expectedVersion: pin.version, claimId: pin.claimId, holder: pin.holder, now });
    } catch (error) {
      if (error instanceof OperationError) throw error;
      throw internal("claim_store_disagreed");
    }
    if (same !== true) throw internal("claim_store_disagreed");
  }

  async #read(registrationId: string, gate: RuntimeEffectGate): Promise<{ project: Project; server: ServerState }> {
    if (gate.signal?.aborted) throw cancelled();
    return this.#admitted(() => ({ project: this.#project(registrationId), server: this.#server(registrationId) }));
  }

  async #requireWorktree(project: Project, worktreePath: string, gate: RuntimeEffectGate): Promise<void> {
    if (gate.signal?.aborted) throw cancelled();
    let trees: unknown;
    try {
      trees = await this.#ports.git.listTrees(project.repositoryPath, { signal: gate.signal ?? new AbortController().signal });
    } catch {
      if (gate.signal?.aborted) throw cancelled();
      throw new OperationError("unavailable", "worktree_discovery_failed", { retry: "retry" });
    }
    if (gate.signal?.aborted) throw cancelled();
    if (!Array.isArray(trees)) throw internal("invalid_worktree_listing");
    if (!trees.some(tree => tree?.path === worktreePath && tree?.prunable === false)) throw refuse("conflict", "worktree_unavailable");
  }

  /** Synchronous, admitted: a deletion that began before this step excludes it, and a later one finds the starting server. */
  #requireUnmaintained(worktreePath: string): void {
    if (this.#ports.lifecycle.underMaintenance(worktreePath)) throw refuse("conflict", "worktree_busy");
  }

  async #requirePortFree(project: Project, gate: RuntimeEffectGate): Promise<void> {
    let busy: unknown;
    try { busy = await this.#ports.portInUse(project.port, gate.signal); } catch {
      if (gate.signal?.aborted) throw cancelled();
      throw internal("port_probe_failed");
    }
    if (gate.signal?.aborted) throw cancelled();
    if (busy !== false) throw refuse("conflict", "port_in_use");
  }

  /**
   * Runs `body` with a pending capacity slot for a (re)start (a server
   * already counted keeps its own) and gives the pending slot back on every
   * exit, before the caller samples the receipt: a server that failed with
   * no owned process then occupies nothing, while one whose cleanup is
   * unconfirmed still occupies its slot through its owned process.
   */
  async #withCapacity<T>(project: Project, worktreePath: string, body: () => Promise<T>): Promise<T> {
    await this.#admitted(() => {
      this.#requireUnmaintained(worktreePath);
      try { this.#ports.lifecycle.acquireCapacity(project); } catch {
        throw new OperationError("busy", "capacity_exhausted", { retry: "retry" });
      }
    });
    try {
      return await body();
    } finally {
      this.#ports.lifecycle.releaseCapacity(project.id);
    }
  }

  async #commit(gate: RuntimeEffectGate): Promise<void> {
    if (typeof gate.commit !== "function") throw internal("commit_point_missing");
    await gate.commit();
  }

  #pinFor(registrationId: string, pin: RuntimeClaimPin): void {
    if (!pin || pin.registrationId !== registrationId || !Number.isSafeInteger(pin.version) || pin.version < 0
      || (pin.claimId === null) !== (pin.holder === null) || (pin.claimId === null) !== (pin.worktreePath === null)) throw internal("claim_pin_invalid");
  }

  #claimOf(value: unknown): { claimId: string; worktreePath: string; version: number } {
    const { claimId, worktreePath, version } = (value ?? {}) as Record<string, unknown>;
    if (typeof claimId !== "string" || typeof worktreePath !== "string" || !Number.isSafeInteger(version)) throw internal("claim_store_disagreed");
    return Object.freeze({ claimId, worktreePath, version: version as number });
  }

  #project(registrationId: string): Project {
    const project = this.#ports.store.getProject(registrationId);
    if (!project) throw refuse("not_found", "resource_not_found");
    return project;
  }

  /** Only a verified owned process tree counts as owned; an occupied port never does. */
  #server(registrationId: string): ServerState {
    const summary = this.#ports.processes.statusSummary?.(registrationId);
    if (summary) return { phase: summary.phase, worktreePath: summary.worktreePath, owned: summary.ownsProcess === true };
    const snapshot = this.#ports.processes.snapshot(registrationId);
    return { phase: snapshot.phase, worktreePath: snapshot.worktreePath, owned: snapshot.pid !== null };
  }

  #failureCode(registrationId: string): string | null {
    try {
      const code = this.#ports.processes.snapshot(registrationId).failure?.code;
      return typeof code === "string" && FAILURE_CODE.test(code) ? code : null;
    } catch {
      return null;
    }
  }

  /** Optional evidence of a step that already happened: a failed write never changes its outcome. */
  async #evidence(registrationId: string, eventType: string, actor: string | undefined, details: Record<string, unknown>): Promise<void> {
    try {
      await this.#admitted(() => this.#ports.store.recordProjectEvent(registrationId, eventType, actor ?? DEFAULT_ACTOR, details));
    } catch { /* evidence only */ }
  }

  #changed(registrationId: string): void {
    try { void Promise.resolve(this.#ports.changed?.(registrationId)).catch(() => undefined); } catch { /* notification never decides */ }
  }

  #admitted<T>(operation: () => T): Promise<T> {
    return this.#ports.admission.run(operation) as Promise<T>;
  }

  async #result(
    registrationId: string, action: RuntimeEffectAction, outcome: RuntimeEffectResult["outcome"], failure: string | null,
    facts: { stopped: boolean; spawned: boolean; pin: RuntimeClaimPin | null; slotVersion?: number; claim?: RuntimeEffectResult["claim"] },
  ): Promise<RuntimeEffectResult> {
    return this.#admitted(() => {
      const snapshot = this.#ports.processes.snapshot(registrationId);
      const status: ServerCapacityStatus = this.#ports.lifecycle.capacityStatus();
      const pin = facts.pin;
      const claim = facts.claim !== undefined ? facts.claim
        : pin && pin.claimId !== null && pin.worktreePath !== null ? Object.freeze({ claimId: pin.claimId, worktreePath: pin.worktreePath, version: pin.version }) : null;
      return Object.freeze({
        registrationId, action, outcome,
        error: outcome === "failed" ? Object.freeze({ code: failure && FAILURE_CODE.test(failure) ? failure : "runtime_operation_failed" }) : null,
        runtime: Object.freeze({ phase: snapshot.phase, worktreePath: snapshot.worktreePath, startedAt: snapshot.startedAt }),
        stopped: facts.stopped, spawned: facts.spawned, claim,
        slotVersion: facts.slotVersion ?? pin?.version ?? 0,
        occupiesCapacity: status.holders.some(holder => holder.projectId === registrationId),
        capacity: Object.freeze({ enabled: status.enabled, limit: status.limit, used: status.used, available: status.available }),
      });
    });
  }
}
