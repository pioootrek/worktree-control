import { listenerKinds, type ListenerKind, type ProjectId } from "@/shared/contracts/operations";
import type { CoordinationPurpose, CurrentAuthority } from "./authentication-context";
import type { Decision } from "./decide";
import type { ReleaseContext } from "./release";
import {
  frozenOperationRequirement, isSlotName,
  type OperationRequirement, type ResolvedResources, type ResourceRef, type ResourceRelation, type StoredPrincipal,
} from "./requirements";
import type { ResourceResolver } from "./resolver";

/** What an admitted phase hands to operation code. Contains no credential material. */
export interface PhaseScope {
  authority: CurrentAuthority;
  resources: ResolvedResources;
  release: ReleaseContext;
  resolver: ResourceResolver;
  now: number;
  signal: AbortSignal | undefined;
  /**
   * Application authorization interface (`29cf8fa5` delta 6): decides
   * `requirement` for a principal stored with a resource (for example a
   * request's submitter) on its current grants, without replacing the
   * caller's context. `resources` defaults to this phase's resources. Usable
   * only while this admitted phase runs synchronously; afterwards (and in an
   * idle effect, which runs outside admission) it throws
   * `internal`/`phase_closed`.
   */
  authorizePrincipal(principal: StoredPrincipal, requirement: OperationRequirement, resources?: ResolvedResources): Decision;
  /**
   * D3-2c: present only in the admitted phase of a read whose ID is
   * `knowledge.check_attachment_batch` (`run` and every phase of
   * `readRelease`, a reproducing one included); absent everywhere else. The
   * retained result of a completed `knowledge.create_attachment` that this
   * phase's principal made under `key`, or `null` when there is no record.
   * Synchronous and read-only: it writes no record and never compares the
   * upload's fingerprint, so the manifest metadata is compared by the caller.
   *
   * In this order: the phase still open (`internal`/`phase_closed`), a valid
   * runner key (`invalid_request`/`invalid_idempotency_key`), the fixed batch
   * gate on the current resolution (`attachments:read`, `attachments:write`
   * and `same_project` over the `project` and `record` slots), a store and a
   * fingerprint key (`unavailable`/`idempotency_unavailable`), the lookup in
   * the upload's key space for this principal only (a malformed record is
   * `internal`/`invalid_idempotency_record`), then on a record: this phase's
   * gate and the fixed gate on the record's resolution (a denial reveals
   * nothing about it), another target (`conflict`/`idempotency_conflict`),
   * the same target with a changed mapping (`conflict`/`resource_changed`),
   * and its state: `reserved` or `started` is `conflict`/`request_in_progress`,
   * `unknown` is `conflict`/`previous_attempt_outcome_unknown` with retry
   * `inspect_first` and no effect (this is a read; the upload's own replay
   * still answers `outcome_unknown`). A
   * completed record answers a fresh validated copy of its retained
   * `{ value }` result.
   */
  attachmentRetry?(key: string): AttachmentRetry | null;
}

/** A completed upload's retained result, as `PhaseScope.attachmentRetry` copies it. */
export type AttachmentRetry = Readonly<{ value: unknown }>;

/**
 * The resulting state of a declared transition slot, as the handler reports
 * it after its commit point. The runner confirms it with the resolver before
 * it releases anything (see `MutationOperation.transitions`).
 */
export type TransitionResult =
  | { kind: "unchanged" }
  | { kind: "removed" }
  /**
   * `projectId: null`: the slot is now parentless (no project); a change to or
   * from it is a reparenting like any other. `version` (exact confirmation,
   * D3-5): the resolver version the store returned for its write; when given,
   * the runner confirms only a resolution with exactly that version, so a
   * successor's later writes (an acquisition and a release before the
   * confirmation, for example) are never confirmed as this effect's own.
   */
  | { kind: "changed"; projectId: ProjectId | null; relation: ResourceRelation | null; version?: number };

/** Scope of every effect. */
export interface EffectScope extends PhaseScope {
  /**
   * Reports the resulting state of a slot listed in `transitions`. Allowed
   * only past the commit point and before the handler settles; a later call
   * replaces an earlier one for the same slot. Throws `internal` for an
   * undeclared slot, a malformed result, before the commit point or after
   * the handler settled.
   */
  transition(slot: string, result: TransitionResult): void;
}

/** What one fresh decision between steps of an idle effect allowed (D3-5): its own clock sample and resolution. */
export interface RecheckPhase {
  /** The phase's time: one new sample of the runtime clock, the one its decision and resolution used. */
  readonly now: number;
  /** The current resolution that decision allowed (past the commit point: as the release rules confirm it). */
  readonly resources: ResolvedResources;
}

/** Scope of an idle effect, which runs outside admission. */
export interface IdleEffectScope extends EffectScope {
  /**
   * A fresh decision between steps of a multi-step effect (for example after
   * the stop inside a restart, before the start): re-enters admission,
   * revalidates authority, reads current grants, re-resolves every resource
   * and requires the resolution of the commit point (before it: of the
   * admitted effect) unchanged and the request not aborted. Call it while
   * holding the lifecycle coordination (the lease from `acquire`), so the
   * answer stays true until the next step. Rejects with the denial. A refusal
   * rethrown unchanged by the handler past its commit point is reported with
   * its own category and reason and effect `committed`: the earlier steps
   * happened, the refused one did not begin.
   *
   * D3-5: before the commit point a delivery's (`mutationRelease`) release
   * policy applies as well. With `read`, the call resolves to what `read`
   * returns: it runs synchronously in the same admitted phase, right after
   * that phase's decision, with that phase's time and resolution, for
   * synchronous store reads the next step needs; a throw is that step's
   * refusal (classified, effect as for any refusal of `recheck`).
   */
  recheck(): Promise<void>;
  recheck<T>(read: (phase: RecheckPhase) => T): Promise<T>;
  /**
   * D3-5: the same fresh decision as `recheck()`, synchronously on the
   * caller's stack, with a new clock sample. For an adapter's own
   * synchronous admitted section (for example a process manager's
   * `beforeSpawn` hook, or the step that signals a process tree) immediately
   * before an irreversible step, so nothing interleaves between the decision
   * and the step: never call it across an await, and do the step in the same
   * synchronous section. The caller must hold an admitted phase (the grants
   * and the resolution read storage); the runner cannot see it. Returns the
   * phase's time, the only valid `now` for a store check in that section.
   * Throws the typed refusal; a handler rethrows it unchanged (past the
   * commit point it is reported with effect `committed`).
   */
  decideNow(): { readonly now: number };
}

/** Facts available to finalization, which runs even after revocation and therefore gets no authority. */
export interface FinalizeScope { resources: ResolvedResources }

export type EffectOutcome<T> = { ok: true; value: T } | { ok: false; error: unknown };

/**
 * A held SQL-free resource such as a project lock. The runner owns it from the
 * moment `acquire` resolves and releases it exactly once, on every path.
 */
export interface Lease { release(): void }

interface OperationBase<Input> {
  /** Stable dotted ID, e.g. `session.describe`. */
  id: string;
  /**
   * Listeners this operation is never registered on, in any mode. A transport
   * asks `OperationRegistry.availableOn`; the runner refuses such a call as
   * `not_found`/`operation_not_registered` before it parses the input. Used
   * where the actor alone cannot tell surfaces apart: in open and token mode
   * the dashboard and MCP share the installation actor, so `claim.force_release`
   * and `runtime.force_stop` exclude `mcp` (owner decision `fb1567d5`).
   */
  excludedListeners?: readonly ListenerKind[];
  /**
   * The operation administers better-auth accounts (dispositions 4.8,
   * OPEN-19). In open and token mode every caller, full authority included,
   * gets `unavailable`/`accounts_not_enabled`. The runner decides it on the
   * live authority of each admitted phase, right after revalidation, the
   * listener exclusion and the request's release policy, so a forged or
   * revoked context is still `unauthenticated`, a request no longer eligible,
   * connected or in time gets the policy's refusal, and nothing (no grant
   * read, resolution, record lookup, reservation or replay) happens before
   * it. Input and key refusals found before the first admission
   * (`invalid_request`, and a key without a store,
   * `unavailable`/`idempotency_unavailable`) keep their usual precedence on
   * every transport, also when a buffered refusal is reproduced.
   */
  requiresAccounts?: true;
  /** One schema for every transport. Throw anything for `invalid_request`. */
  parse(raw: unknown): Input;
  /** Named typed references; each resolves to exactly one project or not-found. */
  resources(input: Input): Readonly<Record<string, ResourceRef>>;
  requirement: OperationRequirement;
}

interface ProjectedOperation<Input, InternalResult, PublicResult extends object> extends OperationBase<Input> {
  /** Allowlisted top-level keys of the public result; anything else fails release. */
  publicKeys: readonly (keyof PublicResult & string)[];
  /** The single place deciding what an internal result releases to this caller. */
  project(result: InternalResult, release: ReleaseContext): PublicResult;
}

/** A synchronous read inside one admitted phase. */
export interface ReadOperation<Input, InternalResult, PublicResult extends object> extends ProjectedOperation<Input, InternalResult, PublicResult> {
  kind: "read";
  read(input: Input, scope: PhaseScope): InternalResult;
}

/**
 * Scope of an admitted effect that declares its commit point. `commit()` marks
 * the point synchronously, in the same admitted phase as the effect's final
 * check, so the decision it relies on is that phase's fresh decision.
 */
export interface AdmittedCommitScope extends EffectScope {
  commit(): void;
  /**
   * Only on test_run.enqueue, storage.refresh and godot_web.rebuild, whose
   * accepted work starts later. The work owner calls recheck inside its own
   * synchronous admission, even after delivery.
   */
  readonly workDispatch?: {
    readonly idempotencyKey: string | undefined;
    readonly recheck: () => { readonly now: number };
  };
  /**
   * D3-2c: present only for the mutation `knowledge.create_attachment` (whose
   * effect must be admitted with a declared commit point, otherwise
   * `internal`/`invalid_operation` before any reservation); absent for every
   * other operation. A full fresh decision while this admitted phase still
   * runs synchronously (`internal`/`phase_closed` after it): authority
   * revalidation, current grants and the resolution of the commit point (before
   * it: of the admitted effect) unchanged.
   *
   * - Before `commit()`: also the request's release policy (for a delivery)
   *   and cancellation. A refusal is latched: it throws now and on every later
   *   `recheckAttachment()` or `commit()`, and it is the attempt's answer,
   *   effect `not_started`, whatever the handler throws afterwards; a handler
   *   that swallows it and settles successfully is `outcome_unknown` with the
   *   refusal's reason. `commit()` without a successful check before it is
   *   refused, latched, as `internal`/`attachment_precheck_missing`.
   * - After `commit()`: inside the metadata transaction, before its write,
   *   without the release policy or the signal (the caller's departure changes
   *   nothing past the commit point). Writes no record. A refusal is latched
   *   and makes the outcome unknown with its reason, also when the handler
   *   swallows it; the transaction it throws through rolls back. A handler that
   *   settles successfully without a successful check after its commit is
   *   `outcome_unknown`/`attachment_recheck_missing`.
   *
   * `commit()` writes the `started` record, so it is called before the
   * metadata transaction opens, never inside it.
   */
  recheckAttachment?(): void;
  /** Only on backup.create: the runner's key, or a fresh one for an unkeyed request. The accepted copy is recorded under it. */
  readonly requestKey?: string;
}

/**
 * Scope of an idle effect that declares its commit point. `commit()` always
 * re-enters admission and takes a fresh decision (authority, resources,
 * resolution unchanged, not aborted) before it marks the point; it rejects
 * with that denial otherwise. It is the only way to cross the point.
 */
export interface IdleCommitScope extends IdleEffectScope {
  commit(): Promise<void>;
  /** Only on test_run.admin_stop. The audit ID is the runner's key or a fresh ID for an unkeyed stop. */
  readonly adminRequestId?: string;
  /** Only on backup.restore, as on `AdmittedCommitScope`. */
  readonly requestKey?: string;
}

/**
 * Scope of a provider effect (D3-1d): an asynchronous handler, run outside
 * admission, whose writes happen inside a provider operation that holds the
 * connection borrow. Both methods are synchronous, are called by the
 * provider's own hooks on the borrow's stack and decide through
 * `OperationRuntime.providerDecision`, never through admission (which the
 * borrow excludes). Neither may be called after the handler settled
 * (`internal`/`effect_scope_closed`).
 *
 * - `commit()`: called once, outside any SQL transaction, immediately before
 *   the provider opens its write. A fresh decision of the full runner
 *   recheck (authority, grants, resolution unchanged, not aborted) and, for a
 *   delivery, a fresh release policy (eligibility, connection, deadline,
 *   cancellation), then the commit point: a keyed attempt records `started`.
 *   A refusal is latched: it throws the typed refusal now and on every later
 *   `commit()` or `recheck()`, and it is the attempt's answer whatever the
 *   provider throws or returns afterwards. A provider that swallows it and
 *   settles successfully gets that refusal's reason with an unknown outcome.
 * - `recheck()`: called after `commit()`, at the entry of the provider's SQL
 *   transaction and before its first write. A full fresh authorization against
 *   the commit-point resolution (with declared transitions: the release rules
 *   between steps), without the release policy: past the commit point the
 *   caller's departure changes nothing. A refusal is latched and makes the
 *   outcome unknown. A handler that settles successfully without a successful
 *   `recheck()` after its commit is `outcome_unknown`/`provider_recheck_missing`.
 *
 * Everything the handler throws past the commit point is `outcome_unknown`.
 */
export interface ProviderCommitScope extends EffectScope { commit(): void; recheck(): void }

/**
 * Exactly one bounded effect. `commitPoint` (decision N) is fixed by the
 * definition, never by what the handler happens to do:
 *
 * - `"entry"` (or absent): the handler is past its commit point when it is
 *   invoked; anything it throws is `outcome_unknown`.
 * - `"declared"`: the handler gets a `commit()` scope. Before it calls
 *   `commit()`, a typed error keeps its category with effect `not_started` and
 *   an untyped one is `internal`/`not_started`; the reservation is released.
 *   From the commit on, anything thrown is `outcome_unknown`. Settling
 *   successfully without having committed is `outcome_unknown`
 *   (`commit_point_not_declared`).
 */
export type OperationEffect<Input, InternalResult> =
  /** Synchronous store effect in the same admitted phase as its final check. */
  | { mode: "admitted"; commitPoint?: "entry"; run(input: Input, scope: EffectScope): InternalResult }
  | { mode: "admitted"; commitPoint: "declared"; run(input: Input, scope: AdmittedCommitScope): InternalResult }
  /** SQL-free effect started right after its final check; completion re-enters reserved admission. */
  | { mode: "idle"; commitPoint?: "entry"; run(input: Input, scope: IdleEffectScope): Promise<InternalResult> }
  | { mode: "idle"; commitPoint: "declared"; run(input: Input, scope: IdleCommitScope): Promise<InternalResult> }
  /**
   * Provider write (D3-1d): started right after its final check, outside
   * admission, completed under reserved admission like an idle effect; its
   * commit point and transaction-entry check run on the provider's borrow
   * (`ProviderCommitScope`). Always declares its commit point and never takes
   * `acquire`. Accepted by `run` and `mutationRelease`; the runtime must supply
   * `providerDecision`, otherwise `internal`/`provider_decision_unavailable`
   * before any reservation.
   */
  | { mode: "provider"; commitPoint: "declared"; run(input: Input, scope: ProviderCommitScope): Promise<InternalResult> };

/**
 * A mutation: resolve and check; optional SQL-free wait (`acquire`); recheck
 * and one bounded effect; mandatory finalization; release after a recheck.
 */
export interface MutationOperation<Input, InternalResult, PublicResult extends object> extends ProjectedOperation<Input, InternalResult, PublicResult> {
  kind: "mutation";
  acquire?(input: Input, signal: AbortSignal | undefined): Promise<Lease>;
  /**
   * Exactly one bounded effect; see `OperationEffect` for the commit point.
   * Without a declared commit point, anything it throws is reported as an
   * unknown outcome (`outcome_unknown`, keeping the thrown reason).
   */
  effect: OperationEffect<Input, InternalResult>;
  /** Audit, receipt and owned cleanup of an effect that began. Synchronous, reserved admission. */
  finalize?(input: Input, outcome: EffectOutcome<InternalResult>, scope: FinalizeScope): void;
  /**
   * Accept idempotency keys: an admitted reservation per operation, principal
   * and key (see `IdempotencyStore`). The raw input must then be JSON-domain
   * data accepted by the strict serializer; `parse` receives its canonical
   * copy (decision V). The fingerprint is a keyed digest of that canonical
   * text (`29cf8fa5` delta 7); the text itself is never stored. The internal
   * result (or, for a secret-bearing operation, only its receipt) is retained
   * for replay and must be structured-cloneable plain data.
   */
  retain?: true;
  /**
   * Expected transitions (`29cf8fa5` delta 2): slots whose resource this
   * effect changes or removes. For each, the handler reports the result
   * (`EffectScope.transition`) and the runner confirms it with the resolver
   * at completion. Release and replay then decide on the resolution recorded
   * at the commit point (historical authority), decide again on the resulting
   * resolution (predicates on declared slots, and requirements on removed
   * slots, left out), and require the current resolution to equal the
   * confirmed result for declared slots and the commit-point resolution for
   * every other slot. An unconfirmed result releases nothing.
   */
  transitions?: readonly string[];
  /**
   * Secret-bearing (`29cf8fa5` delta 7). Requires `retain`. The store keeps
   * only `receipt(result)`: a flat record of IDs, names, revisions and
   * timestamps (`receiptValue`), never the input or a secret output. The first
   * response is `project(result)`, which may deliver a secret once; a replay
   * returns `projectReceipt(receipt)`, checked against `publicKeys`.
   */
  secret?: {
    receipt(result: InternalResult): Receipt;
    projectReceipt(receipt: Receipt, release: ReleaseContext): PublicResult;
  };
}

/** What a secret-bearing operation retains: identifiers and revisions only. */
export type ReceiptValue = string | number | boolean | null | readonly (string | number)[];
export type Receipt = Readonly<Record<string, ReceiptValue>>;

/**
 * A query (`29cf8fa5` delta 1): authorization and `plan` in one admitted
 * phase; `work` (discovery, hashing, filesystem reads) outside admission,
 * cancellable and bounded; then a fresh decision with an unchanged resolution
 * before `project` releases anything. Nothing a query does may be an effect.
 */
export interface QueryOperation<Input, InternalResult, PublicResult extends object, Plan = unknown> extends ProjectedOperation<Input, InternalResult, PublicResult> {
  kind: "query";
  /** Synchronous, in the admitted phase that authorized the query: what the work needs from authorized state. */
  plan(input: Input, scope: PhaseScope): Plan;
  /** Asynchronous work outside admission. Must stop when `signal` aborts (cancellation or the deadline). */
  work(plan: Plan, signal: AbortSignal): Promise<InternalResult>;
  /** Bound of the work in milliseconds; at most the runtime's query deadline, which also applies when absent. */
  timeoutMs?: number;
}

export type Operation<Input, InternalResult, PublicResult extends object> =
  | ReadOperation<Input, InternalResult, PublicResult>
  | MutationOperation<Input, InternalResult, PublicResult>
  | QueryOperation<Input, InternalResult, PublicResult>;

/** Longest wait a bounded one-event stream may take (the matrix: default 10 s, maximum 20 s). */
export const MAX_WAIT_TIMEOUT_MS = 20_000;

/** Every event is a data release: authorized and projected individually. */
export interface StreamOperation<Input, InternalEvent, PublicEvent extends object> extends OperationBase<Input> {
  kind: "stream";
  publicKeys: readonly (keyof PublicEvent & string)[];
  open(input: Input, scope: PhaseScope): AsyncIterable<InternalEvent>;
  /** `null` withholds this event from this caller. */
  projectEvent(event: InternalEvent, release: ReleaseContext): PublicEvent | null;
  /**
   * A wait (`29cf8fa5` delta 1; there is no `wait` kind): a stream of at most
   * one released event. At most `maxWaiters` such streams of this operation are
   * open at once per runner; another is `busy`/`too_many_waiters`. The stream
   * ends with `done` and no event after `timeoutMs(input)` milliseconds (1 to
   * `MAX_WAIT_TIMEOUT_MS`), and ends after its one event; either way the source
   * is disposed.
   *
   * `answer` (D3-3c) makes the wait releasable as one response through
   * `OperationRunner.waitRelease`: synchronous, in the final admitted phase
   * after the event, the timeout or the source's own end, on a fresh decision
   * with the opening's resolution unchanged. It computes the fresh public
   * result (a timeout included) from current state; the event only wakes the
   * caller. Checked against `publicKeys` like an event.
   */
  wait?: { maxWaiters: number; timeoutMs(input: Input): number; answer?(input: Input, scope: PhaseScope): PublicEvent };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyOperation = Operation<any, any, any> | QueryOperation<any, any, any, any> | StreamOperation<any, any, any>;

const OPERATION_ID = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;
/**
 * Listeners on which no coordination session exists: the worker listener
 * refuses every presentation and an offline context never holds one. An
 * operation whose requirement carries `liveSession` must exclude both.
 */
const SESSIONLESS_LISTENERS: readonly ListenerKind[] = Object.freeze(["worker", "offline"]);
const PUBLIC_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/**
 * Validates an operation definition and freezes it with a deeply frozen
 * requirement, allowlist and effect. Throws `TypeError` for anything malformed.
 */
function sealed<T extends AnyOperation>(operation: T): T {
  if (typeof operation !== "object" || operation === null) throw new TypeError("Invalid operation.");
  if (typeof operation.id !== "string" || !OPERATION_ID.test(operation.id)) throw new TypeError(`Invalid operation ID: ${String(operation.id)}`);
  const kind: unknown = operation.kind;
  if (kind !== "read" && kind !== "mutation" && kind !== "stream" && kind !== "query") throw new TypeError("Unknown operation kind.");
  if (typeof operation.parse !== "function" || typeof operation.resources !== "function") throw new TypeError("An operation needs parse and resources.");
  const keys: unknown = operation.publicKeys;
  if (!Array.isArray(keys) || !keys.every(key => typeof key === "string" && PUBLIC_KEY.test(key))) throw new TypeError("Invalid public key allowlist.");
  const requirement = frozenOperationRequirement(operation.requirement);
  const fields: Record<string, unknown> = { requirement, publicKeys: Object.freeze([...keys]) };
  const excluded = frozenListeners(operation.excludedListeners);
  if (excluded) fields.excludedListeners = excluded;
  // D3-4 decision L5: an operation that needs a live coordination session is never reachable where no session can exist.
  if (requirement.liveSession === true && SESSIONLESS_LISTENERS.some(listener => listenerAllowed({ excludedListeners: excluded }, listener))) {
    throw new TypeError("An operation that needs a live coordination session excludes the worker and offline listeners.");
  }
  const accounts: unknown = operation.requiresAccounts;
  if (accounts !== undefined && accounts !== true) throw new TypeError("`requiresAccounts` is either absent or true.");
  // The value read and checked here is the one registered, whatever an accessor would answer later.
  if (accounts === true) fields.requiresAccounts = true;
  if (operation.kind === "query") {
    if (typeof operation.plan !== "function" || typeof operation.work !== "function") throw new TypeError("A query needs plan and work.");
    const timeout: unknown = operation.timeoutMs;
    if (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout as number) < 1)) throw new TypeError("Invalid query timeout.");
  }
  if (operation.kind === "stream" && operation.wait !== undefined) {
    const wait: unknown = operation.wait;
    const { maxWaiters, timeoutMs, answer } = (typeof wait === "object" && wait !== null ? wait : {}) as Record<string, unknown>;
    if (!Number.isSafeInteger(maxWaiters) || (maxWaiters as number) < 1 || typeof timeoutMs !== "function") throw new TypeError("Invalid wait bounds.");
    if (answer !== undefined && typeof answer !== "function") throw new TypeError("A wait's answer is a function.");
    // The values read and checked here are the ones registered, whatever an accessor would answer later.
    fields.wait = Object.freeze({ maxWaiters, timeoutMs, ...(answer !== undefined ? { answer } : {}) });
  }
  if (operation.kind === "mutation") {
    const transitions: unknown = operation.transitions;
    if (transitions !== undefined) {
      if (!Array.isArray(transitions) || transitions.length === 0 || !transitions.every(isSlotName) || new Set(transitions).size !== transitions.length) {
        throw new TypeError("`transitions` lists distinct valid slot names.");
      }
      fields.transitions = Object.freeze([...transitions]);
    }
    const secret: unknown = operation.secret;
    if (secret !== undefined) {
      const { receipt, projectReceipt } = (typeof secret === "object" && secret !== null ? secret : {}) as Record<string, unknown>;
      if (typeof receipt !== "function" || typeof projectReceipt !== "function") throw new TypeError("A secret-bearing operation needs receipt and projectReceipt.");
      if (operation.retain !== true) throw new TypeError("A secret-bearing operation must declare `retain`.");
      fields.secret = Object.freeze({ ...(secret as object) });
    }
    const effect: unknown = operation.effect;
    if (typeof effect !== "object" || effect === null) throw new TypeError("A mutation needs an effect.");
    const { mode, commitPoint, run } = effect as Record<string, unknown>;
    if (mode !== "admitted" && mode !== "idle" && mode !== "provider") throw new TypeError("Unknown effect mode.");
    if (commitPoint !== undefined && commitPoint !== "entry" && commitPoint !== "declared") throw new TypeError("Unknown commit point.");
    if (mode === "provider" && commitPoint !== "declared") throw new TypeError("A provider effect declares its commit point.");
    if (mode === "provider" && operation.acquire !== undefined) throw new TypeError("A provider effect takes no acquire.");
    if (typeof run !== "function") throw new TypeError("An effect needs run.");
    if (operation.retain !== undefined && operation.retain !== true) throw new TypeError("`retain` is either absent or true.");
    fields.effect = Object.freeze({ ...(effect as object) });
  }
  const copy = Object.freeze(Object.assign(Object.create(Object.getPrototypeOf(operation) as object | null) as T, operation, fields));
  // A genuine trusted coordination definition keeps its trust in its sealed copy; nothing else gains any.
  const trust = coordinationTrusts.get(operation);
  if (trust) coordinationTrusts.set(copy, trust);
  return copy;
}

// ---------------------------------------------------------------------------
// Trusted coordination operations (D1c-1)

/**
 * The narrowly trusted hooks of a coordination operation, read by the runner
 * only. The runner derives the purpose it revalidates every phase with from
 * this trust, never from an operation's ID, a flag or a request, so a look-alike
 * definition, a copy or a proxy of a trusted one gets none: it is an ordinary
 * operation, which a dedicated `open` or `close` presentation cannot reach.
 */
export interface CoordinationTrust {
  readonly purpose: CoordinationPurpose;
  /**
   * `open` only: canonical text of the verified facts of this phase's
   * authority (actor, listener, mode, installation, policy generation and the
   * complete binding). The runner binds a keyed request's fingerprint to it at
   * its first admission, so the same key in the same principal namespace under
   * a different binding is `conflict`/`idempotency_conflict`. Synchronous; a
   * throw refuses the admission.
   */
  readonly admission?: (authority: CurrentAuthority) => string;
  /**
   * The final confirmation of a fresh release: called synchronously
   * immediately before the projection of the effect's own result, in every
   * release phase (a staged one included), after every ordinary check; never
   * for a retained receipt's replay. Throws a typed refusal when the stored
   * session no longer confirms `result` under this phase's authority.
   */
  readonly confirm: (authority: CurrentAuthority, result: unknown, now: number) => void;
}

const coordinationTrusts = new WeakMap<object, CoordinationTrust>();
let brandingClaimed = false;
const COORDINATION_PURPOSES: readonly unknown[] = Object.freeze(["open", "renew", "close"]);

/**
 * The trust of a coordination operation definition: the exact frozen object
 * the trusted factory produced, or the registry's sealed copy of it.
 * `undefined` for anything else, a copy, a derived object or a proxy included.
 * A lookup by identity; it reads nothing of the value. Never throws.
 * @internal
 */
export function coordinationTrustOf(operation: unknown): CoordinationTrust | undefined {
  return typeof operation === "object" && operation !== null ? coordinationTrusts.get(operation) : undefined;
}

/** Whether the frozen requirement is exactly `authenticated`, with no agent or fresh-login flag. */
function authenticatedOnly(requirement: OperationRequirement): boolean {
  const keys = Object.keys(requirement);
  return keys.length === 1 && keys[0] === "require" && requirement.require.kind === "authenticated";
}

/**
 * Validates one coordination definition against its purpose and returns a
 * sealed, frozen copy carrying the trust. Exactly `coordination.<purpose>`, a
 * mutation with an admitted effect (`open` and `renew` declare their commit
 * point, `close` commits at entry), `authenticated` alone, no resources,
 * excluded from the worker and offline listeners, without `acquire`,
 * finalization, transitions or account gate; `open` alone retains and is
 * secret-bearing and binds its fingerprint (`admission`). Throws `TypeError`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function trustedCoordination<T extends MutationOperation<any, any, any>>(operation: T, trust: CoordinationTrust): T {
  const copy = sealed(operation);
  if (typeof trust !== "object" || trust === null) throw new TypeError("Invalid coordination trust.");
  const { purpose, admission, confirm } = trust;
  if (!COORDINATION_PURPOSES.includes(purpose) || typeof confirm !== "function") throw new TypeError("Invalid coordination trust.");
  const opening = purpose === "open";
  if (opening ? typeof admission !== "function" : admission !== undefined) throw new TypeError("Only coordination.open binds its admission.");
  if (copy.kind !== "mutation" || copy.id !== `coordination.${purpose}`) throw new TypeError("Invalid coordination operation.");
  const { mode, commitPoint } = copy.effect as { mode: unknown; commitPoint?: unknown };
  if (mode !== "admitted" || (purpose === "close" ? commitPoint !== undefined && commitPoint !== "entry" : commitPoint !== "declared")) {
    throw new TypeError("Invalid coordination effect.");
  }
  if (copy.acquire !== undefined || copy.finalize !== undefined || copy.transitions !== undefined || copy.requiresAccounts !== undefined) {
    throw new TypeError("Invalid coordination operation.");
  }
  if (!authenticatedOnly(copy.requirement)) throw new TypeError("Invalid coordination requirement.");
  const excluded = copy.excludedListeners;
  if (!excluded || excluded.length !== 2 || !excluded.includes("worker") || !excluded.includes("offline")) throw new TypeError("Invalid coordination listeners.");
  if (opening ? copy.retain !== true || copy.secret === undefined : copy.retain !== undefined || copy.secret !== undefined) {
    throw new TypeError("Invalid coordination retention.");
  }
  coordinationTrusts.set(copy, Object.freeze({ purpose, ...(opening ? { admission } : {}), confirm }));
  return copy;
}

/**
 * The only way to create a trusted coordination definition, handed out once.
 * The coordination operations module claims it while it loads; any later
 * claim throws, and a claim made before it makes that module fail to load
 * rather than share it.
 * @internal
 */
export function claimCoordinationBranding(): typeof trustedCoordination {
  if (brandingClaimed) throw new Error("Coordination branding is already claimed.");
  brandingClaimed = true;
  return trustedCoordination;
}

/** Validated, frozen copy of a listener exclusion list; `undefined` when absent. */
function frozenListeners(value: unknown): readonly ListenerKind[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(each => (listenerKinds as readonly unknown[]).includes(each)) || new Set(value).size !== value.length) {
    throw new TypeError("Invalid listener exclusion.");
  }
  return Object.freeze([...value] as ListenerKind[]);
}

/** Whether an operation definition may be called through `listener`. Reads only the frozen exclusion list. */
export function listenerAllowed(operation: { excludedListeners?: readonly ListenerKind[] }, listener: ListenerKind): boolean {
  const excluded: unknown = operation.excludedListeners;
  if (excluded === undefined) return true;
  // A malformed list fails closed: the operation is available nowhere.
  return Array.isArray(excluded) && !excluded.includes(listener);
}

/**
 * Closed set of operations. Rejects duplicate and malformed IDs, malformed
 * requirements (unknown permissions, invalid slot names), allowlists and
 * effects. Registers a frozen copy whose requirement, allowlist and effect are
 * deeply frozen; use the returned value.
 */
export class OperationRegistry {
  readonly #operations = new Map<string, AnyOperation>();

  register<T extends AnyOperation>(operation: T): T {
    const copy = sealed(operation);
    if (this.#operations.has(copy.id)) throw new TypeError(`Duplicate operation ID: ${copy.id}`);
    this.#operations.set(copy.id, copy);
    return copy;
  }

  get(id: string): AnyOperation | undefined { return this.#operations.get(id); }
  ids(): string[] { return [...this.#operations.keys()].sort(); }
  /** Whether a transport serving `listener` may register operation `id`. `false` for an unknown ID. */
  availableOn(id: string, listener: ListenerKind): boolean {
    const operation = this.#operations.get(id);
    return !!operation && listenerAllowed(operation, listener);
  }
  /** Every operation a transport serving `listener` may register, sorted. */
  idsOn(listener: ListenerKind): string[] { return this.ids().filter(id => this.availableOn(id, listener)); }
}
