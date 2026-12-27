import { randomUUID } from "node:crypto";
import { claimResultKeys, claimResultOf } from "@/shared/contracts/claim-results";
import {
  claimOperationIds, isClaimInstant, isClaimWorktreePath, parseClaimInput,
  type ClaimHeldResult, type ClaimInput, type ClaimOperationId, type ClaimReleasedResult, type ClaimRequest, type ClaimResults,
} from "@/shared/contracts/claims";
import type { ProjectId } from "@/shared/contracts/operations";
import { claimInstanceRef, claimSlotRef } from "./claim-address";
import { copySession, sameSession, type CoordinationSessionRef } from "./coordination-binding";
import { durablePrincipal } from "./decide";
import { OperationError, portFailure } from "./errors";
import type { AdmittedCommitScope, EffectScope, Lease, MutationOperation } from "./operation";
import {
  allOf, claimHolder, claimHolderIfClaimed, onProject, sameProject,
  type OperationRequirement, type ResolvedResource, type ResolvedResources, type ResourceRef, type StoredPrincipal,
} from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * The four claim operations of the operations surface (D3-4a; dispositions
 * section 3.3, lead decisions L1 to L7 and amendment 1): `claim.acquire`,
 * `claim.renew`, `claim.release` and `claim.force_release`. Mounted since
 * D3-5: the composition builds them once through the bootstrap claim adapter
 * and registers them for the API, unix and MCP listeners (never
 * `claim.force_release` on MCP) and the online CLI; never the worker or an
 * offline context.
 *
 * A claim reserves the managed server of one registration for one
 * coordination session. It never starts, stops, moves or selects a server and
 * touches no pin, process or capacity. The holder is the caller's live
 * coordination session, taken from the phase's revalidated authority and
 * passed by value (its full reference: ID, session generation and binding);
 * no input names a holder, owner or session.
 *
 * Resources. `slot` is the `project_claim` of the registration (its ID is
 * the registration ID); `claim` is one live instance, addressed by the pair
 * `registrationId` and `claimId` (`claim-address.ts`), so the claim of another
 * registration, a sibling under the same parent included, is not found in
 * every phase. Acquire also names the `registration` itself.
 *
 * | Operation | Requirement | Commit | Transitions | Not on |
 * | --- | --- | --- | --- | --- |
 * | acquire | `claims:manage` on `registration`, `claim_holder_if_claimed` on `slot`, `same_project`; live session | declared | `slot` changed to the new live claim | `worker`, `offline` |
 * | renew | `claims:manage` and `claim_holder` on `claim`, `same_project` with `slot`; live session | declared | none | `worker`, `offline` |
 * | release | as renew | entry | `claim` removed, `slot` changed to empty | `worker`, `offline` |
 * | force release | `runtime:administer` on `claim`, `same_project` with `slot`; agents never | entry | as release | `mcp`, `worker`, `offline` |
 *
 * Every definition retains its result (the receipt of L7), and `project` is
 * the shared decoder `claimResultOf` over it, so nothing beyond the receipt's
 * keys can be released.
 *
 * Phases of a fresh attempt:
 *
 * 1. `acquire`, outside admission: for `claim.acquire`, `ports.prepare`
 *    takes the registration's lifecycle coordination and checks the worktree
 *    against the registration's discovered worktrees; its verdict is kept for
 *    this attempt. For renew and both releases, `ports.hold` takes that
 *    coordination alone (D3-5). The lease goes to the runner, which holds it
 *    through the store write and the confirmation of the transitions and
 *    releases it exactly once on every exit, so every change of a claim slot
 *    is serialized with the others and with runtime effects. A rejection or
 *    the verdict is answered only in the admitted phase, after the runner's
 *    fresh decision.
 * 2. `effect.run`, synchronous in one admitted phase after the runner's fresh
 *    decision, on that phase's clock (`scope.now`), which is also the time of
 *    the store's compare-and-set:
 *    - acquire, before its commit point: the caller's session, a stale
 *      `expectedMappingVersion` (`conflict`/`mapping_version_conflict`), an
 *      archived parent project (`conflict`/`project_archived`), a slot this
 *      session already holds (`conflict`/`claim_already_held`), an
 *      unreleased legacy reservation of the registration
 *      (`ports.legacyOccupied`, lead decision L9:
 *      `claim_held`/`claim_held_by_another_session`), the preparation's
 *      verdict (`conflict`/`worktree_unavailable`). Then a new
 *      claim ID, `commit()`, `ports.acquire`, and the transition of `slot` to
 *      the new holder.
 *    - renew, before its commit point: the caller's session, an archived
 *      parent project, the live claim (`ports.readClaim`), whose expiry the
 *      renewal never shortens: `max(current, now + ttl)`. Then `commit()` and
 *      `ports.renew`; the slot version stays, so no transition.
 *    - acquire and renew build their receipt before the commit point: an
 *      expiry past `CLAIM_INSTANT_MAX_MS` (the clock or the stored claim is
 *      out of the contract's time domain) or a stored worktree path outside
 *      `isClaimWorktreePath` is `internal` with nothing written, never a
 *      committed write whose receipt cannot be decoded.
 *    - release and force release commit at entry: every refusal is the
 *      runner's decision (an instance that does not resolve is `not_found`).
 *      Then `ports.release` or `ports.forceRelease`, recording the acting
 *      principal, and both transitions.
 * 3. Past the commit point the store's answer must be exactly the success the
 *    decision predicted: the requested registration and claim, the expiry
 *    computed here, and the slot version the rule determines: exactly the
 *    resolved version plus one for both releases (the live claim's row
 *    revision moves to the empty one above it) and for an acquisition over an
 *    existing slot row, a positive version for a registration's first claim
 *    (resolved version 0, where the store's floor decides), and the unchanged
 *    one for renew. The transition reports exactly that version (exact
 *    confirmation, D3-5): the runner confirms the store's own write only,
 *    never a successor's later one in its place. Any other answer (the
 *    store repeats its own holder, liveness and legacy checks in its
 *    compare-and-set) is never a success: `internal`/`claim_store_disagreed`
 *    with an unknown effect, released as `outcome_unknown`. A thenable answer
 *    is absorbed and reported the same way.
 */

/** The holder of a claim: a complete coordination session reference, compared whole (`sameSession`). */
export type ClaimHolderRef = CoordinationSessionRef;

/** A claim as the store answers it after a write. */
export interface StoredClaimAnswer {
  readonly claimId: string;
  readonly registrationId: string;
  readonly worktreePath: string;
  /** Milliseconds since the epoch; live while `now < expiresAt`. */
  readonly expiresAt: number;
  /** The slot's version after the write. */
  readonly version: number;
}

export type ClaimAcquireAnswer =
  | { readonly kind: "acquired"; readonly claim: StoredClaimAnswer }
  | { readonly kind: "held_by_same_session" }
  /** Another live holder, or an unreleased legacy reservation of the registration (L9). */
  | { readonly kind: "held_by_another_session" }
  | { readonly kind: "registration_missing" };
export type ClaimRenewAnswer =
  | { readonly kind: "renewed"; readonly claim: StoredClaimAnswer }
  | { readonly kind: "another_holder" }
  | { readonly kind: "not_live" };
export type ClaimReleaseAnswer =
  /** `claimId`: the released claim; `version`: the slot's new, empty version. */
  | { readonly kind: "released"; readonly registrationId: string; readonly claimId: string; readonly version: number }
  | { readonly kind: "another_holder" }
  | { readonly kind: "not_live" };

/** What the definitions hand `ports.acquire`. The holder is the phase's session, never input. */
export interface ClaimAcquireRequest {
  readonly registrationId: string;
  readonly claimId: string;
  readonly worktreePath: string;
  /** Trimmed and bounded by the contract; stored, never released. */
  readonly reason: string | null;
  readonly holder: ClaimHolderRef;
  readonly ttlMs: number;
  readonly now: number;
}
export interface ClaimRenewRequest {
  readonly registrationId: string;
  readonly claimId: string;
  readonly holder: ClaimHolderRef;
  readonly ttlMs: number;
  readonly now: number;
}
export interface ClaimReleaseRequest {
  readonly registrationId: string;
  readonly claimId: string;
  readonly holder: ClaimHolderRef;
  readonly now: number;
  /** The acting principal, for the audit record. */
  readonly by: StoredPrincipal;
}
export interface ClaimForceReleaseRequest {
  readonly registrationId: string;
  readonly claimId: string;
  readonly now: number;
  /** The acting human or full-authority principal, for the audit record. */
  readonly by: StoredPrincipal;
}

/** The preparation of an acquisition: whether the worktree is a discovered, managed, not prunable worktree of the registration, and its lease. */
export interface ClaimPreparation extends Lease { readonly worktreeAvailable: boolean }

/** Bootstrap's adapter of the four claim operations. Every method but `prepare` and `hold` is synchronous and runs in the admitted phase. */
export interface ClaimPorts {
  /**
   * Outside admission, before the acquisition's effect: the registration's
   * lifecycle coordination (as `hold`, taken first), then discovery of the
   * registration's worktrees and the verdict on `worktreePath`. Must stop when
   * `signal` aborts. Its lease, which releases the hold too, is the runner's to
   * release after the confirmation of the transition (D3-5).
   */
  prepare(request: { readonly registrationId: string; readonly worktreePath: string }, signal: AbortSignal | undefined): Promise<ClaimPreparation>;
  /**
   * D3-5, outside admission, before the effect of a renewal and of both
   * releases: the shared lifecycle coordination of the registration (the one
   * runtime effects, test admission and cache maintenance share), resolving
   * once held and rejecting when `signal` aborts. The runner holds it through
   * the store write and the confirmation of the transitions, so no slot change
   * interleaves with a runtime effect or another slot change before it is
   * confirmed. Its `release` is synchronous and idempotent.
   */
  hold(registrationId: string, signal: AbortSignal | undefined): Promise<Lease>;
  /** The stored status of a project, or `null` when it has none. */
  projectStatus(projectId: ProjectId): "active" | "archived" | null;
  /**
   * Whether the registration still has an unreleased legacy reservation at
   * `now` (lead decision L9), read in the admitted phase before the commit
   * point. Anything but a boolean is `internal`; `true` refuses the
   * acquisition as held by another session, with nothing written.
   */
  legacyOccupied(registrationId: string, now: number): boolean;
  /** The live claim with this ID at `now`, as the resolver's claim reader answers it, or `null`. */
  readClaim(claimId: string, now: number): {
    readonly claimId: unknown; readonly registrationId: unknown; readonly worktreePath: unknown;
    readonly expiresAt: unknown; readonly holder: unknown; readonly version: unknown;
  } | null;
  /** Compare-and-set acquisition of an empty or elapsed slot. */
  acquire(request: ClaimAcquireRequest): ClaimAcquireAnswer;
  /** Compare-and-set renewal of the live claim of `holder`, to `max(current, now + ttlMs)`. */
  renew(request: ClaimRenewRequest): ClaimRenewAnswer;
  /** Compare-and-set release of the live claim of `holder`. */
  release(request: ClaimReleaseRequest): ClaimReleaseAnswer;
  /** Compare-and-set release of the live claim, whoever holds it. */
  forceRelease(request: ClaimForceReleaseRequest): ClaimReleaseAnswer;
}

/** One definition, keyed by its full ID. */
export type ClaimOperation<N extends ClaimOperationId> = MutationOperation<ClaimInput<N>, ClaimResults[N], ClaimResults[N]>;
export type ClaimOperations = { readonly [N in ClaimOperationId]: ClaimOperation<N> };

/** What this definition set knows about one parsed input. */
interface Attempt {
  readonly request: ClaimRequest;
  prepared: boolean;
  /** The preparation's verdict; `null` until `acquire` resolved. */
  worktreeAvailable: boolean | null;
  executed: boolean;
}

const REGISTRATION = "registration", SLOT = "slot", CLAIM = "claim";

const holderRequirement = (): OperationRequirement => ({
  require: allOf(onProject("claims:manage", CLAIM), claimHolder(CLAIM), sameProject(SLOT, CLAIM)), liveSession: true,
});
const REQUIREMENTS: Readonly<Record<ClaimOperationId, OperationRequirement>> = Object.freeze({
  "claim.acquire": Object.freeze({
    require: allOf(onProject("claims:manage", REGISTRATION), claimHolderIfClaimed(SLOT), sameProject(REGISTRATION, SLOT)), liveSession: true as const,
  }),
  "claim.renew": Object.freeze(holderRequirement()),
  "claim.release": Object.freeze(holderRequirement()),
  "claim.force_release": Object.freeze({ require: allOf(onProject("runtime:administer", CLAIM), sameProject(SLOT, CLAIM)), agents: false as const }),
});

const TRANSITIONS: Readonly<Partial<Record<ClaimOperationId, readonly string[]>>> = Object.freeze({
  "claim.acquire": Object.freeze([SLOT]),
  "claim.release": Object.freeze([CLAIM, SLOT]),
  "claim.force_release": Object.freeze([CLAIM, SLOT]),
});

/** Never the worker or offline listener: neither has coordination sessions. A forced release is never on MCP either (owner decision `fb1567d5`). */
const EXCLUDED: Readonly<Record<ClaimOperationId, readonly ("mcp" | "worker" | "offline")[]>> = Object.freeze({
  "claim.acquire": Object.freeze(["worker", "offline"] as const),
  "claim.renew": Object.freeze(["worker", "offline"] as const),
  "claim.release": Object.freeze(["worker", "offline"] as const),
  "claim.force_release": Object.freeze(["mcp", "worker", "offline"] as const),
});

const corrupt = (reason: string, effect?: "unknown") => new OperationError("internal", reason, effect ? { effect } : undefined);
const disagreed = () => corrupt("claim_store_disagreed", "unknown");

const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};
const isStamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** A synchronous port answer before the commit point; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

/** A store write past the commit point; a thenable answer is absorbed and never a success. What it throws is the runner's unknown outcome. */
function write<T>(call: () => T): T {
  const value = call();
  if (isThenable(value)) { absorb(value); throw disagreed(); }
  return value;
}

/** A held lease as the runner may own it: its `release` read once and called with the lease as receiver; anything else is `internal`. */
function heldLease(value: unknown): Lease {
  let method: unknown;
  try { method = own(value, "release"); } catch { method = undefined; }
  if (typeof method !== "function") throw corrupt("invalid_lease");
  return Object.freeze({ release: () => Reflect.apply(method as () => unknown, value, []) as void });
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/** The references of each operation, from the parsed input only. */
function referencesOf(request: ClaimRequest): Readonly<Record<string, ResourceRef>> {
  const { registrationId } = request.input;
  if (request.operation === "claim.acquire") {
    return Object.freeze({ [REGISTRATION]: Object.freeze({ kind: "registration" as const, id: registrationId }), [SLOT]: claimSlotRef(registrationId) });
  }
  return Object.freeze({ [SLOT]: claimSlotRef(registrationId), [CLAIM]: claimInstanceRef(registrationId, request.input.claimId) });
}

/** The resolved resource of a slot of this phase; a missing one is `internal` (the runner resolved every slot). */
function slot(resources: ResolvedResources, name: string): ResolvedResource {
  const resource = own(resources, name) as ResolvedResource | undefined;
  if (typeof resource !== "object" || resource === null) throw corrupt("resource_missing");
  return resource;
}

/** The holder this phase's live session would be: its full reference. Without one the operation refuses before any effect. */
function sessionOf(scope: EffectScope): ClaimHolderRef {
  const session = copySession(scope.authority.coordinationSession);
  if (!session) throw new OperationError("unauthenticated", "coordination_session_required");
  return session;
}

/** The phase clock: an instant of the claim time domain (`isClaimInstant`, 0 to `CLAIM_INSTANT_MAX_MS`), otherwise `internal`. */
function clock(now: number): number {
  if (!isClaimInstant(now)) throw corrupt("invalid_clock");
  return now;
}

/**
 * The receipt of an acquisition or a renewal, built and decoded before the
 * commit point: an expiry outside the contract's time domain is
 * `internal`/`invalid_clock` (nothing written), and a receipt the shared
 * decoder refuses `internal`/`invalid_claim_receipt`.
 */
function heldReceipt(id: "claim.acquire" | "claim.renew", value: { registrationId: string; claimId: string; worktreePath: string; expiresAt: number }): ClaimHeldResult {
  if (!isClaimInstant(value.expiresAt)) throw corrupt("invalid_clock");
  try {
    return claimResultOf(id, { registrationId: value.registrationId, claimId: value.claimId, worktreePath: value.worktreePath, expiresAt: new Date(value.expiresAt).toISOString() });
  } catch {
    throw corrupt("invalid_claim_receipt");
  }
}

/** Acquire and renew refuse an archived parent project, as the project mutations do; a parentless registration has none. */
function refuseArchived(ports: ClaimPorts, projectId: ProjectId | null): void {
  if (projectId === null) return;
  const status = port(() => ports.projectStatus(projectId), "project_read_failed");
  if (status === "archived") throw new OperationError("conflict", "project_archived");
  if (status !== "active") throw corrupt("invalid_stored_project");
}

/** A successful store answer of a write, exactly as the decision predicted; anything else is `claim_store_disagreed`. */
function storedClaim(answer: unknown, kind: "acquired" | "renewed", expected: { claimId: string; registrationId: string; worktreePath: string; expiresAt: number }): number {
  if (own(answer, "kind") !== kind) throw disagreed();
  const claim = own(answer, "claim");
  const version = own(claim, "version");
  if (own(claim, "claimId") !== expected.claimId || own(claim, "registrationId") !== expected.registrationId
    || own(claim, "worktreePath") !== expected.worktreePath || own(claim, "expiresAt") !== expected.expiresAt || !isStamp(version)) throw disagreed();
  return version;
}

function definitions(ports: ClaimPorts): ClaimOperations {
  const attempts = new WeakMap<object, Attempt>();
  const attemptOf = (input: unknown, id: ClaimOperationId): Attempt => {
    const attempt = typeof input === "object" && input !== null ? attempts.get(input) : undefined;
    if (!attempt || attempt.request.operation !== id) throw corrupt("unknown_input");
    return attempt;
  };
  /** Entered once per parsed input. */
  const enter = (input: unknown, id: ClaimOperationId): Attempt => {
    const attempt = attemptOf(input, id);
    if (attempt.executed) throw corrupt("effect_repeated");
    attempt.executed = true;
    return attempt;
  };
  const project = <N extends ClaimOperationId>(id: N) => (result: ClaimResults[N]): ClaimResults[N] => claimResultOf(id, result);

  const acquire = (input: ClaimInput<"claim.acquire">, scope: AdmittedCommitScope): ClaimHeldResult => {
    const attempt = enter(input, "claim.acquire");
    if (!attempt.prepared || attempt.worktreeAvailable === null) throw corrupt("preparation_missing");
    // 1. Decided on this phase's resolution, before the commit point.
    const holder = sessionOf(scope);
    const registration = slot(scope.resources, REGISTRATION), claimSlot = slot(scope.resources, SLOT);
    if (input.expectedMappingVersion !== undefined && registration.version !== input.expectedMappingVersion) throw new OperationError("conflict", "mapping_version_conflict");
    refuseArchived(ports, registration.projectId);
    const relation = claimSlot.relation;
    if (relation?.kind !== "claim") throw corrupt("invalid_claim_relation");
    if (relation.holder !== null) {
      // A fresh acquisition of the caller's own slot is a conflict; a foreign holder was the decision's (never reached here).
      if (sameSession(relation.holder, holder)) throw new OperationError("conflict", "claim_already_held");
      throw new OperationError("claim_held", "claim_held_by_another_session");
    }
    const now = clock(scope.now);
    // L9: an unreleased legacy reservation holds the registration for someone else; refused before any write.
    const occupied: unknown = port(() => ports.legacyOccupied(input.registrationId, now), "claim_slot_read_failed");
    if (occupied === true) throw new OperationError("claim_held", "claim_held_by_another_session");
    if (occupied !== false) throw corrupt("invalid_legacy_occupancy");
    if (!attempt.worktreeAvailable) throw new OperationError("conflict", "worktree_unavailable");
    const ttlMs = input.ttlSeconds * 1000;
    const claimId = randomUUID();
    const expected = { claimId, registrationId: input.registrationId, worktreePath: input.worktreePath, expiresAt: now + ttlMs };
    const result = heldReceipt("claim.acquire", expected);
    // 2. The commit point, then the store's compare-and-set on the same clock.
    scope.commit();
    const answer = write(() => ports.acquire({ claimId, registrationId: input.registrationId, worktreePath: input.worktreePath, reason: input.reason ?? null, holder, ttlMs, now }));
    const version = storedClaim(answer, "acquired", expected);
    // An existing slot row moves from its resolved empty version to exactly the next; a first claim starts above the store's floor.
    if (claimSlot.version > 0 ? version !== claimSlot.version + 1 : version <= 0) throw disagreed();
    // Exact confirmation (D3-5): only the store's own revision is confirmed, under the hold the lease keeps.
    scope.transition(SLOT, { kind: "changed", projectId: claimSlot.projectId, relation: { kind: "claim", holder }, version });
    return result;
  };

  const renew = (input: ClaimInput<"claim.renew">, scope: AdmittedCommitScope): ClaimHeldResult => {
    enter(input, "claim.renew");
    // 1. Decided on this phase's resolution, before the commit point.
    const holder = sessionOf(scope);
    const claimSlot = slot(scope.resources, SLOT), instance = slot(scope.resources, CLAIM);
    refuseArchived(ports, instance.projectId);
    const now = clock(scope.now);
    const current = port(() => ports.readClaim(input.claimId, now), "claim_read_failed");
    const currentExpiry = own(current, "expiresAt"), worktreePath = own(current, "worktreePath");
    // The instance resolved live in this phase: the store's own read must agree, or the phase is inconsistent.
    if (own(current, "claimId") !== input.claimId || own(current, "registrationId") !== input.registrationId
      || !sameSession(copySession(own(current, "holder")) ?? null, holder) || own(current, "version") !== claimSlot.version
      || !isStamp(currentExpiry) || !(now < currentExpiry) || typeof worktreePath !== "string") throw corrupt("claim_read_inconsistent");
    // A stored claim the contract cannot express is never renewed: its receipt could not be decoded.
    if (!isClaimWorktreePath(worktreePath) || !isClaimInstant(currentExpiry)) throw corrupt("invalid_stored_claim");
    const ttlMs = input.ttlSeconds * 1000;
    // Renewal never shortens a claim.
    const expiresAt = Math.max(currentExpiry, now + ttlMs);
    const result = heldReceipt("claim.renew", { registrationId: input.registrationId, claimId: input.claimId, worktreePath, expiresAt });
    // 2. The commit point, then the store's compare-and-set on the same clock.
    scope.commit();
    const answer = write(() => ports.renew({ registrationId: input.registrationId, claimId: input.claimId, holder, ttlMs, now }));
    // The slot version is unchanged: renewal moves only the instant at which the claim elapses.
    if (storedClaim(answer, "renewed", { claimId: input.claimId, registrationId: input.registrationId, worktreePath, expiresAt }) !== claimSlot.version) throw disagreed();
    return result;
  };

  /** Both releases, past their entry commit point. */
  const release = (id: "claim.release" | "claim.force_release") => (input: ClaimInput<typeof id>, scope: EffectScope): ClaimReleasedResult => {
    enter(input, id);
    const claimSlot = slot(scope.resources, SLOT);
    slot(scope.resources, CLAIM);
    const now = clock(scope.now);
    const by = durablePrincipal(scope.authority);
    const { registrationId, claimId } = input;
    const answer = id === "claim.release"
      ? write(() => ports.release({ registrationId, claimId, holder: sessionOf(scope), now, by }))
      : write(() => ports.forceRelease({ registrationId, claimId, now, by }));
    // The live claim's row revision is the resolved slot version; its release stores exactly the empty revision above it.
    const version = claimSlot.version + 1;
    if (own(answer, "kind") !== "released" || own(answer, "registrationId") !== registrationId || own(answer, "claimId") !== claimId
      || own(answer, "version") !== version) throw disagreed();
    const result = claimResultOf(id, { registrationId, claimId, released: true });
    scope.transition(CLAIM, { kind: "removed" });
    // Exact confirmation (D3-5): only the store's own empty revision is confirmed, under the hold the lease keeps.
    scope.transition(SLOT, { kind: "changed", projectId: claimSlot.projectId, relation: { kind: "claim", holder: null }, version });
    return result;
  };

  const define = <N extends ClaimOperationId>(id: N): ClaimOperation<N> => {
    const effect = id === "claim.acquire" ? { mode: "admitted" as const, commitPoint: "declared" as const, run: acquire }
      : id === "claim.renew" ? { mode: "admitted" as const, commitPoint: "declared" as const, run: renew }
        : { mode: "admitted" as const, run: release(id as "claim.release" | "claim.force_release") };
    const operation: ClaimOperation<N> = {
      id,
      kind: "mutation",
      excludedListeners: EXCLUDED[id],
      requirement: REQUIREMENTS[id],
      retain: true,
      parse(raw: unknown): ClaimInput<N> {
        let input: ClaimInput<N>;
        try { input = parseClaimInput(id, raw); } catch { throw new OperationError("invalid_request", "invalid_input"); }
        deepFreeze(input);
        const request = Object.freeze({ operation: id, input }) as unknown as ClaimRequest;
        attempts.set(input, { request, prepared: false, worktreeAvailable: null, executed: false });
        return input;
      },
      resources: input => referencesOf(attemptOf(input, id).request),
      effect: effect as unknown as ClaimOperation<N>["effect"],
      publicKeys: claimResultKeys[id] as unknown as ClaimOperation<N>["publicKeys"],
      project: project(id),
    };
    const transitions = TRANSITIONS[id];
    if (transitions) operation.transitions = transitions;
    if (id !== "claim.acquire") {
      // D3-5: the registration's lifecycle coordination alone, held through the write and its confirmation.
      operation.acquire = async (input: ClaimInput<N>, signal: AbortSignal | undefined): Promise<Lease> => {
        const { registrationId } = attemptOf(input, id).request.input;
        return heldLease(await ports.hold(registrationId, signal));
      };
    }
    if (id === "claim.acquire") {
      operation.acquire = async (input: ClaimInput<N>, signal: AbortSignal | undefined): Promise<Lease> => {
        const attempt = attemptOf(input, "claim.acquire");
        if (attempt.prepared) throw corrupt("preparation_repeated");
        attempt.prepared = true;
        const { registrationId, worktreePath } = (attempt.request as Extract<ClaimRequest, { operation: "claim.acquire" }>).input;
        const prepared: unknown = await ports.prepare({ registrationId, worktreePath }, signal);
        let method: unknown, available: unknown;
        try { method = own(prepared, "release"); available = own(prepared, "worktreeAvailable"); } catch { method = undefined; }
        if (typeof method !== "function") throw corrupt("invalid_lease");
        const lease: Lease = Object.freeze({ release: () => Reflect.apply(method as () => unknown, prepared, []) as void });
        if (typeof available !== "boolean") {
          // A malformed verdict still gives its lease back before the refusal.
          try { lease.release(); } catch { /* the refusal stands */ }
          throw corrupt("invalid_preparation");
        }
        attempt.worktreeAvailable = available;
        return lease;
      };
    }
    return Object.freeze(operation);
  };

  const entries = claimOperationIds.map(id => [id, define(id)] as const);
  return Object.freeze(Object.fromEntries(entries)) as unknown as ClaimOperations;
}

/** The four frozen definitions over bootstrap's ports, keyed by full operation ID. */
export function createClaimOperations(ports: ClaimPorts): ClaimOperations {
  if (typeof ports?.prepare !== "function" || typeof ports.hold !== "function" || typeof ports.projectStatus !== "function" || typeof ports.legacyOccupied !== "function"
    || typeof ports.readClaim !== "function"
    || typeof ports.acquire !== "function" || typeof ports.renew !== "function" || typeof ports.release !== "function" || typeof ports.forceRelease !== "function") {
    throw new TypeError("Invalid claim ports.");
  }
  // Bound once: a port swapped on the object later is never called.
  const bound: ClaimPorts = Object.freeze({
    prepare: ports.prepare.bind(ports),
    hold: ports.hold.bind(ports),
    projectStatus: ports.projectStatus.bind(ports),
    legacyOccupied: ports.legacyOccupied.bind(ports),
    readClaim: ports.readClaim.bind(ports),
    acquire: ports.acquire.bind(ports),
    renew: ports.renew.bind(ports),
    release: ports.release.bind(ports),
    forceRelease: ports.forceRelease.bind(ports),
  });
  return definitions(bound);
}
