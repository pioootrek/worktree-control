import { isClaimId, isClaimInstant, isClaimWorktreePath } from "@/shared/contracts/claims";
import type { ProjectId } from "@/shared/contracts/operations";
import {
  isRuntimeRegistrationId, parseRuntimeInput, runtimeActionOf, runtimeOperationIds,
  type RuntimeAction, type RuntimeInput, type RuntimeMutationId, type RuntimeOperationId,
} from "@/shared/contracts/runtime-operations";
import {
  RUNTIME_ERROR_CODE, runtimeMetricsSampleOf, runtimePhases, runtimeResultKeys, runtimeResultOf,
  type RuntimeMetricsResult, type RuntimeMetricsSample, type RuntimePhaseValue, type RuntimeReceipt,
} from "@/shared/contracts/runtime-results";
import { claimSlotRef } from "./claim-address";
import { copySession, sameSession, type CoordinationSessionRef } from "./coordination-binding";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { IdleCommitScope, IdleEffectScope, Lease, MutationOperation, PhaseScope, ReadOperation, RecheckPhase } from "./operation";
import type { ReleaseContext } from "./release";
import {
  allOf, claimHolderIfClaimed, collection, onProject, sameProject,
  type OperationRequirement, type ResolvedResource, type ResolvedResources, type ResourceRef, type StoredPrincipal,
} from "./requirements";
import { resolveAll } from "./resolver";
import { absorb, isThenable } from "./synchronous";

/**
 * The six runtime operations of the operations surface (D3-5; dispositions
 * sections 3.4 and 4.1, owner decisions `42019833` and `fb1567d5`):
 * `runtime.start`, `runtime.restart`, `runtime.stop`, `runtime.switch`,
 * `runtime.force_stop` and `runtime.metrics`. The composition builds them
 * once over bootstrap's lifecycle adapter and registers them for the API,
 * unix and MCP listeners (never `runtime.force_stop` on MCP) and the online
 * CLI; never the worker or an offline context.
 *
 * A claim is protection, not permission. The four ordinary mutations need
 * `runtime:control` on the registration and `claim_holder_if_claimed` on its
 * claim slot: with no claim anyone holding the permission acts, with a claim
 * only its holder's coordination session does, full authority included. No
 * claim is required anywhere and none is created. `runtime.force_stop` needs
 * `runtime:administer`, is refused to agents and is never on MCP: only a human
 * stops a server another session claimed, and it does not release the claim.
 *
 * | Operation | Requirement | Commit | Transitions | Not on |
 * | --- | --- | --- | --- | --- |
 * | start, restart, stop | `runtime:control` on `registration`, `claim_holder_if_claimed` on `slot`, `same_project` | declared | none | `worker`, `offline` |
 * | switch | as start | declared | `slot` (the claim moves with the server) | `worker`, `offline` |
 * | force stop | `runtime:administer` on `registration`; agents never | declared | none | `mcp`, `worker`, `offline` |
 * | metrics | `collection(project:read)` | read | - | `worker`, `offline` |
 *
 * `slot` is the registration's claim slot (`project_claim`, its ID the
 * registration ID). Every mutation retains its result.
 *
 * Commit points. The dispositions give `runtime.stop` and
 * `runtime.force_stop` an entry commit point. Both declare theirs here
 * instead, a contract adjustment for the lead: every mutation takes an
 * optional `expectedMappingVersion`, and the stop reads the claim pin and
 * takes a fresh decision immediately before it signals anything. With an
 * entry point each of those refusals would be reported with effect
 * `committed` although nothing happened. Declared, they are `not_started`,
 * and only the stop itself is past the point; a known failed stop is still a
 * reported `failed` receipt with `cleanup_unconfirmed`, and an unverifiable
 * one an unknown outcome.
 *
 * Phases of a fresh attempt (all under the registration's lifecycle hold):
 *
 * 1. `acquire`, outside admission: `ports.hold`, the shared lifecycle
 *    coordination of the registration (the one runtime changes, test
 *    admission, cache maintenance and every claim slot change share). The
 *    runner holds the lease through the effect, finalization and the
 *    confirmation of the switch's transition.
 * 2. The idle effect, outside admission:
 *    - a stale `expectedMappingVersion` is `conflict`/`mapping_version_conflict`
 *      on the runner's fresh resolution;
 *    - except for force stop, the claim pin is read in a fresh admitted phase
 *      (`recheck` with a read): the live claim of the slot at that phase's
 *      time (`ports.liveClaim`), which must agree with the resolved slot's
 *      version and holder (otherwise `internal`/`claim_read_inconsistent`);
 *    - then the lifecycle adapter's step (`ports.start` and the others) with
 *      the gate below. The adapter owns its preflight refusals
 *      (`no_managed_server`, `worktree_unavailable`, `claim_worktree_mismatch`,
 *      `runtime_busy`, `port_in_use`, `capacity_exhausted`, ...), calls
 *      `gate.commit()` once after them, and calls `gate.decideNow()` inside
 *      its own synchronous admitted section immediately before each
 *      irreversible step (spawn, stop, claim move).
 * 3. The adapter's result must be exactly what this request can produce
 *    (`effectResult`); anything else past the commit point is
 *    `internal`/`runtime_result_invalid` with an unknown outcome. A noop that
 *    returned without committing is committed here, on a fresh decision.
 *
 * The receipt (`runtime-results.ts`) releases the registration, the action,
 * the outcome, a safe error code, the server's phase, worktree and start time
 * and the capacity it occupies. Never a claim, a claim ID, a slot version, a
 * holder, a pid, logs or the launch command.
 */

/** A live claim as the lifecycle adapter reads it (`claimSlots().readSlot(id, now).claim`). */
export interface RuntimeLiveClaim {
  readonly claimId: string;
  readonly worktreePath: string;
  readonly version: number;
  readonly holder: CoordinationSessionRef;
}

/** The registration's claim slot as the runner's decision allowed it, at the phase time the pin was read. */
export interface RuntimeClaimPin {
  readonly registrationId: string;
  /** The slot's resolved version (0 without a slot row). */
  readonly version: number;
  /** The live claim's ID, `null` when the slot is empty. */
  readonly claimId: string | null;
  /** The live claim's holder, `null` when the slot is empty. */
  readonly holder: CoordinationSessionRef | null;
  /** The worktree the live claim pins, `null` when the slot is empty. */
  readonly worktreePath: string | null;
}

/** What `slotSwitched` reports: the store's answer to the claim move of a switch. */
export interface RuntimeSlotSwitch {
  readonly slotVersion: number;
  readonly claim: { readonly claimId: string; readonly worktreePath: string; readonly version: number } | null;
}

/**
 * What the definitions hand the lifecycle adapter. Every method is bound to
 * this one attempt and closes when the effect settles
 * (`internal`/`effect_scope_closed`).
 */
export interface RuntimeEffectGate {
  readonly signal: AbortSignal | undefined;
  /**
   * The commit point, once, after the adapter's own preflight refusals and
   * before its first irreversible step: a fresh decision in its own admitted
   * phase (a delivery's release policy included). Rejects with the refusal.
   */
  commit(): Promise<void>;
  /** A fresh decision between steps, in its own admitted phase. Rejects with the refusal; rethrow it unchanged. */
  recheck(): Promise<void>;
  /**
   * A synchronous fresh decision at a new clock sample, for the adapter's own
   * synchronous admitted section immediately before an irreversible step
   * (`IdleEffectScope.decideNow`). Returns that phase's time, the only valid
   * `now` for the store's claim check in the same section.
   */
  decideNow(): { readonly now: number };
  /**
   * `runtime.switch` only: called synchronously right after the store's claim
   * move answered, before any further gate call. Exact: with a claim, the same
   * claim ID at the destination worktree with the slot's version plus one;
   * without one, no claim and the slot's version unchanged. Anything else
   * throws `internal`/`claim_store_disagreed` (an unknown outcome).
   */
  slotSwitched?(answer: RuntimeSlotSwitch): void;
}

export type RuntimeOutcomeValue = "completed" | "noop" | "failed";

/** The lifecycle adapter's answer, retained by the runner; only the receipt's keys are released. */
export interface RuntimeEffectResult {
  readonly registrationId: string;
  readonly action: RuntimeAction;
  readonly outcome: RuntimeOutcomeValue;
  /** A safe code, present exactly when `outcome` is `failed`. */
  readonly error: { readonly code: string } | null;
  readonly runtime: { readonly phase: RuntimePhaseValue; readonly worktreePath: string | null; readonly startedAt: string | null };
  /** Which steps actually happened. */
  readonly stopped: boolean;
  readonly spawned: boolean;
  /** The claim after the effect (a switch: the moved claim; otherwise the pin's), `null` without one. */
  readonly claim: { readonly claimId: string; readonly worktreePath: string; readonly version: number } | null;
  /** The slot's version after the effect. */
  readonly slotVersion: number;
  readonly occupiesCapacity: boolean;
  readonly capacity: { readonly enabled: boolean; readonly limit: number | null; readonly used: number; readonly available: number | null };
}

export interface RuntimeStepInput { readonly registrationId: string; readonly pin: RuntimeClaimPin; readonly by: StoredPrincipal }
export interface RuntimeTargetInput extends RuntimeStepInput { readonly worktreePath: string }

/** Bootstrap's lifecycle adapter of the six runtime operations. */
export interface RuntimeOperationPorts {
  /**
   * Outside admission: the registration's lifecycle coordination
   * (`ProjectLifecycle.holdRegistration`). Resolves once held, rejects when
   * `signal` aborts. Its `release` is synchronous and idempotent.
   */
  hold(registrationId: string, signal: AbortSignal | undefined): Promise<Lease>;
  /** Synchronous, inside an admitted runner phase: the live claim of the registration's slot at `now`, or `null`. */
  liveClaim(registrationId: string, now: number): RuntimeLiveClaim | null;
  start(input: RuntimeTargetInput, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  restart(input: RuntimeStepInput, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  stop(input: RuntimeStepInput, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  switch(input: RuntimeTargetInput, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  forceStop(input: { readonly registrationId: string; readonly by: StoredPrincipal }, gate: RuntimeEffectGate): Promise<RuntimeEffectResult>;
  /**
   * Synchronous, in the admitted phase of `runtime.metrics`: the samples of
   * every registration the adapter knows, at most `RUNTIME_METRICS_MAX_ROWS`.
   * The parent project of each is resolved here, not taken from the adapter.
   */
  metrics(): readonly { readonly registrationId: string; readonly resources: unknown }[];
}

/** The most rows `ports.metrics()` may answer; more is `internal`/`invalid_runtime_metrics`. */
export const RUNTIME_METRICS_MAX_ROWS = 5000;

export type RuntimeMutation<N extends RuntimeMutationId> = MutationOperation<RuntimeInput<N>, RuntimeEffectResult, RuntimeReceipt>;
interface MetricsEntry { readonly key: string; readonly projectId: ProjectId | null; readonly item: { registrationId: string; resources: RuntimeMetricsSample } }
interface MetricsInternal { readonly input: RuntimeInput<"runtime.metrics">; readonly entries: readonly MetricsEntry[] }
export type RuntimeMetricsOperation = ReadOperation<RuntimeInput<"runtime.metrics">, MetricsInternal, RuntimeMetricsResult>;
export type RuntimeOperations = { readonly [N in RuntimeMutationId]: RuntimeMutation<N> } & { readonly "runtime.metrics": RuntimeMetricsOperation };

const REGISTRATION = "registration", SLOT = "slot";

const CONTROL_REQUIREMENT: OperationRequirement = Object.freeze({
  require: allOf(onProject("runtime:control", REGISTRATION), claimHolderIfClaimed(SLOT), sameProject(REGISTRATION, SLOT)),
});
const FORCE_REQUIREMENT: OperationRequirement = Object.freeze({ require: onProject("runtime:administer", REGISTRATION), agents: false as const });
const SESSIONLESS = Object.freeze(["worker", "offline"] as const);
/** Only a human breaks a claim: never on MCP (owner decision `fb1567d5`). */
const HUMAN_ONLY = Object.freeze(["mcp", "worker", "offline"] as const);

const corrupt = (reason: string, effect?: "unknown") => new OperationError("internal", reason, effect ? { effect } : undefined);
const invalidResult = () => corrupt("runtime_result_invalid", "unknown");
const disagreed = () => corrupt("claim_store_disagreed", "unknown");

const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
};
const isStamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * A synchronous port answer; a throw or thenable is `internal`/`reason`. With
 * `passUnavailable`, an `unavailable` operation error the port raised itself
 * (a composition without a lifecycle, a closing controller) stays that error.
 */
function port<T>(call: () => T, reason: string, passUnavailable = false): T {
  let value: T;
  try { value = call(); } catch (error) {
    if (passUnavailable && error instanceof OperationError && error.category === "unavailable") throw error;
    throw corrupt(reason);
  }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/** A held lease as the runner may own it: its `release` read once and called with the lease as receiver. */
function heldLease(value: unknown): Lease {
  const method = own(value, "release");
  if (typeof method !== "function") throw corrupt("invalid_lease");
  return Object.freeze({ release: () => Reflect.apply(method as () => unknown, value, []) as void });
}

/** The resolved resource of a slot of this phase; a missing one is `internal` (the runner resolved every slot). */
function slotOf(resources: ResolvedResources, name: string): ResolvedResource {
  const resource = own(resources, name) as ResolvedResource | undefined;
  if (typeof resource !== "object" || resource === null) throw corrupt("resource_missing");
  return resource;
}

/**
 * The pin of the registration's slot in one fresh admitted phase: its
 * resolved version and holder and, with a holder, the live claim the adapter
 * reads at that phase's time, which must be exactly that holder's claim at
 * that version.
 */
function pinOf(ports: RuntimeOperationPorts, registrationId: string, phase: RecheckPhase): RuntimeClaimPin {
  const slot = slotOf(phase.resources, SLOT);
  const relation = slot.relation;
  if (relation?.kind !== "claim") throw corrupt("invalid_claim_relation");
  const live: unknown = port(() => ports.liveClaim(registrationId, phase.now), "claim_read_failed");
  if (relation.holder === null) {
    if (live !== null) throw corrupt("claim_read_inconsistent");
    return Object.freeze({ registrationId, version: slot.version, claimId: null, holder: null, worktreePath: null });
  }
  const claimId = own(live, "claimId"), worktreePath = own(live, "worktreePath"), version = own(live, "version");
  const holder = copySession(own(live, "holder"));
  if (!isClaimId(claimId) || !isClaimWorktreePath(worktreePath) || version !== slot.version || !holder || !sameSession(holder, relation.holder)) {
    throw corrupt("claim_read_inconsistent");
  }
  return Object.freeze({ registrationId, version: slot.version, claimId, holder: copySession(relation.holder)!, worktreePath });
}

/** Canonical ISO 8601 text of an instant of the claim time domain, or `null`. */
function instantOrNull(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length !== 24) throw invalidResult();
  const time = Date.parse(value);
  if (!isClaimInstant(time) || new Date(time).toISOString() !== value) throw invalidResult();
  return value;
}
const countOrNull = (value: unknown): number | null => {
  if (value === null) return null;
  if (!isStamp(value)) throw invalidResult();
  return value;
};

function claimCopy(value: unknown): RuntimeEffectResult["claim"] {
  if (value === null) return null;
  const claimId = own(value, "claimId"), worktreePath = own(value, "worktreePath"), version = own(value, "version");
  if (!isClaimId(claimId) || !isClaimWorktreePath(worktreePath) || !isStamp(version) || version === 0) throw invalidResult();
  return Object.freeze({ claimId, worktreePath, version });
}

/**
 * The adapter's answer as plain frozen data, checked field by field against
 * what this request can produce: the requested registration and action, an
 * outcome with an error code exactly when it failed, the receipt's grammars,
 * and (except for force stop) the pin's claim and slot version unchanged, or
 * for a switch exactly the transition already reported. `internal`/
 * `runtime_result_invalid` with an unknown outcome otherwise.
 */
function effectResult(value: unknown, id: RuntimeMutationId, registrationId: string, pin: RuntimeClaimPin | null,
  switched: RuntimeSlotSwitch | null): RuntimeEffectResult {
  if (typeof value !== "object" || value === null) throw invalidResult();
  const outcome = own(value, "outcome");
  if (own(value, "registrationId") !== registrationId || own(value, "action") !== runtimeActionOf[id]
    || (outcome !== "completed" && outcome !== "noop" && outcome !== "failed")) throw invalidResult();
  const failure = own(value, "error");
  let error: RuntimeEffectResult["error"] = null;
  if (outcome === "failed") {
    const code = own(failure, "code");
    if (typeof code !== "string" || !RUNTIME_ERROR_CODE.test(code)) throw invalidResult();
    error = Object.freeze({ code });
  } else if (failure !== null) throw invalidResult();
  const runtime = own(value, "runtime");
  const phase = own(runtime, "phase"), serverPath = own(runtime, "worktreePath");
  if (!runtimePhases.includes(phase as RuntimePhaseValue) || !(serverPath === null || isClaimWorktreePath(serverPath))) throw invalidResult();
  const stopped = own(value, "stopped"), spawned = own(value, "spawned"), occupies = own(value, "occupiesCapacity");
  if (typeof stopped !== "boolean" || typeof spawned !== "boolean" || typeof occupies !== "boolean") throw invalidResult();
  const capacity = own(value, "capacity"), enabled = own(capacity, "enabled"), used = own(capacity, "used");
  if (typeof enabled !== "boolean" || !isStamp(used)) throw invalidResult();
  const claim = claimCopy(own(value, "claim"));
  const slotVersion = own(value, "slotVersion");
  if (!isStamp(slotVersion)) throw invalidResult();
  if (pin) {
    // What the effect leaves of the claim: the pin's unchanged, or for a switch exactly the reported move.
    const expected = switched ?? { slotVersion: pin.version, claim: pin.claimId === null ? null : { claimId: pin.claimId, worktreePath: pin.worktreePath!, version: pin.version } };
    if (slotVersion !== expected.slotVersion || (claim === null) !== (expected.claim === null)
      || (claim && expected.claim && (claim.claimId !== expected.claim.claimId || claim.worktreePath !== expected.claim.worktreePath || claim.version !== expected.claim.version))) {
      throw invalidResult();
    }
  }
  return deepFreeze({
    registrationId, action: runtimeActionOf[id], outcome, error,
    runtime: { phase: phase as RuntimePhaseValue, worktreePath: serverPath as string | null, startedAt: instantOrNull(own(runtime, "startedAt")) },
    stopped, spawned, claim, slotVersion,
    occupiesCapacity: occupies,
    capacity: { enabled, limit: countOrNull(own(capacity, "limit")), used, available: countOrNull(own(capacity, "available")) },
  });
}

/** The receipt of one result, decoded by the shared contract; a result it refuses is `internal`/`invalid_runtime_receipt`. */
function receiptOf(id: RuntimeMutationId, result: RuntimeEffectResult): RuntimeReceipt {
  try {
    return runtimeResultOf(id, {
      registrationId: result.registrationId, action: result.action, outcome: result.outcome, error: result.error === null ? null : { code: result.error.code },
      runtime: { phase: result.runtime.phase, worktreePath: result.runtime.worktreePath, startedAt: result.runtime.startedAt },
      occupiesCapacity: result.occupiesCapacity,
      capacity: { enabled: result.capacity.enabled, limit: result.capacity.limit, used: result.capacity.used, available: result.capacity.available },
    }) as RuntimeReceipt;
  } catch {
    throw corrupt("invalid_runtime_receipt");
  }
}

interface Attempt {
  readonly operation: RuntimeOperationId;
  executed: boolean;
}

function definitions(ports: RuntimeOperationPorts): RuntimeOperations {
  const attempts = new WeakMap<object, Attempt>();
  const attemptOf = (input: unknown, id: RuntimeOperationId): Attempt => {
    const attempt = typeof input === "object" && input !== null ? attempts.get(input) : undefined;
    if (!attempt || attempt.operation !== id) throw corrupt("unknown_input");
    return attempt;
  };
  const parse = <N extends RuntimeOperationId>(id: N, raw: unknown): RuntimeInput<N> => {
    let input: RuntimeInput<N>;
    try { input = parseRuntimeInput(id, raw); } catch { throw new OperationError("invalid_request", "invalid_input"); }
    deepFreeze(input);
    attempts.set(input as unknown as object, { operation: id, executed: false });
    return input;
  };

  /** The idle effect of one mutation; `scope` is an `IdleCommitScope` for every one of them. */
  const run = <N extends RuntimeMutationId>(id: N) => async (input: RuntimeInput<N>, scope: IdleCommitScope): Promise<RuntimeEffectResult> => {
    const attempt = attemptOf(input, id);
    if (attempt.executed) throw corrupt("effect_repeated");
    attempt.executed = true;
    const { registrationId, expectedMappingVersion } = input as unknown as { registrationId: string; expectedMappingVersion?: number };
    const registration = slotOf(scope.resources, REGISTRATION);
    if (expectedMappingVersion !== undefined && registration.version !== expectedMappingVersion) throw new OperationError("conflict", "mapping_version_conflict");
    const by = durablePrincipal(scope.authority);
    const force = id === "runtime.force_stop";
    // The pin, read in a fresh admitted phase at that phase's time; force stop never looks at the claim.
    const pin = force ? null : await (scope as IdleEffectScope).recheck(phase => pinOf(ports, registrationId, phase));

    const state = { committed: false, closed: false, switched: null as RuntimeSlotSwitch | null };
    const closed = () => corrupt("effect_scope_closed");
    const gate: RuntimeEffectGate = Object.freeze({
      signal: scope.signal,
      commit: async () => {
        if (state.closed) throw closed();
        await scope.commit();
        state.committed = true;
      },
      recheck: async () => {
        if (state.closed) throw closed();
        await scope.recheck();
      },
      decideNow: () => {
        if (state.closed) throw closed();
        return scope.decideNow();
      },
      ...(id === "runtime.switch" ? {
        slotSwitched: (answer: RuntimeSlotSwitch) => {
          if (state.closed) throw closed();
          if (!state.committed || state.switched || !pin) throw disagreed();
          const slotVersion = own(answer, "slotVersion"), claim = (() => { try { return claimCopy(own(answer, "claim")); } catch { throw disagreed(); } })();
          const destination = (input as unknown as RuntimeInput<"runtime.switch">).worktreePath;
          const slot = slotOf(scope.resources, SLOT);
          if (pin.claimId === null) {
            // No claim: the switch creates none and leaves the slot's version as it was.
            if (claim !== null || slotVersion !== pin.version) throw disagreed();
            state.switched = Object.freeze({ slotVersion: pin.version, claim: null });
            scope.transition(SLOT, { kind: "unchanged" });
            return;
          }
          // The holder's claim moves to the destination atomically: the same claim, one revision above.
          if (!claim || claim.claimId !== pin.claimId || claim.worktreePath !== destination || claim.version !== pin.version + 1 || slotVersion !== pin.version + 1) {
            throw disagreed();
          }
          state.switched = Object.freeze({ slotVersion: claim.version, claim });
          scope.transition(SLOT, { kind: "changed", projectId: slot.projectId, relation: { kind: "claim", holder: pin.holder }, version: claim.version });
        },
      } : {}),
    });

    let answer: unknown;
    try {
      const step = { registrationId, by };
      switch (id) {
        case "runtime.start": answer = await ports.start({ ...step, pin: pin!, worktreePath: (input as unknown as RuntimeInput<"runtime.start">).worktreePath }, gate); break;
        case "runtime.restart": answer = await ports.restart({ ...step, pin: pin! }, gate); break;
        case "runtime.stop": answer = await ports.stop({ ...step, pin: pin! }, gate); break;
        case "runtime.switch": answer = await ports.switch({ ...step, pin: pin!, worktreePath: (input as unknown as RuntimeInput<"runtime.switch">).worktreePath }, gate); break;
        default: answer = await ports.forceStop(step, gate);
      }
    } finally {
      state.closed = true;
    }
    if (!state.committed) {
      // A noop that touched nothing still crosses the commit point, on a fresh decision; anything else the
      // adapter did without committing is the runner's unknown outcome (`commit_point_not_declared`).
      if (own(answer, "outcome") !== "noop" || own(answer, "stopped") !== false || own(answer, "spawned") !== false) {
        return effectResult(answer, id, registrationId, pin, state.switched);
      }
      const result = (() => { try { return effectResult(answer, id, registrationId, pin, null); } catch { throw corrupt("runtime_result_invalid"); } })();
      await scope.commit();
      if (id === "runtime.switch") scope.transition(SLOT, { kind: "unchanged" });
      return result;
    }
    if (id === "runtime.switch" && !state.switched) {
      // A switch that moved nothing reports its slot unchanged; a moved claim must have been reported when it moved.
      const result = effectResult(answer, id, registrationId, pin, null);
      scope.transition(SLOT, { kind: "unchanged" });
      return result;
    }
    return effectResult(answer, id, registrationId, pin, state.switched);
  };

  const mutation = <N extends RuntimeMutationId>(id: N): RuntimeMutation<N> => {
    const force = id === "runtime.force_stop";
    const operation: RuntimeMutation<N> = {
      id,
      kind: "mutation",
      excludedListeners: force ? HUMAN_ONLY : SESSIONLESS,
      requirement: force ? FORCE_REQUIREMENT : CONTROL_REQUIREMENT,
      retain: true,
      parse: raw => parse(id, raw),
      resources(input): Readonly<Record<string, ResourceRef>> {
        attemptOf(input, id);
        const { registrationId } = input as unknown as { registrationId: string };
        const refs: Record<string, ResourceRef> = { [REGISTRATION]: Object.freeze({ kind: "registration" as const, id: registrationId }) };
        if (!force) refs[SLOT] = claimSlotRef(registrationId);
        return Object.freeze(refs);
      },
      acquire: async (input, signal) => {
        attemptOf(input, id);
        return heldLease(await ports.hold((input as unknown as { registrationId: string }).registrationId, signal));
      },
      effect: { mode: "idle", commitPoint: "declared", run: run(id) } as RuntimeMutation<N>["effect"],
      publicKeys: runtimeResultKeys[id] as unknown as RuntimeMutation<N>["publicKeys"],
      project: result => receiptOf(id, result),
    };
    if (id === "runtime.switch") operation.transitions = Object.freeze([SLOT]);
    return Object.freeze(operation);
  };

  const metrics: RuntimeMetricsOperation = Object.freeze({
    id: "runtime.metrics",
    kind: "read" as const,
    excludedListeners: SESSIONLESS,
    requirement: Object.freeze({ require: collection("project:read") }),
    parse: (raw: unknown) => parse("runtime.metrics", raw),
    resources: (input: RuntimeInput<"runtime.metrics">) => { attemptOf(input, "runtime.metrics"); return Object.freeze({}); },
    read(input: RuntimeInput<"runtime.metrics">, scope: PhaseScope): MetricsInternal {
      attemptOf(input, "runtime.metrics");
      const rows: unknown = port(() => ports.metrics(), "runtime_metrics_read_failed", true);
      if (!Array.isArray(rows) || rows.length > RUNTIME_METRICS_MAX_ROWS) throw corrupt("invalid_runtime_metrics");
      const seen = new Set<string>();
      const entries: MetricsEntry[] = [];
      for (const row of rows as unknown[]) {
        const registrationId = own(row, "registrationId");
        if (!isRuntimeRegistrationId(registrationId) || seen.has(registrationId)) throw corrupt("invalid_runtime_metrics");
        seen.add(registrationId);
        let resources: RuntimeMetricsSample;
        try { resources = runtimeMetricsSampleOf(own(row, "resources")); } catch { throw corrupt("invalid_runtime_metrics"); }
        // The current parent, resolved at this phase's time; a registration no longer mapped belongs to no item.
        let projectId: ProjectId | null;
        try {
          projectId = slotOf(resolveAll(scope.resolver, { [REGISTRATION]: { kind: "registration" as const, id: registrationId } }, { now: scope.now }), REGISTRATION).projectId;
        } catch (error) {
          if (error instanceof OperationError && error.category === "not_found") continue;
          throw error;
        }
        entries.push(Object.freeze({ key: registrationId, projectId, item: { registrationId, resources } }));
      }
      entries.sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
      return Object.freeze({ input, entries: Object.freeze(entries) });
    },
    publicKeys: runtimeResultKeys["runtime.metrics"] as unknown as RuntimeMetricsOperation["publicKeys"],
    project({ input, entries }: MetricsInternal, release: ReleaseContext): RuntimeMetricsResult {
      // Filtered per item by visibility and project:read before pagination; parentless items reach full authority only.
      const page = release.page(entries, {
        projectOf: entry => entry.projectId, keyOf: entry => entry.key, permission: "project:read", limit: input.limit, cursor: input.cursor,
      });
      return runtimeResultOf("runtime.metrics", { items: page.items.map(entry => entry.item), nextCursor: page.nextCursor });
    },
  });

  const entries = runtimeOperationIds.map(id => [id, id === "runtime.metrics" ? metrics : mutation(id)] as const);
  return Object.freeze(Object.fromEntries(entries)) as unknown as RuntimeOperations;
}

/** The six frozen definitions over bootstrap's lifecycle adapter, keyed by full operation ID. */
export function createRuntimeOperations(ports: RuntimeOperationPorts): RuntimeOperations {
  const methods = ["hold", "liveClaim", "start", "restart", "stop", "switch", "forceStop", "metrics"] as const;
  if (typeof ports !== "object" || ports === null || !methods.every(name => typeof ports[name] === "function")) throw new TypeError("Invalid runtime ports.");
  // Bound once: a port swapped on the object later is never called.
  const bound = Object.freeze(Object.fromEntries(methods.map(name => [name, (ports[name] as (...args: never[]) => unknown).bind(ports)]))) as unknown as RuntimeOperationPorts;
  return definitions(bound);
}
