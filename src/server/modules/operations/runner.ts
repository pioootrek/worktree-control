import { createHmac, randomUUID } from "node:crypto";
import { databaseUnavailable, idleWithCompletion, type DatabaseAdmission } from "@/server/database-admission";
import { configurationMutationIds } from "@/shared/contracts/configuration-operations";
import { projectTransferIds } from "@/shared/contracts/project-transfer";
import type { EffectState, ListenerKind, ProjectId, PublicOperationError } from "@/shared/contracts/operations";
import {
  currentAuthorityWithCredential, isListenerClosure, matchesCoordinationPurpose, mintedListener, unclaimedRequester,
  type AuthenticationContext, type CoordinationPurpose, type CredentialRef, type CurrentAuthority,
} from "./authentication-context";
import { copySession } from "./coordination-binding";
import { decideWith, durablePrincipal } from "./decide";
import { admissionFailureOf, classify, classifyBeforeCommit, OperationError, publicError } from "./errors";
import { effectivePermissions, type EffectivePermissions, type GrantsSnapshot } from "./grants";
import {
  coordinationTrustOf, listenerAllowed, MAX_WAIT_TIMEOUT_MS,
  type AnyOperation, type AttachmentRetry, type CoordinationTrust, type EffectOutcome, type EffectScope, type IdleEffectScope, type Lease, type RecheckPhase, type MutationOperation, type Operation, type PhaseScope,
  type ProviderCommitScope, type QueryOperation, type ReadOperation, type Receipt, type StreamOperation, type TransitionResult,
} from "./operation";
import { decideForPrincipal } from "./principal";
import { canonicalJson, createReleaseContext, releaseError, releaseValue, serializeRelease, type ReleaseContext } from "./release";
import {
  allOf, authenticated, collectionPermissions, frozenOperationRequirement, isSlotName, onProject, sameProject, usesAnyProject,
  type OperationRequirement, type Requirement, type ResolvedResource, type ResolvedResources, type ResourceRef,
} from "./requirements";
import {
  copyRelation, copyResolution, copyResolvedResource, resolveAll, resolveAllowingMissing, sameRelation, sameResolution, type ResourceResolver,
} from "./resolver";
import { absorb, holds, isThenable, synchronous } from "./synchronous";

/**
 * Identifies one idempotent request. `principal` is never caller-supplied:
 *
 * - a human or agent: `account:<accountId>`. Accounts never share a key space,
 *   so one account can never replay another's result;
 * - every installation caller: `installation`; every operator (unix or
 *   offline): `operator`. These actors are shared by all their callers and
 *   hold full authority over the same data, so their keys share one space per
 *   actor kind: the same key from two such callers is deduplicated (or is a
 *   fingerprint conflict) rather than executed twice.
 */
export interface IdempotencyKey { operationId: string; principal: string; idempotencyKey: string }

/**
 * - `reserved`: admitted, effect not begun (possibly waiting for a lock, or a
 *   handler before its declared commit point);
 * - `started`: the handler crossed its commit point; the effect may have begun;
 * - `completed`: the effect committed and finalization succeeded; `result` holds the internal result;
 * - `unknown`: the effect's outcome is unknown or its cleanup is unconfirmed.
 */
export type IdempotencyState = "reserved" | "started" | "completed" | "unknown";

export interface IdempotencyRecord {
  /** Opaque ID of the attempt that owns a `reserved` or `started` record. */
  attempt: string;
  /**
   * Keyed digest of the canonical input (`hmac-sha256:v1:<hex>`, decision V
   * and `29cf8fa5` delta 7). Never the input text.
   */
  fingerprint: string;
  /** Resources resolved when the attempt was admitted (and, once started, at its commit point). */
  resources: ResolvedResources;
  state: IdempotencyState;
  /**
   * Retained result of a `completed` attempt: the internal result, or for a
   * secret-bearing operation only its receipt. JSON-domain: it passes the
   * strict release serializer (`serializeRelease`), which the runner applies
   * before the first projection, so a first release and a replay project the
   * same value.
   */
  result?: unknown;
  /**
   * For an operation with expected transitions, the confirmed resulting
   * resolution of each declared slot (`null`: removed), recorded with a
   * `completed` attempt.
   */
  transitions?: Readonly<Record<string, ResolvedResource | null>>;
}

/**
 * Admitted idempotency reservations. Every call happens inside an admitted
 * phase and is synchronous, so a read and the following write of one phase
 * are atomic against other requests. A call that returns a promise or other
 * thenable is a failed call (decision W): its rejection is absorbed and the
 * runner proceeds as if the call had thrown. The adapter stores copies, never
 * references; the runner validates and copies every record it reads back
 * (a malformed record is `internal`/`invalid_idempotency_record`). The SQLite
 * adapter (`adapters/sqlite-idempotency.ts`, D1b) bounds retention and, at each
 * controller start, deletes `reserved` records (their effect never began) and
 * turns `started` records into `unknown`. The runner does the same, at the
 * next use of the key, for an attempt of its own that ended while the storage
 * was unusable. A typed error a call throws keeps its
 * category and reason: a full store refuses a reservation as
 * `busy`/`idempotency_capacity` with effect `not_started`.
 */
export interface IdempotencyStore {
  get(key: IdempotencyKey): IdempotencyRecord | null;
  put(key: IdempotencyKey, record: IdempotencyRecord): void;
  /** Removes the record only if it still belongs to `attempt`. */
  release(key: IdempotencyKey, attempt: string): void;
}

/** Everything the runner needs besides the operation; injected by bootstrap or tests. */
/** Receives failures the caller is not told about in detail. Calls are guarded; a throwing observer changes nothing. */
export interface OperationObserver {
  /**
   * Disposal (`return()`) of a stream source rejected, threw or did not settle
   * within `disposeTimeoutMs`. Reported for every disposal, whoever ended the
   * stream. Carries no thrown value.
   */
  streamDisposalFailed(event: Readonly<{ operationId: string; kind: "rejected" | "timed_out" }>): void;
}

/** Everything the runner needs besides the operation; injected by bootstrap or tests. */
export interface OperationRuntime {
  admission: DatabaseAdmission;
  resolver: ResourceResolver;
  /** Current active grants, read inside an admitted phase. */
  grants(): GrantsSnapshot;
  now(): number;
  idempotency?: IdempotencyStore;
  observer: OperationObserver;
  /** Bound for completing an effect that began and for finalization. Default 60 s. */
  completionDeadlineMs?: number;
  /** Bound for waiting on a stream source's disposal. Default 1 s; the source is never awaited longer. */
  disposeTimeoutMs?: number;
  /**
   * Key of the idempotency fingerprint digest, at least 32 bytes; copied at
   * construction. Its source and rotation belong to the store adapter (D6).
   * Without it an idempotency key is `unavailable`/`idempotency_unavailable`.
   */
  fingerprintKey?: Uint8Array;
  /** Upper bound of a query's asynchronous work. Default 30 s. */
  queryDeadlineMs?: number;
  /**
   * The provider borrow's decision seam (D3-1d), required by a `provider`
   * effect (absent or not a function: `internal`/`provider_decision_unavailable`
   * before any reservation). `ProviderCommitScope.commit()` calls it with
   * `"commit"`, `recheck()` with `"recheck"`. It must call `decide` exactly
   * once, synchronously, before it returns, on the borrow's stack and with the
   * borrow's authority over the controller's SQL (bootstrap:
   * `storage.runControllerOperation`), and rethrow what `decide` throws. It
   * refuses (throws without calling `decide`) unless the provider operation
   * still holds its borrow (`storage.operationActive()`), and unless the
   * borrow's transaction state fits the phase: `"commit"` outside a SQL
   * transaction (the commit point writes the `started` record), `"recheck"`
   * inside the provider's write transaction. `decide` never enters admission.
   * A call that does not invoke `decide`, invokes it twice or late, throws
   * after it, or returns a thenable, fails closed.
   */
  providerDecision?(phase: ProviderDecisionPhase, decide: () => void): void;
}

/** Which hook of a provider effect asks for a decision. */
export type ProviderDecisionPhase = "commit" | "recheck";
type ProviderDecision = (phase: ProviderDecisionPhase, decide: () => void) => void;

export interface RunOptions { signal?: AbortSignal; idempotencyKey?: string }
export type RunResult<T> = { ok: true; value: T; replayed: boolean } | { ok: false; error: PublicOperationError };
/**
 * A request-scoped release, with no defaults for eligibility, connection or deadline.
 * Callbacks are captured once, before admission, and called with this options object as receiver.
 */
export interface ReadReleaseOptions<P> extends RunOptions {
  /** Bootstrap's one current runtime/maintenance/configuration policy. Only synchronous true allows release. */
  eligible(): boolean;
  /** Only synchronous true means the caller can still receive a response. */
  connected(): boolean;
  /** Absolute deadline in the runtime clock's milliseconds; equality is expired. */
  deadline: number;
  /** Absent: direct write. Present: canonicalJson of the earlier run's public value, for this operation and input. */
  expectedCanonical?: string;
  /** Synchronous write of the fresh released value (or of the validated buffered payload). Never retried. */
  commit(value: P): void;
  /**
   * Buffered delivery of a refusal (MCP). Without it a refusal is only
   * returned, or written by `refuse`. With it, a refusal of the operation
   * itself is staged outside admission and committed only inside a fresh
   * admitted phase of the same operation and input that reproduces the
   * identical public error; then the result is `committed`. When the fresh
   * phase answers anything else, nothing staged is committed: that fresh
   * answer (`conflict`/`release_payload_changed` when it would now succeed) is
   * written by `refuse` when given, otherwise returned as `refused`. A refusal
   * of the request's release policy (recognized by its origin in this call,
   * never by its reason), a refused database admission and a failed `stage`
   * are never staged. Not combined with `expectedCanonical`.
   */
  refusal?: RefusalRelease;
  /**
   * Direct, synchronous write of a refusal (HTTP, and MCP for an answer it
   * did not stage), inside the final admitted phase that established it,
   * after a fresh release policy and the deadline. Without `refusal`, every
   * refusal of the operation is written here: one found in an admitted phase
   * in that phase (a read runs once, a query's work never runs again), one
   * found before any admission (input, key, registration) in one admitted
   * phase whose fresh authority, listener and policy checks come first and
   * whose own refusal is written instead. With `refusal`, only what the
   * staged refusal cannot carry: a different fresh denial, a success that
   * became `release_payload_changed`, and a refusal after a staged success
   * or with `expectedCanonical`. Then the result is `committed`; a throw or
   * thenable is `commit_failed`, never followed by another write. A refusal
   * of the release policy, a refused admission, invalid delivery options and
   * a failed `stage` are only returned as `refused`, for the transport. With
   * `refuse` or `refusal`, an operation's refusal that would be staged or
   * written after `signal` aborted is returned as `unavailable`/
   * `request_cancelled` instead, never with its own reason. A closed
   * listener found by a phase's revalidation, when eligibility was lost with
   * it (maintenance, shutdown), is returned as `listener_closed`: authority
   * comes first, and the policy's `release_not_eligible` never replaces it.
   */
  refuse?(error: PublicOperationError): void;
}
export interface RefusalRelease {
  /** Prepares the refusal outside admission, for example a protocol envelope. Must not write to the caller. */
  stage(error: PublicOperationError): Promise<void>;
  /** Synchronous write of the staged refusal, inside the admitted phase that reproduced it. Never retried. */
  commit(error: PublicOperationError): void;
}
export type ReadReleaseResult =
  | { status: "committed" }
  | { status: "refused"; error: PublicOperationError }
  | { status: "commit_failed"; error: PublicOperationError };

/**
 * A mutation's request-scoped release (`OperationRunner.mutationRelease`).
 * Callbacks are captured once, before the first admission, and called with
 * this options object as receiver.
 */
export interface MutationReleaseOptions<P> extends RunOptions {
  /** As in `ReadReleaseOptions`: only synchronous true allows release. */
  eligible(): boolean;
  /** As in `ReadReleaseOptions`: only synchronous true means the caller can still receive a response. */
  connected(): boolean;
  /** Absolute deadline in the runtime clock's milliseconds; equality is expired. Checked again before every write. */
  deadline: number;
  /** Synchronous write of the released value (a first release or a replay), inside admission. Never retried. */
  commit(value: P): void;
  /** Synchronous write of a refusal, inside the admitted phase that established it. Never retried. */
  refuse(error: PublicOperationError): void;
  /**
   * Buffered success (MCP): prepares bytes from the released value outside
   * admission and must not write to the caller. Called once and awaited until
   * it settles or `signal` aborts (then `request_cancelled`, nothing written);
   * the deadline does not interrupt it, so a transport that stages passes a
   * signal and aborts it at its deadline. The write happens in `commit` inside
   * a final admitted phase that reproduces the value.
   */
  stage?(value: P): Promise<void>;
  /** Refused (`invalid_request`/`invalid_input`): a mutation's release always takes a fresh decision. */
  expectedCanonical?: never;
  /** Refused (`invalid_request`/`invalid_input`): a mutation's refusal is always written directly by `refuse`. */
  refusal?: never;
}
/**
 * `committed`: `commit` or `refuse` returned normally. `refused`: returned
 * without any write (the release policy, a refused admission whose callback
 * never ran, a failed `stage`, an invalid call without usable callbacks); the
 * adapter may write it. `commit_failed`: the one delivery attempt threw or
 * returned a thenable; the adapter ends the response and writes nothing more.
 */
export type MutationReleaseResult = ReadReleaseResult;

export type StreamItem<T> = { event: T } | { error: PublicOperationError };

/**
 * The release of a long-lived stream (`OperationRunner.streamRelease`).
 * Callbacks are captured once, before the first admission, and called with
 * this options object as receiver.
 */
export interface StreamReleaseOptions<P> extends RunOptions {
  /** As in `ReadReleaseOptions`, asked again for every event. */
  eligible(): boolean;
  /** As in `ReadReleaseOptions`, asked again for every event. */
  connected(): boolean;
  /** Absolute deadline of the opening, in the runtime clock's milliseconds: until the first event is released. */
  deadline: number;
  /**
   * Synchronous write of one released event, inside the admitted phase that
   * decided it. Only `true` keeps the stream open: `false` says the event was
   * written but the caller does not keep up. A throw or a thenable is
   * `commit_failed`. Nothing is written after either.
   */
  commit(event: P): boolean;
  /** Direct write of a refusal before the first event, as in `ReadReleaseOptions`. Never called after an event. */
  refuse?(error: PublicOperationError): void;
}
/**
 * `ended`: at least one event was released; `error` is what ended the stream
 * (a denial, the release policy, a refused admission, a source failure), or
 * `null` when the source, the caller or a slow connection did. Every other
 * status is a stream that released no event, except `commit_failed`, which
 * may follow released events.
 */
export type StreamReleaseResult = { status: "ended"; error: PublicOperationError | null } | ReadReleaseResult;

/** Everything a phase reads before it resolves any reference (decision Y). */
interface Prepared {
  authority: CurrentAuthority;
  /** The credential the context was minted from, for `intent_origin`. */
  credential: CredentialRef | null;
  /** Computed before resolution; every later decision of this phase reuses it and reads no adapter. */
  permissions: EffectivePermissions;
  /** The snapshot the permissions came from, for `authorizePrincipal` in the same phase. */
  grants: GrantsSnapshot;
  /** Every current project, read only for a requirement with an `any_project` part. */
  projects: readonly ProjectId[] | undefined;
  now: number;
}

interface Phase extends Prepared {
  resources: ResolvedResources;
  release: ReleaseContext;
}

/** A mutation's work before its first admitted phase (`mutationPlan`). */
interface MutationPlan<I> {
  plan: EffectPlan;
  gate: Gate;
  store: IdempotencyStore | null;
  /** The fingerprint of a keyed request; empty otherwise. */
  print: string;
  secret: SecretHooks | null;
  input: I;
  refs: Readonly<Record<string, ResourceRef>>;
  transitions: readonly string[] | null;
  /** A provider effect's decision seam, captured once before the first admission; `null` for other effects. */
  decision: ProviderDecision | null;
  /** `knowledge.create_attachment` (D3-2c): its declared admitted effect gets `recheckAttachment` and must use it. */
  attachment: boolean;
  /** Recheck the registration, claim or run ownership after synchronous adapter validation. */
  recheckAtCommit: boolean;
  /**
   * D3-3a, `mutationRelease` only: the definition's `acquire`, read once before
   * the first admission and bound to the definition; `null` for every other
   * call. `run()` keeps its own step 2 and never reads this.
   */
  acquire: ((input: I, signal: AbortSignal | undefined) => unknown) | null;
}

/** The captured release of one `mutationRelease` call and its one answer. */
interface MutationDelivery<P> {
  /** The options object, receiver of every callback. */
  receiver: object;
  commit: (value: P) => void;
  refuse: (error: PublicOperationError) => void;
  stage: ((value: P) => Promise<void>) | undefined;
  /** The request's release policy (`releaseCheck`). */
  check: (now: number) => void;
  deadline: number;
  signal: AbortSignal | undefined;
  /** Refusals thrown by the policy, recognized by identity (their origin), never by reason. */
  policy: WeakSet<object>;
  /** Set before the one `commit` or `refuse` call; never cleared. */
  attempted: boolean;
  /** This call's answer once decided; nothing is written after it is set. */
  outcome: ReadReleaseResult | null;
}

/** The captured release of one `readRelease` or `queryRelease` call: its policy and its one write. */
interface ReadDelivery {
  /** The options object, receiver of `refuse`. */
  receiver: object;
  /** The direct refusal write; undefined when refusals are only returned (or staged). */
  refuse: ((error: PublicOperationError) => void) | undefined;
  /** The request's release policy (`releaseCheck`); every refusal it throws is recorded in `policy`. */
  check: (now: number) => void;
  deadline: number;
  signal: AbortSignal | undefined;
  /** Refusals of this call's release policy, recognized by identity (their origin), never by reason. */
  policy: WeakSet<object>;
  /** Set before the one write (`commit`, the staged refusal's `commit` or `refuse`); never cleared. */
  attempted: boolean;
}

/** The release policy of one admitted phase; `passed` once it allowed this phase. */
interface PhaseGuard { passed: boolean; check(now: number): void }

/**
 * What every decision point of one operation checks besides its resources.
 * `accounts`: the operation administers better-auth accounts (OPEN-19).
 * `coordination`: the trust of a genuine coordination definition (D1c-1),
 * looked up by the operation object's identity, never from its ID or a flag;
 * its purpose is the one every revalidation of this operation uses.
 */
interface Gate {
  requirement: OperationRequirement; excluded: readonly ListenerKind[] | undefined; accounts: boolean;
  coordination: CoordinationTrust | undefined;
}

function gateOf(operation: { requirement: OperationRequirement; excludedListeners?: readonly ListenerKind[]; requiresAccounts?: true }): Gate {
  // Anything but the literal `true` (which `sealed` alone lets through) is no account operation.
  return {
    requirement: operation.requirement, excluded: operation.excludedListeners, accounts: operation.requiresAccounts === true,
    coordination: coordinationTrustOf(operation),
  };
}

/** The trusted coordination purpose of an operation; `undefined` for every ordinary one. Never throws. */
function purposeOf(operation: unknown): CoordinationPurpose | undefined {
  return coordinationTrustOf(operation)?.purpose;
}

/** OPEN-19: an account operation outside better-auth mode. */
const accountsNotEnabled = () => new OperationError("unavailable", "accounts_not_enabled");

/** A read's or query's parsed input and references: everything before its first admitted phase. */
interface Planned<I> { input: I; refs: Readonly<Record<string, ResourceRef>>; gate: Gate }

/** How far a query got, so a staged refusal can be reproduced by the same step. */
interface QueryProgress<I> {
  step: "input" | "plan" | "work" | "release" | "staged";
  planned?: Planned<I>;
  resources?: ResolvedResources;
}

/** A query's checked definition, read once, and its parsed input: everything before step 1. */
interface QueryDefinition<I> {
  work: (plan: unknown, signal: AbortSignal) => Promise<unknown>;
  timeout: number | undefined;
  planned: Planned<I>;
}

/** What steps 1 and 2 of a query leave for its release. The work result never leaves the runner unprojected. */
interface QueryWorked<R> {
  gate: Gate;
  refs: Readonly<Record<string, ResourceRef>>;
  resources: ResolvedResources;
  outcome: { ok: true; value: R } | { ok: false; error: unknown };
}

/**
 * Why a stream of the shared core ended; the first cause is kept. `ended`: the
 * consumer's `return()` or abort of the request. `failed`: a denial or a
 * source failure, as thrown (its error item carries the sanitized copy).
 */
type StreamEnd =
  | { kind: "open" } | { kind: "event" } | { kind: "timeout" } | { kind: "finished" } | { kind: "ended" }
  | { kind: "failed"; error: unknown };

/** A stream the shared core opened: its parsed input, the opening's references and resolution, its events and how they ended. */
interface OpenedStream<I, P> {
  input: I;
  gate: Gate;
  refs: Readonly<Record<string, ResourceRef>>;
  resources: ResolvedResources;
  events: AsyncIterableIterator<StreamItem<P>>;
  state: { readonly end: StreamEnd };
  /** The events' `return()`: ends the stream as its consumer would and awaits the one disposal. Never rejects. */
  finish(): Promise<unknown>;
  /** Frees a held waiter slot; the second and later calls do nothing. */
  releaseSlot(): void;
}

/** The shared core's answer. A refusal as thrown, with the references when the input parsed (`null` before). */
type StreamOpening<I, P> =
  | { ok: true; opened: OpenedStream<I, P> }
  | { ok: false; error: unknown; gate: Gate; refs: Readonly<Record<string, ResourceRef>> | null };

/** A validated copy of a refusal delivery, or undefined. Invalid or combined with `expectedCanonical`: `invalid_input`. */
function refusalOf(value: unknown, expectedCanonical: string | undefined): RefusalRelease | undefined {
  if (value === undefined) return undefined;
  const { stage, commit } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (expectedCanonical !== undefined || typeof stage !== "function" || typeof commit !== "function") throw new OperationError("invalid_request", "invalid_input");
  return Object.freeze({
    stage: (error: PublicOperationError) => Reflect.apply(stage, value, [error]) as Promise<void>,
    commit: (error: PublicOperationError) => Reflect.apply(commit, value, [error]),
  });
}

/** Every `release_not_eligible` a release policy threw, by identity: an operation's equal error is never in it. */
const eligibilityLost = new WeakSet<object>();

/**
 * The answer when a release policy, checked again before a refusal is written
 * or committed, threw `lost`. Authority first: when `error` is the closed
 * listener that the phase's own revalidation found (the boundary's refusal,
 * by identity) and the policy lost eligibility with it (maintenance and
 * shutdown close both), that `listener_closed` stays the answer, returned for
 * the transport. Otherwise the policy's refusal. Never throws.
 */
function afterPolicy(error: unknown, lost: unknown): unknown {
  return isListenerClosure(error) && typeof lost === "object" && lost !== null && eligibilityLost.has(lost) ? error : lost;
}

/** The release policy of a request, checked at the start of an admitted phase (decision Y). */
function releaseCheck(options: object, eligible: () => boolean, connected: () => boolean, deadline: number, signal: AbortSignal | undefined) {
  return (now: number) => {
    // Throwing predicates, like thenables and non-booleans, give no answer (decision W).
    let allowed = false;
    try { allowed = holds(Reflect.apply(eligible, options, [])); } catch { /* no answer */ }
    if (!allowed) {
      const lost = new OperationError("unavailable", "release_not_eligible");
      eligibilityLost.add(lost);
      throw lost;
    }
    if (!Number.isFinite(now)) throw new OperationError("internal", "invalid_input");
    if (now >= deadline) throw new OperationError("unavailable", "release_timed_out", { retry: "retry" });
    let open = false;
    try { open = holds(Reflect.apply(connected, options, [])); } catch { /* no answer */ }
    if (!open || signal?.aborted) throw cancelled();
  };
}

/**
 * The delivery of one read or query release. Its `check` is the request's
 * release policy, and each refusal that policy throws is remembered by
 * identity, so an operation's own error with the same public fields is still
 * the operation's.
 */
function readDelivery(options: object, eligible: () => boolean, connected: () => boolean, deadline: number,
  signal: AbortSignal | undefined, refuse: ((error: PublicOperationError) => void) | undefined): ReadDelivery {
  const policy = new WeakSet<object>();
  const check = releaseCheck(options, eligible, connected, deadline, signal);
  return {
    receiver: options, refuse, deadline, signal, policy, attempted: false,
    check: (now: number) => {
      try { check(now); } catch (error) {
        if (typeof error === "object" && error !== null) policy.add(error);
        throw error;
      }
    },
  };
}

/**
 * Whether a refusal is the operation's own, so it may be staged or written:
 * neither a refusal of this call's release policy (by identity) nor a refused
 * database admission or an unavailable database. Never throws.
 */
function operationRefusal(delivery: ReadDelivery, error: unknown): boolean {
  if (typeof error === "object" && error !== null && delivery.policy.has(error)) return false;
  return !admissionFailureOf(error) && !databaseUnavailable(error);
}

/** Whether an admitted phase is still running synchronously; `authorizePrincipal` works only then. */
interface Liveness { open: boolean }

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const RECORD_STATES: readonly string[] = Object.freeze(["reserved", "started", "completed", "unknown"]);

function cancelled(): OperationError { return new OperationError("unavailable", "request_cancelled", { retry: "retry" }); }
const notRegistered = () => new OperationError("not_found", "operation_not_registered");
/** The context's coordination presentation does not fit the operation (the same reason a revalidation gives). */
const purposeMismatch = () => new OperationError("unauthenticated", "coordination_purpose_mismatch");
/** D3-4 decision L5: an operation that needs a live coordination session, called without one. */
const sessionRequired = () => new OperationError("unauthenticated", "coordination_session_required");
/**
 * Whether an operation's requirement needs a live coordination session
 * (`OperationRequirement.liveSession`). Fails closed: anything but an absent
 * flag (only `true` registers) needs one.
 */
const needsSession = (requirement: OperationRequirement): boolean => requirement.liveSession !== undefined;
const phaseClosed = () => new OperationError("internal", "phase_closed");
const RECEIPT_TEXT = /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,199}$/;
const RECEIPT_KEY = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const FINGERPRINT_VERSION = "hmac-sha256:v1:";

/**
 * D3-2c: the upload whose admitted effect checks its authority again around
 * its commit point (`AdmittedCommitScope.recheckAttachment`), and the
 * preflight read that may look up that upload's retained results for its own
 * principal (`PhaseScope.attachmentRetry`). No other operation gets either.
 */
const ATTACHMENT_UPLOAD = "knowledge.create_attachment";
const ATTACHMENT_BATCH = "knowledge.check_attachment_batch";
/** The acquiring mutations (below) that decide once more inside `commit()`, on the live claim, grants and mapping. */
const RECHECKED_ACQUIRING_MUTATIONS: ReadonlySet<string> = new Set([
  ...configurationMutationIds, "test_run.enqueue", "storage.refresh", "godot_web.configure", ...projectTransferIds,
]);
/**
 * The mutations whose admitted effect with a declared commit point needs
 * SQL-free preparation first, held as the lease of `acquire`: the project
 * mutations (D3-3a: Git discovery, port selection) and `claim.acquire`
 * (D3-4 decision L4: the requested worktree checked against the
 * registration's discovered worktrees), and the configuration mutations
 * (D3-6: the same hold, discovery and TLS validation), test enqueue (D3-7), the storage scan request and the Godot Web
 * configuration (D3-8a), and the project transfers (D3-10b: the bundle's files). Only these may bring `acquire` to
 * `mutationRelease`; any other `acquire` there, and `acquire` with any other
 * effect shape, stays `internal`/`invalid_operation` before any reservation.
 */
const ACQUIRING_MUTATIONS: ReadonlySet<string> = new Set([
  "project.create", "registration.attach", "registration.move", "registration.detach", "claim.acquire", "claim.renew", ...RECHECKED_ACQUIRING_MUTATIONS,
]);
/** Admitted mutations without a wait that decide once more inside `commit()` as well. */
const RECHECKED_MUTATIONS: ReadonlySet<string> = new Set(["test_run.cancel", "godot_web.rebuild", "worker.recovery_reconcile"]);
/**
 * D3-7, D3-8a: the mutations whose accepted work starts later, in its owner's
 * own admission. Only these receive `AdmittedCommitScope.workDispatch`.
 */
const DEFERRED_WORK_MUTATIONS: ReadonlySet<string> = new Set(["test_run.enqueue", "storage.refresh", "godot_web.rebuild"]);
/** D3-11: an accepted copy or restore is found again by the key of its request, so its handler gets the runner's key or a fresh one. */
const REQUEST_KEY_MUTATIONS: ReadonlySet<string> = new Set(["backup.create", "backup.restore"]);
/** Idle effects with a declared commit point and no lease, besides the administrative stop: each owns its exclusion itself. */
const UNLEASED_IDLE_MUTATIONS: ReadonlySet<string> = new Set(["test_run.admin_stop", "backup.restore", "backup.remote_rebind"]);
/** Queries bounded by their own `timeoutMs` alone: checking a whole copy takes longer than the runtime's query deadline. */
const LONG_QUERIES: ReadonlySet<string> = new Set(["backup.preview"]);
/**
 * D3-5: the claim releases, whose admitted effect commits at entry and which
 * hold the registration's lifecycle coordination (the lease of `acquire`)
 * through their store write and the confirmation of their transitions, so
 * every change of a claim slot is serialized with runtime effects. Only these
 * bring `acquire` to `mutationRelease` with an entry commit point.
 */
const ENTRY_ACQUIRING_MUTATIONS: ReadonlySet<string> = new Set(["claim.release", "claim.force_release"]);
/**
 * D3-5: the runtime lifecycle mutations, and the cache deletion (D3-8a).
 * Their effect is idle (process stops, spawns and readiness waits, or the
 * directory removal, outside admission) under the registration's lifecycle
 * coordination, held as the lease of `acquire`.
 * Only these bring an idle effect together with `acquire` to
 * `mutationRelease`, and every one declares its commit point (the stops too,
 * so that their refusals before the signal are `not_started`).
 */
const LIFECYCLE_MUTATIONS: Readonly<Record<string, "declared">> = Object.freeze({
  "runtime.start": "declared", "runtime.restart": "declared", "runtime.switch": "declared", "runtime.stop": "declared", "runtime.force_stop": "declared",
  "storage.cache_delete": "declared",
});
/** Whether `id` is a lifecycle mutation whose effect has the shape that mutation is admitted with. */
function lifecycleShape(id: unknown, plan: EffectPlan): boolean {
  if (typeof id !== "string" || !Object.prototype.hasOwnProperty.call(LIFECYCLE_MUTATIONS, id)) return false;
  return plan.mode === "idle" && plan.commitPoint === LIFECYCLE_MUTATIONS[id];
}
/**
 * What every retry lookup decides on the current and on the record's
 * resolution, whatever the batch definition declares: the batch's own
 * requirement in the dispositions (row 7.35) over the slots both operations
 * share. It covers the upload's `attachments:write`.
 */
const ATTACHMENT_RETRY_GATE: OperationRequirement = frozenOperationRequirement({
  require: allOf(onProject("attachments:read", "project"), onProject("attachments:write", "project"), sameProject("project", "record")),
});

/** Whether two resolutions name the same references in the same slots, whatever their projects and versions. Never throws. */
function sameTarget(before: ResolvedResources, after: ResolvedResources): boolean {
  try {
    const left = Object.keys(before), right = Object.keys(after);
    if (left.length !== right.length) return false;
    return left.every(name => {
      const a = slotOf(before, name), b = slotOf(after, name);
      return !!a && !!b && a.ref.kind === b.ref.kind && a.ref.id === b.ref.id;
    });
  } catch {
    return false;
  }
}

/**
 * Validated fresh copy of a completed upload's retained result: a plain
 * JSON-domain object whose only key is `value`. Throws
 * `internal`/`invalid_idempotency_record`.
 */
function retainedUpload(result: unknown): AttachmentRetry {
  const malformed = () => new OperationError("internal", "invalid_idempotency_record");
  let copy: unknown;
  try { copy = serializeRelease(result); } catch { throw malformed(); }
  if (typeof copy !== "object" || copy === null || Array.isArray(copy)) throw malformed();
  const keys = Object.keys(copy);
  if (keys.length !== 1 || keys[0] !== "value") throw malformed();
  return Object.freeze(copy as { value: unknown });
}

/**
 * Validated copy of a secret-bearing operation's receipt (`29cf8fa5` delta 7):
 * a flat plain record of at most 32 keys whose values are `null`, booleans,
 * safe integers, identifier-like strings (IDs, names, revisions, ISO
 * timestamps; at most 200 characters, no spaces, quotes, slashes or `=`) or
 * arrays of at most 256 such strings or integers. A receipt cannot hold a
 * nested object, so an internal result cannot be retained by accident.
 * Throws `internal`/`invalid_receipt`.
 */
export function receiptValue(value: unknown): Receipt {
  const invalid = () => new OperationError("internal", "invalid_receipt");
  let plain: unknown;
  try { plain = serializeRelease(value); } catch { throw invalid(); }
  if (typeof plain !== "object" || plain === null || Array.isArray(plain)) throw invalid();
  const entries = Object.entries(plain as Record<string, unknown>);
  if (entries.length > 32) throw invalid();
  const scalar = (item: unknown) => (typeof item === "string" && RECEIPT_TEXT.test(item)) || Number.isSafeInteger(item);
  for (const [key, item] of entries) {
    if (!RECEIPT_KEY.test(key)) throw invalid();
    if (item === null || typeof item === "boolean" || scalar(item)) continue;
    if (Array.isArray(item) && item.length <= 256 && item.every(scalar)) continue;
    throw invalid();
  }
  return Object.freeze(plain as Receipt);
}

/** Validated copy of a reported transition result; `null` when malformed. */
function copyTransitionResult(value: unknown): TransitionResult | null {
  if (typeof value !== "object" || value === null) return null;
  const { kind, projectId, relation, version } = value as Record<string, unknown>;
  if (kind === "unchanged" || kind === "removed") return Object.freeze({ kind });
  // `null` is the explicit parentless state; an absent, empty or non-string project is malformed.
  if (kind !== "changed" || (projectId !== null && (typeof projectId !== "string" || projectId.length === 0))) return null;
  // Exact confirmation (D3-5): a version, when reported, is the resolver version the store returned.
  if (version !== undefined && (!Number.isSafeInteger(version) || (version as number) < 0)) return null;
  const copied = copyRelation(relation);
  if (copied === undefined) return null;
  return Object.freeze({ kind, projectId: projectId as ProjectId | null, relation: copied, ...(version !== undefined ? { version: version as number } : {}) });
}

/** Validated copy of a record's confirmed transitions; throws when malformed. */
function copyTransitions(value: unknown): Readonly<Record<string, ResolvedResource | null>> {
  const malformed = () => new OperationError("internal", "invalid_idempotency_record");
  if (typeof value !== "object" || value === null) throw malformed();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) throw malformed();
  const copy = Object.create(null) as Record<string, ResolvedResource | null>;
  for (const key of Reflect.ownKeys(value)) {
    if (!isSlotName(key)) throw malformed();
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const item: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
    const resource = item === null ? null : copyResolvedResource(item);
    if (item !== null && !resource) throw malformed();
    Object.defineProperty(copy, key, { value: resource, enumerable: true });
  }
  return Object.freeze(copy);
}

/** Own data value of a resources record. */
function slotOf(resources: ResolvedResources, name: string): ResolvedResource | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(resources, name);
  return descriptor && "value" in descriptor ? descriptor.value as ResolvedResource : undefined;
}

/** The commit-point resolution with each declared slot replaced by its confirmed result (a removed slot left out). */
function resultingResolution(commit: ResolvedResources, confirmed: Readonly<Record<string, ResolvedResource | null>>): ResolvedResources {
  const result = Object.create(null) as Record<string, ResolvedResource>;
  for (const name of Object.keys(commit)) {
    const replaced = Object.prototype.hasOwnProperty.call(confirmed, name);
    const resource = replaced ? confirmed[name] : slotOf(commit, name);
    if (resource) Object.defineProperty(result, name, { value: resource, enumerable: true });
  }
  return Object.freeze(result);
}

/**
 * The requirement decided on a resulting resolution: a predicate on a declared
 * slot (it is about the relation the effect changed) and a requirement on a
 * removed slot are left out; a `same_project` keeps its remaining slots.
 */
function withoutTransitions(requirement: Requirement, declared: ReadonlySet<string>, removed: ReadonlySet<string>): Requirement {
  switch (requirement.kind) {
    case "predicate": return declared.has(requirement.resource) ? authenticated() : requirement;
    case "project": return removed.has(requirement.resource) ? authenticated() : requirement;
    case "same_project": {
      const kept = requirement.resources.filter(name => !removed.has(name));
      return kept.length >= 2 ? sameProject(...kept) : authenticated();
    }
    case "all": return allOf(...requirement.of.map(part => withoutTransitions(part, declared, removed)));
    default: return requirement;
  }
}
/**
 * Whether the current resolution of a declared slot (`null`: missing) matches
 * a reported result, against its commit-point resolution: `removed` needs it
 * missing, `unchanged` the same version and project, `changed` a new version
 * with the reported project and relation.
 */
function matchesReport(result: TransitionResult, now: ResolvedResource | null, before: ResolvedResource): boolean {
  if (result.kind === "removed") return now === null;
  if (!now) return false;
  if (result.kind === "unchanged") return now.version === before.version && now.projectId === before.projectId;
  // A reported version is exact: only the store's own write is confirmed, never a later one in its place.
  if (result.version !== undefined && now.version !== result.version) return false;
  return now.version !== before.version && now.projectId === result.projectId && sameRelation(now.relation, result.relation);
}

const began = (effect: EffectState | null) => effect !== null && effect !== "not_started";

/** An admission refused because the caller aborted is a cancellation, not contention. Never throws. */
function cancellationOr(error: unknown, effect: EffectState | null, signal: AbortSignal | undefined): unknown {
  try { return signal?.aborted && !began(effect) && admissionFailureOf(error) ? cancelled() : error; } catch { return error; }
}

/**
 * The released form of anything thrown. Total (decision S): no method of the
 * thrown value is called and no accessor is read outside a guard, and the
 * result is always a well-formed public error.
 */
function failure(error: unknown, effect: EffectState | null, signal: AbortSignal | undefined): PublicOperationError {
  try { return releaseError(publicError(cancellationOr(error, effect, signal), effect)); } catch {
    return releaseError({ effect });
  }
}

function principalKey(authority: CurrentAuthority): string {
  const actor = authority.actor;
  if (actor.kind === "human" || actor.kind === "agent") return `account:${actor.accountId}`;
  return actor.kind;
}

function isLease(value: unknown): value is Lease {
  return typeof value === "object" && value !== null && typeof (value as { release?: unknown }).release === "function";
}

/**
 * The validated lease of a delivery's `acquire` (D3-3a): its `release` is read
 * once, here, and later called with the lease as receiver, so a lease cannot
 * swap the method it was validated with. `null` for anything else, including
 * a lease whose `release` cannot be read. Never throws.
 */
function heldLease(value: unknown): Lease | null {
  let release: unknown;
  try {
    if (typeof value !== "object" || value === null) return null;
    release = (value as { release?: unknown }).release;
  } catch { return null; }
  if (typeof release !== "function") return null;
  return { release: () => Reflect.apply(release as () => unknown, value, []) as void };
}

/**
 * A lease that resolved after its delivery stopped waiting for it (the
 * request's signal aborted first). The runner owns it from that moment and
 * releases it at once, exactly once; nobody waits for the answer. Never throws.
 */
function releaseLate(value: unknown): void {
  const lease = heldLease(value);
  if (!lease) return;
  try {
    const returned: unknown = lease.release();
    if (isThenable(returned)) absorb(returned);
  } catch { /* unconfirmed, as decision W: a release that throws counts as done by nobody */ }
}

/** Settles with the promise, or with `null` once the signal aborts. A late rejection is always handled. */
function untilAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<{ value: T } | null> {
  if (signal.aborted) { promise.catch(() => undefined); return Promise.resolve(null); }
  return new Promise((resolve, reject) => {
    const onAbort = () => { promise.catch(() => undefined); resolve(null); };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", onAbort); resolve({ value }); },
      error => { signal.removeEventListener("abort", onAbort); reject(error); });
  });
}

/** Lets one caller at a time in, in the order they came. */
class Turnstile {
  #busy = false;
  readonly #waiting = new Set<() => void>();

  /** Runs `work` in this caller's turn. A caller whose `signal` aborts first leaves at once and `work` never runs. */
  async run<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) throw cancelled();
    if (this.#busy) {
      await new Promise<void>((resolve, reject) => {
        const enter = () => { signal.removeEventListener("abort", leave); resolve(); };
        const leave = () => { this.#waiting.delete(enter); reject(cancelled()); };
        this.#waiting.add(enter);
        signal.addEventListener("abort", leave, { once: true });
      });
    }
    this.#busy = true;
    try { return await work(); } finally {
      // The next caller takes over without a moment in which a newcomer could pass it.
      const [next] = this.#waiting;
      if (next) { this.#waiting.delete(next); next(); } else this.#busy = false;
    }
  }
}

type CommitPoint = "entry" | "declared";
interface EffectPlan { mode: "admitted" | "idle" | "provider"; commitPoint: CommitPoint; run: (input: unknown, scope: PhaseScope) => unknown }

/** Reads an operation's effect once and validates it. Fixed by the definition, never by the handler's behaviour. */
function effectPlan(effect: unknown): EffectPlan {
  if (typeof effect !== "object" || effect === null) throw new OperationError("internal", "invalid_operation");
  const { mode, commitPoint, run } = effect as Record<string, unknown>;
  if ((mode !== "admitted" && mode !== "idle" && mode !== "provider") || (commitPoint !== undefined && commitPoint !== "entry" && commitPoint !== "declared")
    || (mode === "provider" && commitPoint !== "declared") || typeof run !== "function") throw new OperationError("internal", "invalid_operation");
  return { mode, commitPoint: commitPoint ?? "entry", run: (input, scope) => (run as (i: unknown, s: PhaseScope) => unknown).call(effect, input, scope) };
}

/** The last write of an attempt's record: its reservation removed, or its outcome recorded as `unknown`. */
type OwedWrite = "release" | "unknown";
const MAX_OWED_WRITES = 1_024;

/** Validated copy of a record read back from the store; `null` for none. Throws `internal` when malformed. */
function readRecord(value: unknown): IdempotencyRecord | null {
  if (value === null || value === undefined) return null;
  const malformed = () => new OperationError("internal", "invalid_idempotency_record");
  if (typeof value !== "object") throw malformed();
  const source = value as Record<string, unknown>;
  const { attempt, fingerprint, state } = source;
  const resources = copyResolution(source.resources);
  if (typeof attempt !== "string" || typeof fingerprint !== "string" || typeof state !== "string" || !RECORD_STATES.includes(state) || !resources) {
    throw malformed();
  }
  const transitions = state === "completed" && source.transitions !== undefined ? copyTransitions(source.transitions) : undefined;
  return {
    attempt, fingerprint, state: state as IdempotencyState, resources,
    ...(state === "completed" ? { result: source.result } : {}), ...(transitions ? { transitions } : {}),
  };
}

/** The declared transition slots of an operation, each one a slot of `refs`; `null` when none. */
function transitionSlots(value: unknown, refs: Readonly<Record<string, ResourceRef>>): readonly string[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length === 0 || !value.every(name => isSlotName(name) && Object.prototype.hasOwnProperty.call(refs, name))
    || new Set(value).size !== value.length) throw new OperationError("internal", "invalid_operation");
  return Object.freeze([...value] as string[]);
}

/** The secret-bearing hooks of an operation, read once; `null` when it is not secret-bearing. */
interface SecretHooks { receipt(result: unknown): unknown; project(receipt: Receipt, release: ReleaseContext): unknown }

function secretOf(operation: { secret?: unknown; retain?: unknown }): SecretHooks | null {
  const secret: unknown = operation.secret;
  if (secret === undefined) return null;
  const { receipt, projectReceipt } = (typeof secret === "object" && secret !== null ? secret : {}) as Record<string, unknown>;
  if (typeof receipt !== "function" || typeof projectReceipt !== "function" || operation.retain !== true) throw new OperationError("internal", "invalid_operation");
  return {
    receipt: result => (receipt as (r: unknown) => unknown).call(secret, result),
    project: (value, release) => (projectReceipt as (r: Receipt, c: ReleaseContext) => unknown).call(secret, value, release),
  };
}

/**
 * Executes operations as admitted phases. Each phase revalidates the
 * authentication context, re-resolves every resource and re-runs the full
 * decision; nothing from an earlier phase authorizes a later one. Only
 * contexts minted by this module are accepted.
 */
export class OperationRunner {
  readonly #fingerprintKey: Buffer | null;
  /** Open bounded one-event streams per operation ID (`StreamOperation.wait`). */
  readonly #waiters = new Map<string, number>();
  /** Shared by every `streamRelease`: one of them at a time asks for an event's admission. */
  readonly #eventTurns = new Turnstile();
  /**
   * Attempts of this runner that have ended while the storage could not take the last write of their record, and which
   * write that was. Only the attempt itself adds one, after everything it does is over, so its live record belongs to
   * no running work. `lookup` makes the write up at the next use of the key; a restart's repair does the same for the rest.
   */
  readonly #owed = new Map<string, OwedWrite>();

  constructor(private readonly runtime: OperationRuntime) {
    const key: unknown = runtime.fingerprintKey;
    if (key !== undefined && (!(key instanceof Uint8Array) || key.byteLength < 32)) throw new TypeError("The fingerprint key needs at least 32 bytes.");
    this.#fingerprintKey = key ? Buffer.from(key as Uint8Array) : null;
  }

  private get deadline(): number { return this.runtime.completionDeadlineMs ?? 60_000; }

  /** Remembers the write an ended attempt owes. Past the bound the oldest is left to the next start's repair. */
  private owe(attempt: string, write: OwedWrite): void {
    if (this.#owed.size >= MAX_OWED_WRITES) this.#owed.delete(this.#owed.keys().next().value!);
    this.#owed.set(attempt, write);
  }

  /**
   * The record of a key as its ended attempt would have left it. A live record (`reserved` or `started`) whose own
   * attempt owes a write counts as what a restart would make of it: a `reserved` one as removed (`null`), a `started`
   * one as `unknown` on the resources it holds. A `reserved` one whose effect may have begun after all (a handler that
   * went on past its refused commit point) is `unknown` as well. With `settle` that write is made first, in this same admitted phase; if it fails, the
   * request fails with it and nothing is reserved. Any other record is returned as it is stored.
   */
  private lookup(store: IdempotencyStore, key: IdempotencyKey, settle: boolean): IdempotencyRecord | null {
    const record = readRecord(synchronous(store.get({ ...key }), "idempotency_store_not_synchronous"));
    const owed = record && (record.state === "reserved" || record.state === "started") ? this.#owed.get(record.attempt) : undefined;
    if (!record || !owed) return record;
    const left: IdempotencyRecord | null = owed === "release" && record.state === "reserved" ? null : { ...record, state: "unknown" };
    if (settle) {
      synchronous(left ? store.put({ ...key }, left) : store.release({ ...key }, record.attempt), "idempotency_store_not_synchronous");
      this.#owed.delete(record.attempt);
    }
    return left;
  }

  /**
   * Keyed digest of an operation's canonical input. The canonical text itself
   * never leaves this call. `unavailable` when the runtime has no key.
   */
  private fingerprint(operationId: string, canonical: string): string {
    const key = this.#fingerprintKey;
    if (!key) throw new OperationError("unavailable", "idempotency_unavailable");
    return FINGERPRINT_VERSION + createHmac("sha256", key).update(operationId, "utf8").update("\u0000", "utf8").update(canonical, "utf8").digest("hex");
  }

  /**
   * The fingerprint a keyed request is reserved and compared under. Unchanged
   * for every operation without a trusted admission binding or a live-session
   * requirement. For `coordination.open`, the keyed digest of the input's
   * fingerprint and the canonical admission facts of this phase's verified
   * authority (D1c-1); a throw, a thenable or anything but non-empty text
   * refuses the admission. For an operation whose requirement carries
   * `liveSession` (D3-4 decision L6), the keyed digest of the input's
   * fingerprint and the complete coordination session reference of this
   * phase's revalidated authority (ID, session generation and binding, the
   * facts `sameSession` compares), never anything the client sent, so another
   * session of the same principal under the same key never receives this
   * session's result. The key namespace is unchanged. The comparison comes
   * after the requirement is decided (`admitFirst`): with declared
   * transitions, on the record's own commit-point resolution before the
   * fingerprint; without them, on the current resolution first and then on
   * the record's. So the second session's answer depends on the operation:
   * `conflict`/`idempotency_conflict` only once those decisions pass (a
   * completed `claim.acquire`, whose commit-point slot was empty); for
   * `claim.renew` the current holder check refuses first (`claim_held`, or
   * `not_found` once the instance no longer resolves); for `claim.release`
   * the historical ownership check refuses with `claim_held`. Must run inside
   * an admitted phase, after `prepare`.
   */
  private boundPrint(operationId: string, print: string, gate: Gate, authority: CurrentAuthority): string {
    const trust = gate.coordination;
    const admission = trust?.admission;
    if (admission) {
      const facts: unknown = synchronous(Reflect.apply(admission, trust, [authority]), "admission_not_synchronous");
      if (typeof facts !== "string" || facts.length === 0) throw new OperationError("internal", "invalid_admission_facts");
      return this.fingerprint(operationId, `${print}\u0000${facts}`);
    }
    if (!needsSession(gate.requirement)) return print;
    // `prepare` refused a request without a session already; a malformed reference fails closed the same way.
    const session = copySession(authority.coordinationSession);
    if (!session) throw sessionRequired();
    const facts = canonicalJson(["live-session-v1", session.id, session.generation, { ...session.binding }]);
    return this.fingerprint(operationId, `${print}\u0000${facts}`);
  }

  /** Every current project, validated and frozen. Must run inside an admitted phase. */
  private projects(): readonly ProjectId[] {
    const list: unknown = synchronous(this.runtime.resolver.listProjects(), "resolver_not_synchronous");
    if (!Array.isArray(list) || !list.every(item => typeof item === "string" && item.length > 0)) throw new OperationError("internal", "invalid_project_list");
    return Object.freeze([...list] as ProjectId[]);
  }

  /**
   * The live part of every admitted phase, in this order: authority
   * revalidation (a forged, revoked or disabled credential is
   * `unauthenticated`), the listener exclusion, the clock and the release
   * policy. A request no longer eligible, connected or in time gets the
   * policy's refusal here, which is never staged or written, before anything
   * the operation decides on. Must run inside an admitted phase.
   */
  private live(context: AuthenticationContext, gate: Gate, check?: (now: number) => void) {
    // A coordination operation's trusted purpose, in every phase: its presentation must fit, and the
    // fresh authority carries that phase's coordination facts. An ordinary operation passes none.
    const { authority, credential } = currentAuthorityWithCredential(context, gate.coordination?.purpose);
    if (!listenerAllowed({ excludedListeners: gate.excluded }, authority.listener)) throw notRegistered();
    const now = synchronous(this.runtime.now(), "runtime_not_synchronous");
    check?.(now);
    return { authority, credential, now };
  }

  /**
   * Must run inside an admitted phase. Decision Y: everything that can fail
   * independently of the referenced resources runs first: the live checks
   * (`live`), the account-mode gate, the grants snapshot, the effective
   * permissions (every `GrantsSnapshot` call) and, for an `any_project`
   * requirement, the current project list.
   */
  private prepare(context: AuthenticationContext, gate: Gate, check?: (now: number) => void): Prepared {
    const { authority, credential, now } = this.live(context, gate, check);
    // OPEN-19 on the live, revalidated authority of this phase, after its release policy and before
    // the grants, any resolution, decision, record lookup, reservation or replay. Every actor, the
    // operator and the installation included, gets the same answer outside better-auth mode.
    if (gate.accounts && authority.mode !== "better-auth") throw accountsNotEnabled();
    // D3-4 decision L5, at every decision point that prepares (admission, recheck, release, replay): an operation that
    // needs a live coordination session refuses a request without one before the grants, any resolution or record lookup.
    // A presented session that is no longer valid was already refused by the revalidation above, with its own reason.
    if (needsSession(gate.requirement) && !authority.coordinationSession) throw sessionRequired();
    const grants: GrantsSnapshot = synchronous(this.runtime.grants(), "runtime_not_synchronous");
    const permissions = effectivePermissions(authority.actor, grants);
    const projects = usesAnyProject(gate.requirement.require) ? this.projects() : undefined;
    return { authority, credential, permissions, grants, projects, now };
  }

  /**
   * The fresh phase that reproduces a refusal found before any admitted phase
   * (input, key, registration), as `mutationRelease` revalidates its early
   * refusals: only the live checks, then the caller throws the same refusal.
   * Neither the account-mode gate (input and key validation precede it,
   * OPEN-19) nor the grants, a resolution or a record: a request refused for
   * its input gets that refusal on every transport, buffered or not, in every
   * mode. Must run inside an admitted phase.
   */
  private revalidate(context: AuthenticationContext, gate: Gate, check: (now: number) => void): void {
    this.live(context, gate, check);
  }

  /** The pure decision on resources already resolved. Throws a typed denial. */
  private decided(prepared: Prepared, requirement: OperationRequirement, resources: ResolvedResources): Phase {
    const { authority, permissions, now, projects, credential } = prepared;
    const decision = decideWith({ authority, requirement, resources, permissions, now, projects, credential });
    if (!decision.allowed) throw new OperationError(decision.category, decision.reason);
    const release = createReleaseContext(authority, decision.permissions, resources, collectionPermissions(requirement.require), now);
    return { ...prepared, resources, permissions: decision.permissions, release };
  }

  /** Resolution after everything resource-independent, then only `decideWith` (decision Y). */
  private decideOn(prepared: Prepared, gate: Gate, refs: Readonly<Record<string, ResourceRef>>): Phase {
    // D3-5: resolved at this phase's own time, the sample its decision, handler and store share.
    const { now, authority, credential } = prepared;
    const intentCaller = credential ? Object.freeze({ principal: durablePrincipal(authority), credential }) : undefined;
    const resources = resolveAll(this.runtime.resolver, refs, { now, intentCaller });
    return this.decided(prepared, gate.requirement, resources);
  }

  /** Must run inside an admitted phase. Throws a typed denial. `check` is a release policy, applied as in `prepare`. */
  private admit(context: AuthenticationContext, gate: Gate, refs: Readonly<Record<string, ResourceRef>>, check?: (now: number) => void): Phase {
    return this.decideOn(this.prepare(context, gate, check), gate, refs);
  }

  /** A fresh decision that also requires an unchanged resolution and no abort. Must run inside an admitted phase. */
  private recheck(context: AuthenticationContext, gate: Gate, refs: Readonly<Record<string, ResourceRef>>,
    expected: ResolvedResources, signal: AbortSignal | undefined, check?: (now: number) => void): Phase {
    const phase = this.admit(context, gate, refs, check);
    if (!sameResolution(expected, phase.resources)) throw new OperationError("conflict", "resource_changed");
    if (signal?.aborted) throw cancelled();
    return phase;
  }

  /**
   * Capture only immutable server facts. No request, signal, delivery policy,
   * admission lease or effect scope survives in the work's callback. Every
   * call revalidates the original context, the exact registration and, for an
   * operation that resolves one, its claim slot inside the work owner's
   * admission.
   */
  private workDispatch(context: AuthenticationContext, gate: Gate, resources: ResolvedResources, idempotencyKey: string | undefined) {
    const { registration, slot } = resources;
    const refs: Record<string, ResourceRef> = { registration: registration.ref };
    if (slot) refs.slot = slot.ref;
    const claim = slot?.relation;
    if (slot && claim?.kind !== "claim") throw new OperationError("internal", "invalid_claim_slot");
    const claimed = claim?.kind === "claim" && claim.holder !== null;
    const requirement = frozenOperationRequirement(gate.requirement);
    const recheck = () => {
      if (claimed) {
        const { now } = this.recheck(context, gate, refs, resources, undefined);
        return Object.freeze({ now });
      }
      // Session closure alone cannot cancel accepted unclaimed work. This
      // authority carries no session, so any live claim blocks dispatch, the
      // requester's own later claim included. The slot must be empty now; a
      // claim that came and went while the work was queued does not matter, so
      // only the registration's mapping is compared, never the slot version.
      // Work without a slot (a storage scan) does not depend on claims.
      const authority = unclaimedRequester(context);
      const now = synchronous(this.runtime.now(), "runtime_not_synchronous");
      const grants = synchronous(this.runtime.grants(), "runtime_not_synchronous");
      const permissions = effectivePermissions(authority.actor, grants);
      const current = resolveAll(this.runtime.resolver, refs, { now });
      this.decided({ authority, now, grants, permissions, credential: null, projects: undefined }, requirement, current);
      if (!sameResolution({ registration }, { registration: current.registration })) {
        throw new OperationError("conflict", "resource_changed");
      }
      return Object.freeze({ now });
    };
    return Object.freeze({ idempotencyKey, recheck });
  }

  private scope(phase: Phase, signal: AbortSignal | undefined, live: Liveness): PhaseScope {
    const { authority, resources, release, now, grants } = phase;
    const resolver = this.runtime.resolver;
    return {
      authority, resources, release, resolver, now, signal,
      authorizePrincipal: (principal, requirement, over) => {
        if (!live.open) throw phaseClosed();
        let needsProjects = false;
        try { needsProjects = usesAnyProject(frozenOperationRequirement(requirement).require); } catch { /* decideForPrincipal denies it */ }
        const projects = phase.projects ?? (needsProjects ? this.projects() : undefined);
        return decideForPrincipal({
          principal, requirement, resources: over ?? resources, grants, now, projects, mode: authority.mode, listener: authority.listener,
        });
      },
    };
  }

  /** A thrown value is `invalid_request`; a thenable is a broken definition, `internal`/`parse_not_synchronous`. */
  private parse<I>(parse: (raw: unknown) => I, raw: unknown): I {
    let input: I;
    try { input = parse(raw); } catch (error) {
      const typed = classifyBeforeCommit(error);
      throw new OperationError("invalid_request", typed.category === "invalid_request" ? typed.reason : "invalid_input");
    }
    return synchronous(input, "parse_not_synchronous");
  }

  /** The operation's references, from a synchronous `resources(input)`. */
  private references<I>(operation: { resources(input: I): Readonly<Record<string, ResourceRef>> }, input: I): Readonly<Record<string, ResourceRef>> {
    return synchronous(operation.resources(input), "resources_not_synchronous");
  }

  /** Idempotency keys are accepted only by mutations that declare `retain`. */
  private idempotency(retain: boolean, key: string | undefined): IdempotencyStore | null {
    if (key === undefined) return null;
    if (!retain) throw new OperationError("invalid_request", "idempotency_not_supported");
    if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) throw new OperationError("invalid_request", "invalid_idempotency_key");
    const store = this.runtime.idempotency;
    if (!store) throw new OperationError("unavailable", "idempotency_unavailable");
    return store;
  }

  /**
   * Listener exclusion before any input is parsed. A context that is not
   * minted here passes this check and is refused as `unauthenticated` by the
   * first phase; an excluded listener is checked again there.
   */
  private registeredFor(operation: { excludedListeners?: readonly ListenerKind[] }, context: AuthenticationContext): boolean {
    const listener = mintedListener(context);
    return listener === null || listenerAllowed(operation, listener);
  }

  /**
   * The coordination presentation check before any input is parsed, after the
   * listener exclusion (D1c-1): a context dedicated to `coordination.open` or
   * `coordination.close` reaches only that operation's genuine definition, and
   * a coordination operation only a context with its presentation. Private
   * metadata alone, no revalidation; a context not minted here passes and is
   * refused by the first phase. Every phase enforces the purpose again.
   */
  private presentationFits(operation: unknown, context: AuthenticationContext): boolean {
    return matchesCoordinationPurpose(context, purposeOf(operation));
  }

  /** The retained result released through the projector, or a secret-bearing operation's receipt through its own. */
  private projectRetained<I, R, P extends object>(operation: MutationOperation<I, R, P>, retained: unknown, release: ReleaseContext): P {
    const secret = secretOf(operation);
    if (secret) return releaseValue<P>(synchronous(secret.project(receiptValue(retained), release), "projection_not_synchronous"), operation.publicKeys);
    return releaseValue<P>(synchronous(operation.project(retained as R, release), "projection_not_synchronous"), operation.publicKeys);
  }

  /**
   * Replay is a release of historical data: decided against the resources
   * resolved when the result was retained, and only while the current
   * resolution is unchanged. Runs after `admit` allowed the current
   * resolution; the historical decision reuses that phase's permissions and
   * calls no adapter (decision Y).
   */
  private replay<I, R, P extends object>(operation: MutationOperation<I, R, P>, phase: Phase, record: IdempotencyRecord): P {
    const historical = this.decided(phase, operation.requirement, record.resources);
    if (!sameResolution(record.resources, phase.resources)) throw new OperationError("conflict", "resource_changed");
    return this.projectRetained(operation, record.result, historical.release);
  }

  /**
   * Release and replay of an operation with expected transitions (`29cf8fa5`
   * delta 2). Resolves the current state (a declared slot may be missing),
   * then decides on the commit-point resolution (historical authority, the
   * full requirement) and on the resulting resolution (the requirement
   * without predicates on declared slots and without requirements on removed
   * slots), and requires the current resolution to equal the resulting one:
   * the confirmed result for declared slots, the commit point for every
   * other slot. The projector sees only the commit-point resolution.
   */
  private transitionRelease(prepared: Prepared, gate: Gate, refs: Readonly<Record<string, ResourceRef>>,
    commit: ResolvedResources, confirmed: Readonly<Record<string, ResolvedResource | null>>): ReleaseContext {
    const declared = new Set(Object.keys(confirmed));
    const current = resolveAllowingMissing(this.runtime.resolver, refs, declared, { now: prepared.now });
    const historical = this.decided(prepared, gate.requirement, commit);
    const removed = new Set([...declared].filter(name => confirmed[name] === null));
    const resulting = resultingResolution(commit, confirmed);
    this.decided(prepared, { ...gate.requirement, require: withoutTransitions(gate.requirement.require, declared, removed) }, resulting);
    if (!sameResolution(resulting, current)) throw new OperationError("conflict", "resource_changed");
    return historical.release;
  }

  /**
   * `IdleEffectScope.recheck()` past the commit point of an operation with
   * expected transitions: the release rules applied between steps of its
   * effect. Resolves the current state (only a declared slot may be missing),
   * then decides on the commit-point resolution with the full requirement
   * (historical authority) and on the resulting resolution so far without
   * predicates on declared slots and without requirements on slots confirmed
   * removed. The resulting resolution takes, for each declared slot, its
   * current resolution when that matches the result reported so far, and its
   * commit-point resolution when nothing was reported. Finally the current
   * resolution must equal the resulting one, so every undeclared slot is
   * unchanged and every declared slot is unchanged or as reported; otherwise
   * `conflict`/`resource_changed`. Must run inside an admitted phase.
   */
  private transitionRecheck(context: AuthenticationContext, gate: Gate, refs: Readonly<Record<string, ResourceRef>>, slots: readonly string[],
    commit: ResolvedResources, reported: ReadonlyMap<string, TransitionResult>, signal: AbortSignal | undefined): { now: number; current: ResolvedResources } {
    const prepared = this.prepare(context, gate);
    const declared = new Set(slots);
    const current = resolveAllowingMissing(this.runtime.resolver, refs, declared, { now: prepared.now });
    this.decided(prepared, gate.requirement, commit);
    const confirmed = Object.create(null) as Record<string, ResolvedResource | null>;
    let mismatch = false;
    for (const name of slots) {
      const result = reported.get(name), before = slotOf(commit, name), now = slotOf(current, name) ?? null;
      if (!result) continue;
      if (!before || !matchesReport(result, now, before)) { mismatch = true; continue; }
      Object.defineProperty(confirmed, name, { value: now, enumerable: true });
    }
    const removed = new Set(Object.keys(confirmed).filter(name => confirmed[name] === null));
    const resulting = resultingResolution(commit, confirmed);
    this.decided(prepared, { ...gate.requirement, require: withoutTransitions(gate.requirement.require, declared, removed) }, resulting);
    if (mismatch || !sameResolution(resulting, current)) throw new OperationError("conflict", "resource_changed");
    if (signal?.aborted) throw cancelled();
    return { now: prepared.now, current };
  }

  /**
   * Confirms the reported results of the declared slots with the resolver.
   * `null` when any slot is unreported, differs from its report, or the
   * resolver fails. Never throws. Must run inside an admitted phase.
   */
  private confirm(refs: Readonly<Record<string, ResourceRef>>, slots: readonly string[], commit: ResolvedResources,
    reported: ReadonlyMap<string, TransitionResult>): Readonly<Record<string, ResolvedResource | null>> | null {
    try {
      const subset: Record<string, ResourceRef> = {};
      for (const name of slots) {
        const descriptor = Object.getOwnPropertyDescriptor(refs, name);
        subset[name] = (descriptor && "value" in descriptor ? descriptor.value : undefined) as ResourceRef;
      }
      // One clock sample of this completion phase for every slot it confirms (D3-5).
      const now: unknown = synchronous(this.runtime.now(), "runtime_not_synchronous");
      if (typeof now !== "number") return null;
      const current = resolveAllowingMissing(this.runtime.resolver, subset, new Set(slots), { now });
      const confirmed = Object.create(null) as Record<string, ResolvedResource | null>;
      for (const name of slots) {
        const result = reported.get(name), now = slotOf(current, name) ?? null, before = slotOf(commit, name);
        if (!result || !before || !matchesReport(result, now, before)) return null;
        Object.defineProperty(confirmed, name, { value: now, enumerable: true });
      }
      return Object.freeze(confirmed);
    } catch {
      return null;
    }
  }

  async run<I, R, P extends object>(operation: Operation<I, R, P>, context: AuthenticationContext, raw: unknown, options: RunOptions = {}): Promise<RunResult<P>> {
    try {
      if (!this.registeredFor(operation, context)) return { ok: false, error: failure(notRegistered(), operation.kind === "mutation" ? "not_started" : null, undefined) };
      if (!this.presentationFits(operation, context)) return { ok: false, error: failure(purposeMismatch(), operation.kind === "mutation" ? "not_started" : null, undefined) };
      if (operation.kind === "read") return await this.read(operation, context, raw, options);
      if (operation.kind === "query") return await this.query(operation, context, raw, options);
      return await this.mutate(operation, context, raw, options);
    } catch (error) {
      // Unreachable by design: every path returns an envelope. Kept so `run` can never reject.
      return { ok: false, error: failure(error, null, undefined) };
    }
  }

  /**
   * Reads and commits in one synchronous core admission. An earlier `run`
   * result is never reused: expectedCanonical validates a buffered payload
   * against a fresh read. A commit failure confirms no successful release;
   * it cannot undo bytes the callback already wrote, or promise client receipt.
   * A refusal is staged (`refusal`), written (`refuse`) or returned, as
   * `ReadReleaseOptions` describes; a call has at most one write.
   */
  async readRelease<I, R, P extends object>(operation: Operation<I, R, P> | StreamOperation<I, R, P>, context: AuthenticationContext,
    raw: unknown, options: ReadReleaseOptions<P>): Promise<ReadReleaseResult> {
    const { signal } = options;
    let refusal: RefusalRelease | undefined, delivery: ReadDelivery | undefined;
    let gate: Gate | undefined, planned: Planned<I> | undefined;
    // The refusal of the admitted read, rethrown for its staged delivery; nothing else that leaves admission is staged.
    const held: { refused: boolean; error: unknown } = { refused: false, error: undefined };
    const read = operation as ReadOperation<I, R, P>;
    try {
      if (operation.kind !== "read") throw new OperationError("internal", "invalid_operation");
      // Capture the call's policy, payload and writes before waiting for admission.
      const { eligible, connected, expectedCanonical, commit, refuse, idempotencyKey } = options;
      const deadline = options.deadline;
      if (typeof eligible !== "function" || typeof connected !== "function" || typeof commit !== "function"
        || !Number.isFinite(deadline) || (expectedCanonical !== undefined && typeof expectedCanonical !== "string")
        || (refuse !== undefined && typeof refuse !== "function")) {
        throw new OperationError("invalid_request", "invalid_input");
      }
      refusal = refusalOf(options.refusal, expectedCanonical);
      delivery = readDelivery(options, eligible, connected, deadline, signal, refuse);
      gate = gateOf(read);
      if (!this.registeredFor(read, context)) throw notRegistered();
      if (!this.presentationFits(read, context)) throw purposeMismatch();
      this.idempotency(false, idempotencyKey);
      planned = this.planned(read, raw, gate);
      const ready = planned, active = delivery;
      // Without a staged delivery, the read's refusal is written in the phase that found it: the read runs once.
      const direct = refusal === undefined && active.refuse !== undefined;
      return await this.runtime.admission.run((): ReadReleaseResult => {
        let value: P;
        try {
          value = this.readPhase(read, context, ready, signal, active.check);
          // canonicalJson runs the strict serializer and sorts object keys;
          // serializeRelease alone returns data, not canonical comparison text.
          if (expectedCanonical !== undefined && canonicalJson(value) !== expectedCanonical) {
            throw new OperationError("conflict", "release_payload_changed");
          }
        } catch (error) {
          if (direct) return this.refuseRead(active, error);
          held.refused = true;
          held.error = error;
          throw error;
        }
        return this.commitRelease(options, commit, value, active);
      }, { signal });
    } catch (error) {
      const refused = failure(error, null, signal);
      const active = delivery, frozenGate = gate, ready = planned;
      // Invalid options, the release policy, a refused admission: returned as they are, never staged or written.
      if (!active || !frozenGate || !operationRefusal(active, error)) return { status: "refused", error: refused };
      // Admitted, but the read did not refuse (the commit's own failure): returned.
      if (ready && !(held.refused && held.error === error)) return { status: "refused", error: refused };
      // The operation's refusal for a caller who already left: cancelled, never its reason, which no fresh phase
      // validated and which the transport would write. Without either delivery only the refusal is returned, as by `run`.
      if (signal?.aborted && (refusal || active.refuse)) return { status: "refused", error: failure(cancelled(), null, signal) };
      // Reproduced in a fresh phase: the full read when its input parsed, otherwise the authority,
      // listener and policy checks (never the account-mode gate, which input refusals precede)
      // before the same input refusal.
      const reproduce = () => {
        if (!ready) {
          this.revalidate(context, frozenGate, active.check);
          throw error;
        }
        this.readPhase(read, context, ready, signal, active.check);
      };
      if (refusal) return this.releaseRefusal(refusal, active, refused, reproduce);
      if (active.refuse && !ready) return this.freshRefusal(active, refused, reproduce);
      return { status: "refused", error: refused };
    }
  }

  private read<I, R, P extends object>(operation: ReadOperation<I, R, P>, context: AuthenticationContext, raw: unknown, options: RunOptions): Promise<RunResult<P>> {
    return this.readWith(operation, context, raw, options, value => value);
  }

  /** Shared read refusals and release checks. `finish` runs before the admitted callback returns, with no await. */
  private async readWith<I, R, P extends object, T>(operation: ReadOperation<I, R, P>, context: AuthenticationContext, raw: unknown,
    options: RunOptions, finish: (value: P) => T, check?: (now: number) => void): Promise<RunResult<T>> {
    const { signal } = options;
    try {
      if (!this.registeredFor(operation, context)) throw notRegistered();
      if (!this.presentationFits(operation, context)) throw purposeMismatch();
      this.idempotency(false, options.idempotencyKey);
      const planned = this.planned(operation, raw, gateOf(operation));
      const value = await this.runtime.admission.run(() => finish(this.readPhase(operation, context, planned, signal, check)), { signal });
      return { ok: true, value, replayed: false };
    } catch (error) {
      return { ok: false, error: failure(error, null, signal) };
    }
  }

  /** Parse and references, before any admitted phase. Input refusals are `invalid_request`. */
  private planned<I>(operation: { parse(raw: unknown): I; resources(input: I): Readonly<Record<string, ResourceRef>> }, raw: unknown, gate: Gate): Planned<I> {
    const input = this.parse(operation.parse, raw);
    return { input, refs: this.references(operation, input), gate };
  }

  /** The admitted phase of a read: a fresh decision (`check` first), the read and its projection. Must run inside an admitted phase. */
  private readPhase<I, R, P extends object>(operation: ReadOperation<I, R, P>, context: AuthenticationContext, planned: Planned<I>,
    signal: AbortSignal | undefined, check?: (now: number) => void): P {
    const phase = this.decideOn(this.prepare(context, planned.gate, check), planned.gate, planned.refs);
    const live: Liveness = { open: true };
    const base = this.scope(phase, signal, live);
    // D3-2c: only the attachment preflight may look up the upload's retained results, and only while this phase runs.
    const scope: PhaseScope = operation.id === ATTACHMENT_BATCH
      ? Object.freeze({ ...base, attachmentRetry: (key: string) => this.attachmentRetry(phase, planned.gate, live, key) })
      : base;
    let result: R;
    try { result = operation.read(planned.input, scope); } finally { live.open = false; }
    if (isThenable(result)) { absorb(result); throw new OperationError("internal", "read_not_synchronous"); }
    return releaseValue<P>(synchronous(operation.project(result, phase.release), "projection_not_synchronous"), operation.publicKeys);
  }

  /**
   * `PhaseScope.attachmentRetry` of one admitted preflight phase (D3-2c), in
   * the order documented there. Reads one record of the upload's key space
   * for this phase's principal, never another operation's or principal's,
   * and writes nothing. Decides on this phase's prepared permissions and
   * calls no other adapter (decision Y). Must run inside that admitted phase.
   */
  private attachmentRetry(phase: Phase, gate: Gate, live: Liveness, key: unknown): AttachmentRetry | null {
    if (!live.open) throw phaseClosed();
    if (typeof key !== "string" || !IDEMPOTENCY_KEY.test(key)) throw new OperationError("invalid_request", "invalid_idempotency_key");
    this.decided(phase, ATTACHMENT_RETRY_GATE, phase.resources);
    const store = this.runtime.idempotency;
    // As the upload itself: without a store or a fingerprint key no keyed upload exists or can be retried.
    if (!store || !this.#fingerprintKey) throw new OperationError("unavailable", "idempotency_unavailable");
    const record = this.lookup(store, { operationId: ATTACHMENT_UPLOAD, principal: principalKey(phase.authority), idempotencyKey: key }, false);
    if (!record) return null;
    // Historical authority first: a caller who lost what the attempt was authorized against learns nothing about it.
    this.decided(phase, gate.requirement, record.resources);
    this.decided(phase, ATTACHMENT_RETRY_GATE, record.resources);
    if (!sameTarget(record.resources, phase.resources)) throw new OperationError("conflict", "idempotency_conflict");
    if (!sameResolution(record.resources, phase.resources)) throw new OperationError("conflict", "resource_changed");
    // The preflight is a read: an unknown upload is a conflict to inspect, with no effect of its own (never `outcome_unknown`,
    // which states an effect of this request). The upload's own replay keeps its answer.
    if (record.state === "unknown") throw new OperationError("conflict", "previous_attempt_outcome_unknown", { retry: "inspect_first" });
    if (record.state !== "completed") throw new OperationError("conflict", "request_in_progress");
    return retainedUpload(record.result);
  }

  /**
   * Buffered delivery of an operation's refusal: `stage` outside admission,
   * then a fresh admitted phase that runs `reproduce` (which throws the
   * operation's current refusal) and commits the staged refusal only when the
   * fresh public error is identical, is the operation's own (neither this
   * call's release policy, recognized by identity, nor a refused database
   * admission) and the release policy still holds. The policy is applied
   * once more after the match, whatever step refused: a refusal raised before
   * `reproduce` reached the policy (a revoked credential, a closed listener,
   * the account-mode gate in an earlier order) is never written to a caller
   * who left, became ineligible or ran out of time while it was staged; a
   * closed listener whose eligibility went with it is returned as
   * `listener_closed` (`afterPolicy`). Any other fresh answer commits
   * nothing staged and goes to `refuseRead` (written by `refuse` when given,
   * otherwise returned); a success is `conflict`/`release_payload_changed`.
   * Never throws.
   */
  private async releaseRefusal(refusal: RefusalRelease, delivery: ReadDelivery, error: PublicOperationError,
    reproduce: () => void): Promise<ReadReleaseResult> {
    const { signal, deadline } = delivery;
    // A caller who left is never staged for, nor handed the unvalidated refusal.
    if (signal?.aborted) return { status: "refused", error: failure(cancelled(), null, signal) };
    try {
      const expected = canonicalJson(error);
      await this.runtime.admission.idle(async () => { await Reflect.apply(refusal.stage, refusal, [error]); });
      if (signal?.aborted) throw cancelled();
      return await this.runtime.admission.run((): ReadReleaseResult => {
        let fresh: unknown, refused = false;
        try { reproduce(); } catch (thrown) { fresh = thrown; refused = true; }
        if (!refused) return this.refuseRead(delivery, new OperationError("conflict", "release_payload_changed"));
        if (!operationRefusal(delivery, fresh) || canonicalJson(failure(fresh, null, signal)) !== expected) return this.refuseRead(delivery, fresh);
        // A clock without a finite answer is the deadline itself: eligibility first, then `release_timed_out`.
        try { delivery.check(this.policyNow(deadline)); } catch (lost) { throw afterPolicy(fresh, lost); }
        return this.commitRelease(refusal, refusal.commit, error, delivery);
      }, { signal });
    } catch (thrown) {
      return { status: "refused", error: failure(thrown, null, signal) };
    }
  }

  /**
   * A refusal found outside any admitted phase, written directly: one fresh
   * admitted phase runs `reproduce`, which throws that refusal after the
   * checks that precede it (or the fresh refusal of one of them), and
   * `refuseRead` writes what it threw. A refused admission is returned.
   * Never throws.
   */
  private async freshRefusal(delivery: ReadDelivery, error: PublicOperationError, reproduce: () => void): Promise<ReadReleaseResult> {
    try {
      return await this.runtime.admission.run((): ReadReleaseResult => {
        try { reproduce(); } catch (thrown) { return this.refuseRead(delivery, thrown); }
        // `reproduce` always throws; without a fresh refusal nothing is written.
        return { status: "refused", error };
      }, { signal: delivery.signal });
    } catch (thrown) {
      return { status: "refused", error: failure(thrown, null, delivery.signal) };
    }
  }

  /**
   * Writes a refusal established in this admitted phase through `refuse`.
   * Without `refuse`, and for a refusal of this call's release policy or of
   * the database admission, it is only returned. Otherwise a fresh release
   * policy (at the deadline when the clock gives no finite answer) and then
   * the deadline come before the call's one write; a refusal of either is
   * returned instead, except that a closed listener this phase's
   * revalidation found stays the returned answer when eligibility was lost
   * with it (`afterPolicy`); it is still never written here. Must run inside
   * an admitted phase. Never throws.
   */
  private refuseRead(delivery: ReadDelivery, error: unknown): ReadReleaseResult {
    const returned = (thrown: unknown): ReadReleaseResult => ({ status: "refused", error: failure(thrown, null, delivery.signal) });
    const refuse = delivery.refuse;
    if (!refuse || !operationRefusal(delivery, error)) return returned(error);
    try {
      delivery.check(this.policyNow(delivery.deadline));
      return this.commitRelease(delivery.receiver, refuse, failure(error, null, delivery.signal), delivery);
    } catch (thrown) {
      return returned(afterPolicy(error, thrown));
    }
  }

  /** The runtime clock for a delivery's release policy: the deadline itself when the clock gives no finite answer. Never throws. */
  private policyNow(deadline: number): number {
    const now = this.policyClock();
    return Number.isFinite(now) ? now : deadline;
  }

  /**
   * A query (`29cf8fa5` delta 1): (1) authorization and `plan` in one admitted
   * phase; (2) `work` outside admission, aborted on caller cancellation and at
   * its deadline (`unavailable`, `query_timed_out`, `retry`), whose late
   * settlement is ignored; (3) a fresh decision with the resolution unchanged,
   * then release. A failure of the work is released only after that fresh
   * decision, so a caller who lost access learns nothing from it.
   */
  private async query<I, R, P extends object>(operation: QueryOperation<I, R, P>, context: AuthenticationContext, raw: unknown, options: RunOptions): Promise<RunResult<P>> {
    const { signal } = options;
    try {
      this.idempotency(false, options.idempotencyKey);
      const worked = await this.queryWork(operation, context, raw, signal);
      // 3. A fresh decision on an unchanged resolution before anything is released.
      const value = await this.runtime.admission.run(() => this.queryPhase(operation, context, worked, signal), { signal });
      return { ok: true, value, replayed: false };
    } catch (error) {
      return { ok: false, error: failure(error, null, signal) };
    }
  }

  /** Steps 1 and 2 of a query: the admitted authorization and plan, then the bounded work outside admission. */
  private async queryWork<I, R, P extends object>(operation: QueryOperation<I, R, P>, context: AuthenticationContext, raw: unknown,
    signal: AbortSignal | undefined): Promise<QueryWorked<R>> {
    const definition = this.queryDefinition(operation, raw);
    const { planned } = definition;
    const first = await this.runtime.admission.run(() => this.queryStart(operation, context, planned, signal), { signal });
    if (signal?.aborted) throw cancelled();
    const outcome = await this.queryRun<R>(operation, definition, first.plan, signal);
    return { gate: planned.gate, refs: planned.refs, resources: first.phase.resources, outcome };
  }

  /** A query's own definition checks, then its parsed input and references; before any admitted phase. */
  private queryDefinition<I, R, P extends object>(operation: QueryOperation<I, R, P>, raw: unknown): QueryDefinition<I> {
    const work: unknown = operation.work, timeout: unknown = operation.timeoutMs;
    if (typeof work !== "function" || typeof operation.plan !== "function" || (timeout !== undefined && (!Number.isSafeInteger(timeout) || (timeout as number) < 1))) {
      throw new OperationError("internal", "invalid_operation");
    }
    const planned = this.planned(operation, raw, gateOf(operation));
    return { work: work as QueryDefinition<I>["work"], timeout: timeout as number | undefined, planned };
  }

  /**
   * Step 2 of a query: the asynchronous work, outside admission, bounded and
   * cancellable. A caller that already holds admission (`run` joins it) is
   * suspended through `idle`, so other admissions, provider borrows included,
   * proceed while the work waits. Runs the work once.
   */
  private queryRun<R>(operation: { readonly id: string }, definition: QueryDefinition<unknown>, plan: unknown,
    signal: AbortSignal | undefined): Promise<{ ok: true; value: R } | { ok: false; error: unknown }> {
    return this.runtime.admission.idle(async (): Promise<{ ok: true; value: R } | { ok: false; error: unknown }> => {
      const controller = new AbortController();
      const ceiling = this.runtime.queryDeadlineMs ?? 30_000;
      const limit = LONG_QUERIES.has(operation.id) ? definition.timeout ?? ceiling : Math.min(definition.timeout ?? Number.POSITIVE_INFINITY, ceiling);
      let timedOut = false;
      const onAbort = () => controller.abort();
      signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => { timedOut = true; controller.abort(); }, limit);
      timer.unref?.();
      try {
        let pending: Promise<R>;
        try { pending = Promise.resolve(definition.work.call(operation, plan, controller.signal) as Promise<R>); }
        catch (error) { pending = Promise.reject(error); }
        try {
          const settled = await untilAbort(pending, controller.signal);
          if (!settled) throw timedOut && !signal?.aborted ? new OperationError("unavailable", "query_timed_out", { retry: "retry" }) : cancelled();
          return { ok: true, value: settled.value };
        } catch (error) {
          if (controller.signal.aborted) throw timedOut && !signal?.aborted ? new OperationError("unavailable", "query_timed_out", { retry: "retry" }) : cancelled();
          return { ok: false, error };
        }
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    });
  }

  /** Step 1 of a query: a fresh decision (`check` first) and the synchronous plan. Must run inside an admitted phase. */
  private queryStart<I, R, P extends object>(operation: QueryOperation<I, R, P>, context: AuthenticationContext, planned: Planned<I>,
    signal: AbortSignal | undefined, check?: (now: number) => void): { phase: Phase; plan: unknown } {
    const phase = this.decideOn(this.prepare(context, planned.gate, check), planned.gate, planned.refs);
    const live: Liveness = { open: true };
    try { return { phase, plan: synchronous(operation.plan(planned.input, this.scope(phase, signal, live)), "plan_not_synchronous") }; } finally { live.open = false; }
  }

  /**
   * Step 3 of a query. Must run inside an admitted phase: a fresh decision
   * (with `check` first, decision Y), the resolution of step 1 unchanged and no
   * abort; only then a failure of the work, or the projection of its result.
   */
  private queryPhase<I, R, P extends object>(operation: QueryOperation<I, R, P>, context: AuthenticationContext, worked: QueryWorked<R>,
    signal: AbortSignal | undefined, check?: (now: number) => void): P {
    const phase = this.decideOn(this.prepare(context, worked.gate, check), worked.gate, worked.refs);
    if (!sameResolution(worked.resources, phase.resources)) throw new OperationError("conflict", "resource_changed");
    if (signal?.aborted) throw cancelled();
    if (!worked.outcome.ok) throw worked.outcome.error;
    return releaseValue<P>(synchronous(operation.project(worked.outcome.value, phase.release), "projection_not_synchronous"), operation.publicKeys);
  }

  /**
   * Releases a query inside the admitted phase of its step 3, as `readRelease`
   * does for a read: the same eligibility, connection, deadline and signal
   * checks (also before step 1), and `commit` called synchronously inside that
   * phase. With `stage`, step 3 runs twice: the first fresh decision projects
   * a value that `stage` may prepare outside admission (for example a buffered
   * protocol envelope); the second takes a fresh decision again on the same
   * resolution, re-projects the same work result, refuses a different
   * canonical value (`conflict`/`release_payload_changed`) and only then
   * commits. The work runs once; nothing it found is released without the
   * final decision. `stage` must not write to the caller. Refusals as in
   * `readRelease`: without `refusal`, `refuse` writes the refusal of step 1 or
   * 3 in that phase, and a refusal of the input or a failed work (a timeout)
   * in one fresh phase that decides again on the same resolution first; with
   * `refusal`, the step that refused is reproduced. After a staged success a
   * refusal is never staged: only `refuse` writes it.
   */
  async queryRelease<I, R, P extends object>(operation: AnyOperation, context: AuthenticationContext, raw: unknown,
    options: ReadReleaseOptions<P> & { stage?(value: P): Promise<void> }): Promise<ReadReleaseResult> {
    const { signal } = options;
    const progress: QueryProgress<I> = { step: "input" };
    let refusal: RefusalRelease | undefined, delivery: ReadDelivery | undefined;
    let worked: QueryWorked<R> | undefined;
    // The refusal of an admitted phase, rethrown for its staged delivery; nothing else that leaves admission is staged.
    const held: { refused: boolean; error: unknown } = { refused: false, error: undefined };
    const query = operation as QueryOperation<I, R, P>;
    try {
      if (operation.kind !== "query") throw new OperationError("internal", "invalid_operation");
      const { eligible, connected, commit, refuse, stage, idempotencyKey } = options;
      const deadline = options.deadline;
      if (typeof eligible !== "function" || typeof connected !== "function" || typeof commit !== "function"
        || !Number.isFinite(deadline) || (stage !== undefined && typeof stage !== "function") || options.expectedCanonical !== undefined
        || (refuse !== undefined && typeof refuse !== "function")) {
        throw new OperationError("invalid_request", "invalid_input");
      }
      refusal = refusalOf(options.refusal, undefined);
      delivery = readDelivery(options, eligible, connected, deadline, signal, refuse);
      if (!this.registeredFor(query, context)) throw notRegistered();
      if (!this.presentationFits(query, context)) throw purposeMismatch();
      this.idempotency(false, idempotencyKey);
      const active = delivery, { admission } = this.runtime;
      // Without a staged delivery, the refusal of steps 1 and 3 is written in that phase.
      const direct = refusal === undefined && active.refuse !== undefined;
      /** A refusal of an admitted phase: written there (`writes`), otherwise held and rethrown. */
      const refusedIn = (writes: boolean, error: unknown): ReadReleaseResult => {
        if (writes) return this.refuseRead(active, error);
        held.refused = true;
        held.error = error;
        throw error;
      };
      /** One admitted phase before the final one: its value, or the answer `refusedIn` gave. */
      const admitted = <T>(body: () => T) => admission.run((): ReadReleaseResult | { value: T } => {
        try { return { value: body() }; } catch (error) { return refusedIn(direct, error); }
      }, { signal });
      const definition = this.queryDefinition(query, raw);
      const { planned } = definition;
      progress.planned = planned;
      progress.step = "plan";
      const first = await admitted(() => this.queryStart(query, context, planned, signal, active.check));
      if (!("value" in first)) return first;
      if (signal?.aborted) throw cancelled();
      const resources = first.value.phase.resources;
      progress.resources = resources;
      progress.step = "work";
      const outcome = await this.queryRun<R>(query, definition, first.value.plan, signal);
      progress.step = "release";
      const done: QueryWorked<R> = { gate: planned.gate, refs: planned.refs, resources, outcome };
      worked = done;
      let expected: string | undefined;
      if (stage) {
        const staged = await admitted(() => this.queryPhase(query, context, done, signal, active.check));
        if (!("value" in staged)) return staged;
        // A caller who left during that phase: no envelope is prepared (step 3, so only returned).
        if (signal?.aborted) throw cancelled();
        expected = canonicalJson(staged.value);
        // From here a refusal is never staged: `stage` already prepared this call's one envelope.
        progress.step = "staged";
        await admission.idle(async () => { await Reflect.apply(stage, options, [staged.value]); });
        if (signal?.aborted) throw cancelled();
      }
      // After a staged success only `refuse` writes a refusal; before, as in steps 1 and 3.
      const writes = expected === undefined ? direct : active.refuse !== undefined;
      return await admission.run((): ReadReleaseResult => {
        let value: P;
        try {
          value = this.queryPhase(query, context, done, signal, active.check);
          if (expected !== undefined && canonicalJson(value) !== expected) throw new OperationError("conflict", "release_payload_changed");
        } catch (error) {
          return refusedIn(writes, error);
        }
        return this.commitRelease(options, commit, value, active);
      }, { signal });
    } catch (error) {
      const refused = failure(error, null, signal);
      const active = delivery, { step, planned, resources } = progress, done = worked;
      // Invalid options, the release policy, a refused admission, a failed or abandoned `stage` and anything
      // after it: returned as they are, never staged or written.
      if (!active || step === "staged" || !operationRefusal(active, error)) return { status: "refused", error: refused };
      // Admitted, but no phase refused (the commit's own failure): returned.
      if ((step === "plan" || step === "release") && !(held.refused && held.error === error)) return { status: "refused", error: refused };
      // The operation's refusal for a caller who already left: cancelled, never its reason, which no fresh phase
      // validated and which the transport would write. Without either delivery only the refusal is returned, as by `run`.
      if (signal?.aborted && (refusal || active.refuse)) return { status: "refused", error: failure(cancelled(), null, signal) };
      // Reproduced by the step that refused, in a fresh admitted phase; the work never runs again.
      const reproduce = () => {
        if (step === "release" && done) { this.queryPhase(query, context, done, signal, active.check); return; }
        if (step === "plan" && planned) { this.queryStart(query, context, planned, signal, active.check); return; }
        if (step === "work" && planned && resources) {
          // The work itself failed (a timeout): the same decision on the same resolution, then the same failure.
          const phase = this.decideOn(this.prepare(context, planned.gate, active.check), planned.gate, planned.refs);
          if (!sameResolution(resources, phase.resources)) throw new OperationError("conflict", "resource_changed");
          throw error;
        }
        // Input refusals: the authority, listener and policy checks (not the account-mode gate), then the same refusal.
        this.revalidate(context, gateOf(query), active.check);
        throw error;
      };
      if (refusal) return this.releaseRefusal(refusal, active, refused, reproduce);
      if (active.refuse && (step === "input" || step === "work")) return this.freshRefusal(active, refused, reproduce);
      return { status: "refused", error: refused };
    }
  }

  /**
   * The last deadline check and the call's one synchronous write, inside the
   * caller's admitted phase. A missed deadline is this call's release
   * policy's refusal (recorded by identity) and is thrown before any write.
   */
  private commitRelease<T>(receiver: object, write: (value: T) => void, value: T, delivery: ReadDelivery): ReadReleaseResult {
    const failed = (): ReadReleaseResult => ({ status: "commit_failed", error: failure(new OperationError("internal", "release_commit_failed"), null, undefined) });
    if (delivery.attempted) return failed();
    const now = this.runtime.now();
    if (isThenable(now)) absorb(now);
    if (!Number.isFinite(now) || now >= delivery.deadline) {
      const late = new OperationError("unavailable", "release_timed_out", { retry: "retry" });
      delivery.policy.add(late);
      throw late;
    }
    delivery.attempted = true;
    try {
      synchronous(Reflect.apply(write, receiver, [value]), "release_commit_failed");
      return { status: "committed" };
    } catch {
      // The write may have partially happened. Never retry, never follow it with another write, never expose its thrown value.
      return failed();
    }
  }

  private async mutate<I, R, P extends object>(operation: MutationOperation<I, R, P>, context: AuthenticationContext, raw: unknown, options: RunOptions): Promise<RunResult<P>> {
    // Read once, before planning: planning, its classification and every phase use this one plain snapshot.
    const { signal, idempotencyKey } = options;
    let planned: MutationPlan<I>;
    try { planned = this.mutationPlan(operation, raw, idempotencyKey, false); } catch (error) {
      return { ok: false, error: failure(error, "not_started", signal) };
    }
    // Without a delivery, `execute` always returns a result; `null` is only its hand-over to a delivery.
    return await this.execute(operation, context, planned, { signal, idempotencyKey }, null) as RunResult<P>;
  }

  /**
   * Everything of a mutation before its first admitted phase: the effect, the
   * key, decision V's canonical input and its fingerprint, the secret hooks,
   * the parsed input, its references and the transition slots. Throws a typed
   * refusal. A provider effect with `acquire` is `internal`/`invalid_operation`,
   * and one without the runtime's `providerDecision`
   * `internal`/`provider_decision_unavailable`. `admittedOnly` (for
   * `mutationRelease`) also refuses an idle effect as
   * `internal`/`invalid_operation`; it accepts admitted and provider effects.
   * There it accepts `acquire` only for an ID in `ACQUIRING_MUTATIONS` with an
   * admitted effect that declares its commit point (D3-3a, D3-4, D3-6), capturing
   * the method once; every other `acquire` is `internal`/`invalid_operation`.
   */
  private mutationPlan<I, R, P extends object>(operation: MutationOperation<I, R, P>, raw: unknown, idempotencyKey: string | undefined,
    admittedOnly: boolean): MutationPlan<I> {
    const plan = effectPlan(operation.effect);
    const method: unknown = operation.acquire;
    const id: unknown = operation.id;
    if (plan.mode === "provider" && method !== undefined) throw new OperationError("internal", "invalid_operation");
    const acquiringWrite = typeof id === "string" && RECHECKED_ACQUIRING_MUTATIONS.has(id);
    const recheckAtCommit = acquiringWrite || (typeof id === "string" && RECHECKED_MUTATIONS.has(id));
    if (recheckAtCommit && (plan.mode !== "admitted" || plan.commitPoint !== "declared" || (acquiringWrite ? typeof method !== "function" : method !== undefined))) {
      throw new OperationError("internal", "invalid_operation");
    }
    const unleased = typeof id === "string" && UNLEASED_IDLE_MUTATIONS.has(id);
    if (unleased) {
      if (plan.mode !== "idle" || plan.commitPoint !== "declared" || method !== undefined) throw new OperationError("internal", "invalid_operation");
    }
    // D3-2c: the upload checks its authority around its commit point inside one admitted phase, so any other shape fails closed.
    const attachment = id === ATTACHMENT_UPLOAD;
    if (attachment && (plan.mode !== "admitted" || plan.commitPoint !== "declared")) throw new OperationError("internal", "invalid_operation");
    // The administrative stop joins the job owner's own serialization, a restore the one of the backups. Only lifecycle mutations take an idle lease.
    const lifecycle = lifecycleShape(id, plan);
    if (admittedOnly && plan.mode === "idle" && !unleased && (!lifecycle || typeof method !== "function")) throw new OperationError("internal", "invalid_operation");
    let acquire: MutationPlan<I>["acquire"] = null;
    if (admittedOnly && method !== undefined) {
      // D3-3a, D3-4: a wait before a synchronous admitted declared effect of the acquiring mutations; D3-5: before the
      // admitted entry effect of a claim release, and before the idle effect of a lifecycle mutation. Nothing else.
      const shaped = typeof id === "string" && (
        (ACQUIRING_MUTATIONS.has(id) && plan.mode === "admitted" && plan.commitPoint === "declared")
        || (ENTRY_ACQUIRING_MUTATIONS.has(id) && plan.mode === "admitted" && plan.commitPoint === "entry")
        || lifecycle);
      if (!shaped || typeof method !== "function") throw new OperationError("internal", "invalid_operation");
      acquire = (value, signal) => Reflect.apply(method as (i: I, s: AbortSignal | undefined) => unknown, operation, [value, signal]);
    }
    let decision: ProviderDecision | null = null;
    if (plan.mode === "provider") {
      // Fail closed: without the borrow's decision seam a provider effect could never decide on the borrow.
      const hook: unknown = this.runtime.providerDecision;
      if (typeof hook !== "function") throw new OperationError("internal", "provider_decision_unavailable");
      const runtime = this.runtime;
      decision = (phase, decide) => Reflect.apply(hook, runtime, [phase, decide]) as void;
    }
    const gate = gateOf(operation);
    const store = this.idempotency(operation.retain === true, idempotencyKey);
    // Decision V: an operation that declares retention accepts JSON-domain input only, with or
    // without a key; `parse` sees its canonical copy. The fingerprint is a keyed digest of the
    // canonical text (`29cf8fa5` delta 7), computed only for a request that carries a key.
    let source: unknown = raw, canonical = "";
    if (operation.retain === true) {
      try { source = serializeRelease(raw); canonical = canonicalJson(source); } catch { throw new OperationError("invalid_request", "invalid_input"); }
    }
    const print = store && idempotencyKey !== undefined ? this.fingerprint(operation.id, canonical) : "";
    canonical = "";
    const secret = secretOf(operation);
    const input = this.parse(operation.parse, source);
    const refs = this.references(operation, input);
    const transitions = transitionSlots(operation.transitions, refs);
    // A trusted coordination definition is an admitted effect without a wait or transitions (checked when it was made).
    if (gate.coordination && (plan.mode !== "admitted" || method !== undefined || transitions)) throw new OperationError("internal", "invalid_operation");
    return { plan, gate, store, print, secret, input, refs, transitions, decision, attachment, recheckAtCommit, acquire };
  }

  /**
   * One decision of a provider effect on the borrow's stack (D3-1d). Calls the
   * runtime's `providerDecision` once; `body` runs at most once, synchronously,
   * inside it. What `body` throws is rethrown unchanged, whatever the callback
   * made of it (it cannot mask a denial). The callback's own refusal, thrown
   * before it invoked `decide`, is rethrown. A callback that never invokes
   * `decide`, invokes it again or after it returned (refused: `body` never
   * runs then), throws after a successful `decide`, or returns a thenable
   * (absorbed) fails with `internal`. Never enters admission.
   */
  private providerDecide(hook: ProviderDecision, phase: ProviderDecisionPhase, body: () => void): void {
    const call: { onStack: boolean; invocations: number; outcome: { ok: true } | { ok: false; error: unknown } | null } =
      { onStack: true, invocations: 0, outcome: null };
    const decide = (): void => {
      call.invocations++;
      if (!call.onStack || call.invocations > 1) throw new OperationError("internal", "provider_decision_reentered");
      try { body(); } catch (error) { call.outcome = { ok: false, error }; throw error; }
      call.outcome = { ok: true };
    };
    let returned: unknown, threw: { error: unknown } | null = null;
    try { returned = hook(phase, decide); } catch (error) { threw = { error }; } finally { call.onStack = false; }
    const thenable = isThenable(returned);
    if (thenable) absorb(returned);
    const outcome = call.outcome as { ok: true } | { ok: false; error: unknown } | null;
    if (outcome && !outcome.ok) throw outcome.error;
    if (call.invocations === 0 && threw) throw threw.error;
    if (call.invocations === 0 && !thenable) throw new OperationError("internal", "provider_decision_not_invoked");
    if (!outcome || call.invocations !== 1 || threw || thenable) throw new OperationError("internal", "provider_decision_failed");
  }

  /**
   * Phases 1 to 5 of a mutation. Without `delivery` (`run`) it returns the
   * result. With one (`mutationRelease`) every answer is decided in
   * `delivery.outcome`: committed or refused inside the admitted phase that
   * established it, or returned from the fallback paths; it then returns
   * `null`, or the result of a path that never reached an admitted callback.
   */
  private async execute<I, R, P extends object>(operation: MutationOperation<I, R, P>, context: AuthenticationContext, planned: MutationPlan<I>,
    options: RunOptions, delivery: MutationDelivery<P> | null): Promise<RunResult<P> | null> {
    const { admission } = this.runtime;
    const { signal, idempotencyKey } = options;
    // Mutable holder: closures below update it, and TypeScript must not narrow it.
    const state: {
      effect: EffectState;
      outcome?: EffectOutcome<R>;
      lease?: Lease;
      reservation?: { store: IdempotencyStore; key: IdempotencyKey; attempt: string; fingerprint: string };
      /**
       * This attempt's final record (decision Z). `pending` until the
       * completion callback writes it; `written` once a final state
       * (`completed` or `unknown`) was confirmed; `unconfirmed` when that
       * callback's write and its repair both failed, which leaves the record
       * to the store adapter. Only `pending` lets `finally` write.
       */
      final: "pending" | "written" | "unconfirmed";
      /**
       * The refusing admitted callback of a delivery already attempted to give
       * the reservation back (confirmed or not), so `finally` never repeats it.
       */
      givenBack: boolean;
      /** The last write of this attempt's record that the storage could not take; see `#owed`. */
      owed?: OwedWrite;
      /** Resources of the phase that admitted the effect (its commit point). */
      resources?: ResolvedResources;
      /** Results the handler reported for its declared transition slots. */
      reported: Map<string, TransitionResult>;
      /** Results confirmed by the resolver at completion; `null` when confirmation failed. */
      confirmed?: Readonly<Record<string, ResolvedResource | null>> | null;
    } = { effect: "not_started", final: "pending", givenBack: false, reported: new Map() };
    /** Refusals produced by `recheck()` of this attempt, recognized by identity when a handler rethrows one. */
    const refusals = new WeakSet<object>();
    /** Those of them a delivery's release policy caused (D3-5): answered as the policy's, returned and never written. */
    const policyRefusals = new WeakSet<object>();
    /**
     * Releases a held lease exactly once. `false` when the release threw or
     * returned a thenable (decision W): its rejection is absorbed and the
     * release counts as unconfirmed, never as done.
     */
    const releaseLease = (): boolean => {
      const lease = state.lease;
      state.lease = undefined;
      if (!lease) return true;
      try { synchronous(lease.release(), "lease_release_not_synchronous"); return true; } catch {
        if (state.effect === "committed") state.effect = "cleanup_unconfirmed";
        return false;
      }
    };
    const finalRecord = (status: "completed" | "unknown", resources: ResolvedResources, result?: unknown,
      transitions?: Readonly<Record<string, ResolvedResource | null>>): IdempotencyRecord => {
      const reservation = state.reservation!;
      return {
        attempt: reservation.attempt, fingerprint: reservation.fingerprint, resources, state: status,
        ...(status === "completed" ? { result } : {}), ...(status === "completed" && transitions ? { transitions } : {}),
      };
    };
    /**
     * Reservation before answer (delivery only): inside the admitted callback
     * that refuses a fresh, owned attempt before its commit point, after the
     * handler's own transaction unwound, the reservation is given back
     * synchronously before the refusal is delivered. Attempted once; a release
     * that throws or returns a thenable is unconfirmed (decision W) and the
     * refusal stands. That includes a release the store refuses because a
     * broken handler left its transaction open (`idempotency_in_transaction`):
     * the runner cannot tell that refusal from any other, so it never falls
     * back to the completion path; the record is left to the store's repair.
     */
    const giveBack = (): void => {
      const reservation = state.reservation;
      if (!reservation || state.effect !== "not_started" || state.final !== "pending" || state.givenBack) return;
      state.givenBack = true;
      try { synchronous(reservation.store.release({ ...reservation.key }, reservation.attempt), "idempotency_store_not_synchronous"); } catch (error) {
        // Unconfirmed: no immediate retry is promised. After a storage fault the next use of the key gives it back;
        // any other failed release leaves the record `reserved` until the next start's repair.
        if (databaseUnavailable(error)) state.owed = "release";
      }
    };
    /**
     * A delivery's refusal before the effect, inside this phase: a held lease
     * released (D3-3a; once, a failed release stays unconfirmed and the
     * refusal stands), then the reservation back, then the refusal.
     */
    const refuseBeforeEffect = (release: MutationDelivery<P>, guard: PhaseGuard, error: unknown): void => {
      releaseLease();
      giveBack();
      release.outcome = this.refuseIn(release, guard, error, "not_started");
    };
    try {
      const { plan, gate, store, print, secret, input, refs, transitions, decision, attachment, recheckAtCommit } = planned;

      type First = { kind: "replay"; value: P; record: IdempotencyRecord } | { kind: "fresh"; phase: Phase };
      /** Phase 1 after `prepare`: the reservation, or an answer from an existing record. Must run inside an admitted phase. */
      const admitFirst = (prepared: Prepared): First => {
        if (store && idempotencyKey !== undefined) {
          // The principal namespace is unchanged; `coordination.open` also binds the fingerprint to this phase's
          // verified admission facts, and a live-session operation to this phase's complete session reference, so
          // another binding or another session under the same key is an idempotency conflict.
          const bound = this.boundPrint(operation.id, print, gate, prepared.authority);
          const key: IdempotencyKey = Object.freeze({ operationId: operation.id, principal: principalKey(prepared.authority), idempotencyKey });
          const lookup = () => this.lookup(store, key, true);
          const existing = (record: IdempotencyRecord, replay: () => P): never | P => {
            if (record.fingerprint !== bound) throw new OperationError("conflict", "idempotency_conflict");
            if (record.state === "completed") return replay();
            if (record.state === "unknown") throw new OperationError("outcome_unknown", "previous_attempt_outcome_unknown", { effect: "unknown" });
            throw new OperationError("conflict", "request_in_progress");
          };
          let phase: Phase;
          if (transitions) {
            // The current resolution may legitimately differ from the commit point after the
            // operation's own transition, so the record is read before anything is resolved.
            const record = lookup();
            if (record) {
              // Decided on the record's own resolution (its commit point once started) before its
              // state is reported: a caller who lost access to what the attempt was authorized
              // against learns nothing about it, not even a conflict or an unknown outcome.
              this.decided(prepared, gate.requirement, record.resources);
              return { kind: "replay" as const, record, value: existing(record, () => {
                if (!record.transitions) throw new OperationError("internal", "invalid_idempotency_record");
                return this.projectRetained(operation, record.result, this.transitionRelease(prepared, gate, refs, record.resources, record.transitions));
              }) };
            }
            phase = this.decideOn(prepared, gate, refs);
          } else {
            phase = this.decideOn(prepared, gate, refs);
            const record = lookup();
            if (record) {
              // As above: decided on the resources the attempt was authorized against before the
              // record is classified, so a caller who lost them learns nothing about it (no conflict,
              // no request in progress, no unknown outcome). `replay()` repeats this decision.
              this.decided(prepared, gate.requirement, record.resources);
              return { kind: "replay" as const, record, value: existing(record, () => this.replay(operation, phase, record)) };
            }
          }
          const attempt = randomUUID();
          // Owned before the write: a write that lands and then throws is still given back in `finally`.
          state.reservation = { store, key, attempt, fingerprint: bound };
          synchronous(store.put({ ...key }, { attempt, fingerprint: bound, resources: phase.resources, state: "reserved" }), "idempotency_store_not_synchronous");
          return { kind: "fresh" as const, phase };
        }
        return { kind: "fresh" as const, phase: this.decideOn(prepared, gate, refs) };
      };

      // 1. Admission: authority, resources, requirement; the idempotency reservation or a replay.
      //    A delivery checks its release policy first and answers inside this phase.
      const first = await admission.run((): First | { kind: "delivered" } => {
        const guard = delivery ? this.guard(delivery) : undefined;
        try {
          const answer = admitFirst(this.prepare(context, gate, guard?.check));
          if (delivery && guard && answer.kind === "replay" && !delivery.stage) {
            delivery.outcome = this.deliver(delivery, delivery.commit, answer.value, "not_started");
            return { kind: "delivered" };
          }
          return answer;
        } catch (error) {
          if (!delivery || !guard) throw error;
          refuseBeforeEffect(delivery, guard, error);
          return { kind: "delivered" };
        }
      }, { signal });
      if (first.kind === "delivered") return null;
      if (first.kind === "replay") {
        if (!delivery) return { ok: true, value: first.value, replayed: true };
        // Buffered replay: the final phase repeats the current and the historical decision on the
        // validated record evidence captured here, and never reads the store again.
        const record = first.record;
        await this.staged(delivery, first.value, "not_started", guard => {
          const prepared = this.prepare(context, gate, guard.check);
          if (transitions) {
            this.decided(prepared, gate.requirement, record.resources);
            if (!record.transitions) throw new OperationError("internal", "invalid_idempotency_record");
            return this.projectRetained(operation, record.result, this.transitionRelease(prepared, gate, refs, record.resources, record.transitions));
          }
          return this.replay(operation, this.decideOn(prepared, gate, refs), record);
        });
        return null;
      }
      const initial = first.phase;

      // 2. Optional SQL-free wait (for example a project lock) outside admission.
      //    Ownership is recorded the moment the acquire resolves, inside the
      //    callback, so a failed re-admission still releases it exactly once.
      //    A delivery reaches here with `acquire` only for an acquiring mutation (D3-3a, D3-4, D3-6).
      /**
       * D3-3a: a delivery's rejected `acquire` or invalid lease (D3-5: on the
       * direct path as well), latched here outside admission and answered only
       * inside phase 3, after its fresh policy, revalidation, decision and
       * resolution check; never carried across that phase's refusal.
       */
      const waited: { failure: OperationError | null } = { failure: null };
      if (!delivery && operation.acquire) {
        // D3-5: on the direct path too, a rejected wait or an invalid lease is latched and answered only in phase 3,
        // after that phase's fresh decision on an unchanged resolution, which answers instead when it refuses (a
        // caller whose grants were revoked during the wait learns nothing of the preparation's verdict).
        const acquire = operation.acquire.bind(operation);
        await admission.idle(async () => {
          let lease: unknown;
          try { lease = await acquire(input, signal); } catch (error) {
            waited.failure = classifyBeforeCommit(error);
            return;
          }
          if (!isLease(lease)) { waited.failure = new OperationError("internal", "invalid_lease", { effect: "not_started" }); return; }
          state.lease = lease;
        });
      } else if (delivery && planned.acquire) {
        // A caller already gone never starts the wait (as `stage`). Otherwise `acquire` runs once, outside
        // admission, and the wait ends at an abort even while it is pending: a lease that resolves later is
        // released at once by `releaseLate`. The deadline adds no timer; phase 3 applies it.
        if (signal?.aborted) throw cancelled();
        const acquire = planned.acquire;
        let abandoned = false;
        await admission.idle(async () => {
          let pending: Promise<unknown>;
          try { pending = Promise.resolve(acquire(input, signal)); } catch (error) { pending = Promise.reject(error); }
          let settled: { value: unknown } | null;
          try { settled = signal ? await untilAbort(pending, signal) : { value: await pending }; } catch (error) {
            waited.failure = classifyBeforeCommit(error);
            return;
          }
          if (!settled) { abandoned = true; pending.then(releaseLate, () => undefined); return; }
          const lease = heldLease(settled.value);
          if (!lease) { waited.failure = new OperationError("internal", "invalid_lease", { effect: "not_started" }); return; }
          state.lease = lease;
        }, { signal });
        if (abandoned) throw cancelled();
      }
      if (signal?.aborted) throw cancelled();

      // 3. Recheck, then exactly one bounded effect with its commit point (decision N).
      state.resources = initial.resources;
      const crossing: {
        crossed: boolean; closed: boolean; refusal: OperationError | null; pending: Promise<void> | null;
        /** Provider: the latched refusal came from a delivery's release policy (returned, never written). */
        refusalByPolicy: boolean;
        /** Provider: a latched failure past the commit point (a refused `recheck()`, a broken decision seam). */
        broken: OperationError | null;
        /** Provider, and the attachment upload: a check past the commit point succeeded. */
        rechecked: boolean;
        /** The attachment upload: a `recheckAttachment()` before the commit point succeeded. */
        prechecked: boolean;
      } = { crossed: false, closed: false, refusal: null, pending: null, refusalByPolicy: false, broken: null, rechecked: false, prechecked: false };
      /**
       * The only place the commit point is crossed. Callers run it inside an
       * admitted phase, directly after that phase's fresh decision: the
       * record becomes `started` and the effect state `unknown`.
       */
      const cross = (resources: ResolvedResources) => {
        const reservation = state.reservation;
        if (reservation) {
          synchronous(reservation.store.put({ ...reservation.key }, { attempt: reservation.attempt, fingerprint: reservation.fingerprint, resources, state: "started" }),
            "idempotency_store_not_synchronous");
        }
        state.resources = resources;
        state.effect = "unknown";
        crossing.crossed = true;
      };
      const settle = (value: R) => {
        crossing.closed = true;
        if (!crossing.crossed) {
          // A declared handler that settles without its commit point: the runner cannot know what it did.
          // A provider that swallowed a refused commit may have written anyway: the latched refusal keeps
          // its reason, the outcome is unknown.
          state.effect = "unknown";
          state.outcome = { ok: false, error: (plan.mode === "provider" || attachment) && crossing.refusal
            ? crossing.refusal : new OperationError("internal", "commit_point_not_declared", { effect: "unknown" }) };
          return;
        }
        if (attachment && (crossing.broken || !crossing.rechecked)) {
          // A refused check inside the metadata transaction stands even when the handler swallowed it; a write
          // without its transaction-entry check is never reported as a success.
          state.effect = "unknown";
          state.outcome = { ok: false, error: crossing.broken ?? new OperationError("internal", "attachment_recheck_missing", { effect: "unknown" }) };
          return;
        }
        if (plan.mode === "provider" && (crossing.broken || !crossing.rechecked)) {
          // A latched failure stands even when the provider swallowed it; a write without its
          // transaction-entry check is never reported as a success.
          state.effect = "unknown";
          state.outcome = { ok: false, error: crossing.broken ?? new OperationError("internal", "provider_recheck_missing", { effect: "unknown" }) };
          return;
        }
        state.outcome = { ok: true, value };
        state.effect = "committed";
      };
      /**
       * Past the commit point anything thrown is an unknown outcome, except a
       * `recheck()` refusal rethrown unchanged: the steps before it happened
       * and the refused one never began, so it keeps its category with effect
       * `committed`. Before the point, a refusal that never began.
       */
      const fail = (error: unknown): void => {
        crossing.closed = true;
        if (crossing.crossed) {
          if (plan.mode === "provider" || attachment) {
            // Every failure past a provider's commit point is unknown; a latched one keeps its reason.
            // The attachment upload's refused check past its commit point too: its transaction rolled back, the runner cannot know.
            state.outcome = { ok: false, error: crossing.broken ?? error };
            state.effect = "unknown";
            return;
          }
          if (typeof error === "object" && error !== null && refusals.has(error)) {
            state.outcome = { ok: false, error: classify(error, "committed") };
            state.effect = "committed";
            return;
          }
          state.outcome = { ok: false, error };
          state.effect = "unknown";
          return;
        }
        // Preserve the latched refusal by identity, so a refusal of a delivery's release policy stays the policy's.
        if ((attachment || recheckAtCommit) && crossing.refusal) throw crossing.refusal;
        throw classifyBeforeCommit(crossing.refusal ?? error);
      };
      const closed = () => new OperationError("internal", "effect_scope_closed");
      const requestKey = REQUEST_KEY_MUTATIONS.has(operation.id) ? { requestKey: idempotencyKey ?? randomUUID() } : {};
      /** `EffectScope.transition`: records a result for a declared slot, past the commit point and before settling. */
      const transition = (name: string, result: TransitionResult): void => {
        if (crossing.closed) throw closed();
        if (!crossing.crossed) throw new OperationError("internal", "transition_before_commit");
        if (!transitions || !transitions.includes(name)) throw new OperationError("internal", "undeclared_transition");
        const copy = copyTransitionResult(result);
        if (!copy) throw new OperationError("internal", "invalid_transition");
        state.reported.set(name, copy);
      };
      /**
       * `IdleEffectScope.recheck`: a fresh decision in its own admitted phase against the
       * commit-point resolution. Past the commit point, declared transition slots follow the
       * release rules (`transitionRecheck`), so the effect's own reported steps do not refuse it.
       */
      /**
       * One fresh decision of an idle effect between its steps, synchronous, inside an admitted phase:
       * against the commit-point resolution (before it: of the admitted effect), declared transition slots
       * following the release rules past the commit point. Before the commit point a delivery's release
       * policy applies too (D3-5); a refusal it caused stays the policy's. Returns the phase's time and its
       * current resolution.
       */
      const decideAgain = (): RecheckPhase => {
        const expected = state.resources ?? initial.resources;
        if (transitions && crossing.crossed) {
          const { now, current } = this.transitionRecheck(context, gate, refs, transitions, expected, state.reported, signal);
          return Object.freeze({ now, resources: current });
        }
        const guard = delivery && !crossing.crossed ? this.guard(delivery) : undefined;
        // A committed administrative stop must finish independently of delivery.
        const cancellation = crossing.crossed && operation.id === "test_run.admin_stop" ? undefined : signal;
        const phase = this.recheck(context, gate, refs, expected, cancellation, guard?.check);
        return Object.freeze({ now: phase.now, resources: phase.resources });
      };
      /** A refusal of `recheck()` or `decideNow()`, recognized by identity when a handler rethrows it. */
      const recheckRefusal = (error: unknown): OperationError => {
        const refusal = classifyBeforeCommit(cancellationOr(error, "not_started", signal));
        refusals.add(refusal);
        if (delivery && typeof error === "object" && error !== null && delivery.policy.has(error)) policyRefusals.add(refusal);
        return refusal;
      };
      const recheck = <T>(read?: (phase: RecheckPhase) => T): Promise<T | undefined> => {
        if (crossing.closed) return Promise.reject(closed());
        if (read !== undefined && typeof read !== "function") return Promise.reject(new OperationError("internal", "invalid_recheck_read"));
        const pending = admission.run((): T | undefined => {
          const phase = decideAgain();
          if (crossing.closed) throw closed();
          // D3-5: a synchronous read of what this fresh decision allowed, in the same admitted phase.
          return read ? synchronous(read(phase), "recheck_read_not_synchronous") : undefined;
        }, { signal }).catch((error: unknown) => { throw recheckRefusal(error); });
        pending.catch(() => undefined);
        return pending;
      };
      /**
       * `IdleEffectScope.decideNow` (D3-5): the same fresh decision, synchronously on the caller's stack, for
       * the caller's own synchronous admitted section immediately before an irreversible step. A new clock
       * sample every call; nothing awaits between it and the caller's step.
       */
      const decideNow = (): { readonly now: number } => {
        if (crossing.closed) throw closed();
        let phase: RecheckPhase;
        try { phase = decideAgain(); } catch (error) { throw recheckRefusal(error); }
        if (crossing.closed) throw closed();
        return Object.freeze({ now: phase.now });
      };
      /**
       * `ProviderCommitScope.commit`, on the provider's borrow: a fresh decision of the full recheck
       * and, for a delivery, a fresh release policy, then the commit point. A refusal is latched
       * (`crossing.refusal`) and rethrown by every later call; nothing retries it.
       */
      const providerCommit = (): void => {
        if (crossing.closed) throw closed();
        if (crossing.refusal) throw crossing.refusal;
        if (crossing.broken) throw crossing.broken;
        if (crossing.crossed) return;
        try {
          this.providerDecide(decision!, "commit", () => {
            if (crossing.closed) throw closed();
            const guard = delivery ? this.guard(delivery) : undefined;
            const fresh = this.recheck(context, gate, refs, initial.resources, signal, guard?.check);
            cross(fresh.resources);
          });
        } catch (error) {
          const refusal = classifyBeforeCommit(error);
          if (crossing.crossed) crossing.broken = refusal;
          else {
            crossing.refusal = refusal;
            crossing.refusalByPolicy = !!delivery && typeof error === "object" && error !== null && delivery.policy.has(error);
          }
          throw refusal;
        }
      };
      /**
       * `ProviderCommitScope.recheck`, on the provider's borrow at its transaction entry: a full
       * fresh authorization against the commit-point resolution, without the release policy or the
       * caller's signal. Before the commit point it is a misuse, latched like a refused commit.
       */
      const providerRecheck = (): void => {
        if (crossing.closed) throw closed();
        if (crossing.refusal) throw crossing.refusal;
        if (crossing.broken) throw crossing.broken;
        if (!crossing.crossed) {
          crossing.refusal = classifyBeforeCommit(new OperationError("internal", "recheck_before_commit"));
          throw crossing.refusal;
        }
        const expected = state.resources ?? initial.resources;
        try {
          this.providerDecide(decision!, "recheck", () => {
            if (crossing.closed) throw closed();
            if (transitions) this.transitionRecheck(context, gate, refs, transitions, expected, state.reported, undefined);
            else this.recheck(context, gate, refs, expected, undefined);
          });
        } catch (error) {
          crossing.broken = classifyBeforeCommit(error);
          throw crossing.broken;
        }
        crossing.rechecked = true;
      };
      try {
        await admission.run(async () => {
          /** The release policy of the admitted stretch now running; replaced after every re-admission. */
          let guard = delivery ? this.guard(delivery) : undefined;
          /** False while a provider handler runs outside admission, and for good once its re-admission failed. */
          let admitted = true;
          try {
            const phase = this.recheck(context, gate, refs, initial.resources, signal, guard?.check);
            // D3-3a: the wait's latched failure, only after this phase's fresh policy and decision passed; the effect never runs.
            if (waited.failure) throw waited.failure;
            state.resources = phase.resources;
            if (plan.commitPoint === "entry") cross(phase.resources);
            if (plan.mode === "admitted") {
              // Synchronous: `commit()` marks the point in this same admitted phase, after this phase's decision.
              const live: Liveness = { open: true };
              const base: EffectScope = { ...this.scope(phase, signal, live), transition };
              const admittedCommit = (): void => {
                if (crossing.closed) throw closed();
                if (crossing.crossed) return;
                if (attachment) {
                  // D3-2c: a latched refusal and a missing check before the commit point both keep the point uncrossed.
                  if (crossing.refusal) throw crossing.refusal;
                  if (!crossing.prechecked) {
                    crossing.refusal = classifyBeforeCommit(new OperationError("internal", "attachment_precheck_missing"));
                    throw crossing.refusal;
                  }
                }
                // D3-6. The store calls commit after validation, still outside
                // its transaction. Sample the live claim and grants again here.
                if (recheckAtCommit) recheckAdmitted();
                cross(phase.resources);
              };
              /**
               * Shared by the attachment hook and the configuration commit, synchronous inside this admitted phase. Before
               * the commit point: the full recheck with this stretch's release policy and the signal, latched as
               * `crossing.refusal`. Past it: the full recheck against the commit-point resolution without either,
               * latched as `crossing.broken`. Neither writes a record.
               */
              const recheckAdmitted = (): void => {
                if (!live.open) throw phaseClosed();
                if (crossing.closed) throw closed();
                if (crossing.refusal) throw crossing.refusal;
                if (crossing.broken) throw crossing.broken;
                if (!crossing.crossed) {
                  try { this.recheck(context, gate, refs, phase.resources, signal, guard?.check); } catch (error) {
                    const refusal = classifyBeforeCommit(error);
                    // A refusal of a delivery's release policy stays the policy's (returned, never written).
                    if (delivery && typeof error === "object" && error !== null && delivery.policy.has(error)) delivery.policy.add(refusal);
                    crossing.refusal = refusal;
                    throw refusal;
                  }
                  crossing.prechecked = true;
                  return;
                }
                const expected = state.resources ?? phase.resources;
                try {
                  if (transitions) this.transitionRecheck(context, gate, refs, transitions, expected, state.reported, undefined);
                  else this.recheck(context, gate, refs, expected, undefined);
                } catch (error) {
                  crossing.broken = classifyBeforeCommit(error);
                  throw crossing.broken;
                }
                crossing.rechecked = true;
              };
              const dispatch = DEFERRED_WORK_MUTATIONS.has(operation.id) ? this.workDispatch(context, gate, phase.resources, idempotencyKey) : undefined;
              const scope = plan.commitPoint === "declared"
                ? Object.freeze({ ...base, commit: admittedCommit, ...requestKey, ...(attachment ? { recheckAttachment: recheckAdmitted } : {}),
                  ...(dispatch ? { workDispatch: dispatch } : {}) })
                : Object.freeze(base);
              let value: unknown;
              try { value = plan.run(input, scope); } catch (error) { live.open = false; fail(error); return; }
              live.open = false;
              if (isThenable(value)) {
                // Its continuation may still act: the outcome is unknown whatever the commit point.
                absorb(value);
                crossing.closed = true;
                state.effect = "unknown";
                state.outcome = { ok: false, error: new OperationError("internal", "admitted_effect_not_synchronous", { effect: "unknown" }) };
                return;
              }
              settle(value as R);
              return;
            }
            if (plan.mode === "provider") {
              // Outside admission, like an idle effect: the provider borrows the connection itself, and its
              // hooks decide on that borrow. `authorizePrincipal` is closed from the start.
              const scope: ProviderCommitScope = Object.freeze({
                ...this.scope(phase, signal, { open: false }), transition, commit: providerCommit, recheck: providerRecheck,
              });
              const held: { refusal: { error: unknown } | null } = { refusal: null };
              admitted = false;
              await idleWithCompletion(admission, async () => {
                let value: R;
                try { value = (await plan.run(input, scope)) as R; } catch (error) {
                  // A refusal before the commit point is answered only after re-admission, below.
                  try { fail(error); } catch (refusal) { held.refusal = { error: refusal }; }
                  return;
                }
                settle(value);
              }, { deadlineMs: this.deadline });
              admitted = true;
              guard = delivery ? this.guard(delivery) : undefined;
              const refused = held.refusal;
              if (refused) {
                // Re-admitted: a fresh decision (a fresh policy for a delivery) before the handler's refusal is
                // answered. A caller now stale, hidden, ineligible or gone gets that fresh answer instead.
                let answer: unknown = refused.error;
                try { this.recheck(context, gate, refs, initial.resources, signal, guard?.check); } catch (error) { answer = error; }
                if (!delivery || !guard) throw answer;
                // A latched policy refusal of the commit stays the policy's: returned, never written.
                if (answer === refused.error && crossing.refusalByPolicy && typeof answer === "object" && answer !== null) delivery.policy.add(answer);
                refuseBeforeEffect(delivery, guard, answer);
              }
              return;
            }
            // Idle: `commit()` always re-enters admission and decides again before crossing. For a delivery
            // (D3-5, the lifecycle mutations) that decision applies a fresh release policy as well.
            const commit = (): Promise<void> => {
              if (crossing.closed) return Promise.reject(closed());
              if (crossing.crossed) return Promise.resolve();
              if (!crossing.pending) {
                const pending = admission.run(() => {
                  const policy = delivery ? this.guard(delivery) : undefined;
                  const fresh = this.recheck(context, gate, refs, initial.resources, signal, policy?.check);
                  if (crossing.closed) throw closed();
                  cross(fresh.resources);
                }, { signal }).catch((error: unknown) => {
                  crossing.refusal = classifyBeforeCommit(cancellationOr(error, "not_started", signal));
                  crossing.refusalByPolicy = !!delivery && typeof error === "object" && error !== null && delivery.policy.has(error);
                  throw crossing.refusal;
                });
                pending.catch(() => undefined);
                crossing.pending = pending;
              }
              return crossing.pending;
            };
            // An idle effect runs outside admission: `authorizePrincipal` is closed from the start.
            const base: IdleEffectScope = {
              ...this.scope(phase, signal, { open: false }), transition, recheck: recheck as IdleEffectScope["recheck"], decideNow,
            };
            const audit = operation.id === "test_run.admin_stop" ? { adminRequestId: idempotencyKey ?? randomUUID() } : {};
            const scope = plan.commitPoint === "declared" ? Object.freeze({ ...base, commit, ...audit, ...requestKey }) : Object.freeze(base);
            if (!delivery) {
              await idleWithCompletion(admission, async () => {
                let value: R;
                try { value = (await plan.run(input, scope)) as R; } catch (error) { fail(error); return; }
                settle(value);
              }, { deadlineMs: this.deadline });
              return;
            }
            // D3-5, a delivery of a lifecycle mutation: as a provider's handler, a refusal before the commit point
            // is answered only after re-admission, on a fresh policy and decision, with the lease released and the
            // reservation given back before the write. A refusal the release policy caused stays the policy's.
            const held: { refusal: { error: unknown; byPolicy: boolean } | null } = { refusal: null };
            admitted = false;
            await idleWithCompletion(admission, async () => {
              let value: R;
              try { value = (await plan.run(input, scope)) as R; } catch (error) {
                const byPolicy = crossing.refusal ? crossing.refusalByPolicy : typeof error === "object" && error !== null && policyRefusals.has(error);
                try { fail(error); } catch (refusal) { held.refusal = { error: refusal, byPolicy }; }
                return;
              }
              settle(value);
            }, { deadlineMs: this.deadline });
            admitted = true;
            guard = this.guard(delivery);
            const late = held.refusal;
            if (late) {
              let answer: unknown = late.error;
              try { this.recheck(context, gate, refs, initial.resources, signal, guard.check); } catch (error) { answer = error; }
              if (answer === late.error && late.byPolicy && typeof answer === "object" && answer !== null) delivery.policy.add(answer);
              refuseBeforeEffect(delivery, guard, answer);
            }
          } catch (error) {
            if (!delivery || !guard) throw error;
            // A delivery runs admitted, provider and (D3-5, the lifecycle mutations) idle effects. Outside their
            // handlers this is still an admitted stretch with its own guard; a failed re-admission writes nothing
            // and returns the refusal.
            if (state.effect === "not_started") {
              if (!admitted) throw error;
              refuseBeforeEffect(delivery, guard, error);
              return;
            }
            // Past the commit point without a settled outcome: an unknown outcome, completed and released like any other.
            if (!state.outcome) { crossing.closed = true; state.effect = "unknown"; state.outcome = { ok: false, error }; }
          }
        }, { signal });
      } catch (error) {
        // A refused re-admission after a settled effect does not hide its outcome.
        if (!state.outcome) throw error;
      }
      if (delivery?.outcome) return null;
      const settled = state.outcome;
      if (!settled) throw new OperationError("internal", "effect_not_settled");
      const effectResources = state.resources ?? initial.resources;
      /** The value the first release projects: the effect's result, or its normalized copy once retained. */
      let released: { value: R } | null = settled.ok ? { value: settled.value } : null;

      // 4. Mandatory completion of an effect that began, under reserved
      //    admission and without an authority check: finalization, the
      //    confirmation of declared transitions, then the lease release, then
      //    the idempotency record (decision R). A failed finalization or lease
      //    release records `unknown`, never `completed`. Each step is
      //    confirmed only when its synchronous callback returned normally; a
      //    thenable is a failed step (decision W). An unconfirmed transition
      //    or a failed receipt records `unknown` as well. Never checks a
      //    delivery's release policy: it completes when the caller is gone.
      const reservation = state.reservation;
      if (operation.finalize || reservation || (transitions && settled.ok)) {
        try {
          await this.complete(() => {
            let failed = false;
            try { synchronous(operation.finalize?.(input, settled, { resources: effectResources }), "finalize_not_synchronous"); } catch { failed = true; }
            // Confirmed while the lifecycle lease is still held, so the result read is the effect's own.
            if (transitions && settled.ok) state.confirmed = this.confirm(refs, transitions, effectResources, state.reported);
            if (!releaseLease()) failed = true;
            if (reservation) {
              // Decision Z: from here this callback owns the final write; `finally` never writes for this attempt.
              state.final = "unconfirmed";
              const write = (record: IdempotencyRecord) =>
                synchronous(reservation.store.put({ ...reservation.key }, record), "idempotency_store_not_synchronous");
              let retained: { value: unknown } | null = null;
              if (settled.ok && !failed && (!transitions || state.confirmed)) {
                // A secret-bearing operation retains only its receipt; a receipt that fails retains nothing.
                // An ordinary result is normalized once (decision V's domain, `-0` is `0`): the store keeps
                // and the first release projects the same copy, so a replay is equivalent to it.
                try {
                  if (secret) retained = { value: receiptValue(synchronous(secret.receipt(settled.value), "receipt_not_synchronous")) };
                  else { const normalized = serializeRelease(settled.value) as R; released = { value: normalized }; retained = { value: normalized }; }
                } catch { failed = true; }
              }
              try {
                write(retained ? finalRecord("completed", effectResources, retained.value, state.confirmed ?? undefined) : finalRecord("unknown", effectResources));
              } catch {
                // The write may have landed (a `completed` one included). Repaired at once, in this same admitted
                // callback, so no other admission can read a `completed` record in between. If this write fails too,
                // the record is left to the store adapter's obligations.
                failed = true;
                write(finalRecord("unknown", effectResources));
              }
              state.final = "written";
            }
            if (failed) throw new OperationError("unavailable", "finalization_unconfirmed", { effect: "cleanup_unconfirmed" });
          });
        } catch (error) {
          if (state.effect === "committed") state.effect = "cleanup_unconfirmed";
          if (state.final === "unconfirmed" && databaseUnavailable(error)) state.owed = "unknown";
        }
      }
      releaseLease();

      // 5. Release only after a fresh decision on current authority and resources. A delivery's
      //    `check` runs after revalidation; the same projection input serves its final phase.
      const releaseNow = (check?: (now: number) => void): P => {
        if (transitions) {
          const prepared = this.prepare(context, gate, check);
          if (settled.ok && state.confirmed && state.effect !== "cleanup_unconfirmed") {
            const release = this.transitionRelease(prepared, gate, refs, effectResources, state.confirmed);
            return releaseValue<P>(synchronous(operation.project(released!.value, release), "projection_not_synchronous"), operation.publicKeys);
          }
          // Nothing about the outcome reaches a caller who lost access to what the effect was authorized against.
          this.decided(prepared, gate.requirement, effectResources);
          if (state.effect === "cleanup_unconfirmed") throw new OperationError("unavailable", "finalization_unconfirmed", { effect: state.effect });
          if (!settled.ok) throw settled.error;
          throw new OperationError("conflict", "transition_unconfirmed", { effect: "committed" });
        }
        const phase = this.admit(context, gate, refs, check);
        if (!sameResolution(effectResources, phase.resources)) throw new OperationError("conflict", "resource_changed");
        if (state.effect === "cleanup_unconfirmed") throw new OperationError("unavailable", "finalization_unconfirmed", { effect: state.effect });
        if (!settled.ok) throw settled.error;
        // D1c-1: a coordination operation's own confirmation, under this phase's fresh authority, immediately
        // before the fresh projection (every release phase, a staged one included; never a receipt's replay).
        const trust = gate.coordination;
        if (trust) synchronous(Reflect.apply(trust.confirm, trust, [phase.authority, released!.value, phase.now]), "confirmation_not_synchronous");
        return releaseValue<P>(synchronous(operation.project(released!.value, phase.release), "projection_not_synchronous"), operation.publicKeys);
      };
      if (!delivery) {
        const value = await admission.run(() => releaseNow(), { reserved: true });
        return { ok: true, value, replayed: false };
      }
      const staging = await admission.run((): { value: P } | null => {
        const guard = this.guard(delivery);
        let value: P;
        try { value = releaseNow(guard.check); } catch (error) {
          delivery.outcome = this.refuseIn(delivery, guard, error, state.effect);
          return null;
        }
        if (!delivery.stage) { delivery.outcome = this.deliver(delivery, delivery.commit, value, state.effect); return null; }
        return { value };
      }, { reserved: true });
      if (staging) await this.staged(delivery, staging.value, state.effect, guard => releaseNow(guard.check));
      return null;
    } catch (error) {
      return { ok: false, error: failure(error, state.effect, signal) };
    } finally {
      releaseLease();
      const reservation = state.reservation;
      // Only for attempts whose completion callback never ran: once it ran, it alone wrote (or failed to write) the final record.
      // A delivery's refusing callback that already gave the reservation back is never repeated here.
      if (reservation && state.final === "pending" && !state.givenBack) {
        try {
          if (state.effect === "not_started") {
            // An attempt that never crossed its commit point gives its reservation back, so a retry runs fresh.
            await this.complete(() => { synchronous(reservation.store.release({ ...reservation.key }, reservation.attempt), "idempotency_store_not_synchronous"); });
          } else {
            // The effect may have begun but its final state was never written: never leave a replayable record.
            const resources = state.resources;
            if (resources) {
              await this.complete(() => { synchronous(reservation.store.put({ ...reservation.key }, finalRecord("unknown", resources)), "idempotency_store_not_synchronous"); });
            }
          }
        } catch (error) {
          // The record stays as it was (`reserved` or `started`). After a storage fault the next use of the key settles it;
          // otherwise later requests see `request_in_progress` until the adapter clears it.
          if (databaseUnavailable(error)) state.owed = state.effect === "not_started" ? "release" : "unknown";
        }
      }
      // Last of all: from here nothing of this attempt runs any more.
      if (reservation && state.owed) this.owe(reservation.attempt, state.owed);
    }
  }

  /**
   * Releases a mutation inside admission (D2b-1). Success and every refusal
   * are written synchronously inside the admitted phase that established them:
   * `refuse(error)` in phase 1 (decision, reservation, an existing record,
   * capacity), in phase 3 (the final check, a changed resolution, a typed
   * refusal before the commit point) and in step 5 (an outcome after the
   * effect, a fresh denial); a refusal found before any admission (input,
   * key, store, the definition) in one admitted phase that first revalidates
   * the context and applies the release policy. A fresh owned attempt refused
   * before its commit point gets its reservation back in the refusing phase,
   * before the refusal is written. A request has at most one delivery attempt:
   * a `commit` or `refuse` that throws or returns a thenable is
   * `commit_failed`, terminal and never followed by another write. Only the
   * release policy's refusals, a refused admission whose callback never ran
   * and a failed `stage` are returned as `refused` without a write.
   *
   * Only an admitted or a provider effect without `acquire` is accepted, and
   * (D3-3a, D3-4, D3-6) an admitted effect with a declared commit point and
   * `acquire` of an ID in `ACQUIRING_MUTATIONS`; anything else is `internal`/`invalid_operation`
   * before any reservation. Such an `acquire` runs once, after a fresh owned
   * reservation and never for a replay, outside admission; its wait ends at
   * an abort (`request_cancelled`, returned), and a lease that arrives later
   * is released at once. Its rejection or an invalid lease is answered only in
   * phase 3, after that phase's fresh policy and decision on an unchanged
   * resolution, which answer instead when they refuse; the effect never runs.
   * The validated lease is held through the effect, finalization and the
   * confirmation of transitions, and released exactly once on every path,
   * before the reservation is given back and a refusal is written. A
   * provider effect's handler runs outside admission: its `commit()` applies a
   * fresh release policy on the borrow, and a refusal before its commit point
   * is written only after re-admission, in a reserved phase that takes a fresh
   * policy and decision first and gives the reservation back before the write;
   * when that re-admission fails nothing is written and the refusal is
   * returned. With `stage`, a
   * success (or replay) is projected, staged once outside admission and
   * written only inside a final reserved admission that repeats the release
   * decisions on the captured projection input, reads no record and compares
   * the canonical DTO.
   */
  async mutationRelease<P extends object>(operation: AnyOperation, context: AuthenticationContext, raw: unknown,
    options: MutationReleaseOptions<P>): Promise<MutationReleaseResult> {
    let delivery: MutationDelivery<P>;
    let idempotencyKey: string | undefined, commit: unknown, stage: unknown, unsupported: unknown;
    try {
      // Capture the call's policy and callbacks once, before the first admission.
      const signal = options.signal;
      const { eligible, connected, refuse, deadline } = options;
      ({ commit, stage, idempotencyKey } = options);
      unsupported = (options as { expectedCanonical?: unknown }).expectedCanonical !== undefined || (options as { refusal?: unknown }).refusal !== undefined;
      // Without a usable refusal callback or policy nothing can be written: returned locally.
      if (typeof eligible !== "function" || typeof connected !== "function" || typeof refuse !== "function" || !Number.isFinite(deadline)) {
        throw new OperationError("invalid_request", "invalid_input");
      }
      delivery = {
        receiver: options, commit: commit as (value: P) => void, refuse, stage: undefined, deadline, signal,
        check: releaseCheck(options, eligible, connected, deadline, signal), policy: new WeakSet(), attempted: false, outcome: null,
      };
    } catch (error) {
      return { status: "refused", error: failure(error, "not_started", undefined) };
    }
    let planned: MutationPlan<unknown>;
    const mutation = operation as MutationOperation<unknown, unknown, P>;
    try {
      if (typeof commit !== "function" || (stage !== undefined && typeof stage !== "function") || unsupported) throw new OperationError("invalid_request", "invalid_input");
      if (stage !== undefined) delivery.stage = stage as (value: P) => Promise<void>;
      if (operation.kind !== "mutation") throw new OperationError("internal", "invalid_operation");
      // The listener exclusion before the input is parsed, as in `run()`.
      if (!this.registeredFor(mutation, context)) throw notRegistered();
      if (!this.presentationFits(mutation, context)) throw purposeMismatch();
      planned = this.mutationPlan(mutation, raw, idempotencyKey, true);
    } catch (error) {
      return this.earlyRefusal(delivery, context, operation, error);
    }
    const result = await this.execute(mutation, context, planned, { signal: delivery.signal, idempotencyKey }, delivery);
    if (delivery.outcome) return delivery.outcome;
    // Only a path that never reached an admitted callback (a refused admission, the abort check between phases).
    if (result && !result.ok) return { status: "refused", error: result.error };
    return { status: "refused", error: failure(new OperationError("internal", "unexpected_failure"), "not_started", undefined) };
  }

  /**
   * A refusal found before any admission (decision 2): one admitted phase
   * revalidates the context and the listener and applies the release policy,
   * then writes the refusal, or the revalidation's own answer instead. Never
   * throws.
   */
  private async earlyRefusal<P>(delivery: MutationDelivery<P>, context: AuthenticationContext, operation: unknown, error: unknown): Promise<MutationReleaseResult> {
    let excluded: unknown;
    // An unreadable exclusion fails closed: the operation is registered nowhere.
    try { excluded = (operation as { excludedListeners?: unknown }).excludedListeners; } catch { excluded = null; }
    // The trusted purpose of a genuine coordination definition, by identity: its early refusals revalidate
    // with it like every other phase, and anything else revalidates as an ordinary operation.
    const purpose = purposeOf(operation);
    try {
      await this.runtime.admission.run(() => {
        const guard = this.guard(delivery);
        let answer: unknown = error;
        try {
          const { authority } = currentAuthorityWithCredential(context, purpose);
          if (!listenerAllowed({ excludedListeners: excluded as readonly ListenerKind[] | undefined }, authority.listener)) throw notRegistered();
          guard.check(this.policyClock());
        } catch (thrown) { answer = thrown; }
        delivery.outcome = this.refuseIn(delivery, guard, answer, "not_started");
      }, { signal: delivery.signal });
    } catch (thrown) {
      if (!delivery.outcome) delivery.outcome = { status: "refused", error: failure(thrown, "not_started", delivery.signal) };
    }
    return delivery.outcome ?? { status: "refused", error: failure(new OperationError("internal", "unexpected_failure"), "not_started", undefined) };
  }

  /**
   * The runtime clock as a delivery's release policy reads it. A throw, or a
   * thenable (absorbed, so its rejection is never unhandled), gives no answer:
   * `NaN`, which the guard treats as an expired deadline. Never throws.
   */
  private policyClock(): number {
    let now: unknown;
    try { now = this.runtime.now(); } catch { return Number.NaN; }
    if (isThenable(now)) { absorb(now); return Number.NaN; }
    return typeof now === "number" ? now : Number.NaN;
  }

  /**
   * The release policy of one admitted phase of a delivery; a refusal it
   * throws is recognized by identity. A clock answer that is not a finite
   * number is an expired deadline: the policy is applied at the deadline
   * itself, so eligibility is still checked first and `release_timed_out`
   * follows, never an operation error of the clock.
   */
  private guard<P>(delivery: MutationDelivery<P>): PhaseGuard {
    const guard: PhaseGuard = {
      passed: false,
      check: (now: number) => {
        const time = typeof now === "number" && Number.isFinite(now) ? now : delivery.deadline;
        try { delivery.check(time); } catch (error) {
          if (typeof error === "object" && error !== null) delivery.policy.add(error);
          throw error;
        }
        guard.passed = true;
      },
    };
    return guard;
  }

  /**
   * The deadline check immediately before the write, then the one delivery
   * attempt. Must run inside an admitted phase. Never throws. The attempt flag
   * is set before the callback runs; a throw or thenable is `commit_failed`,
   * classified with this invocation's effect state.
   */
  private deliver<P, T>(delivery: MutationDelivery<P>, write: (value: T) => void, value: T, effect: EffectState): MutationReleaseResult {
    const failed = (): MutationReleaseResult => ({ status: "commit_failed", error: failure(new OperationError("internal", "release_commit_failed"), effect, undefined) });
    if (delivery.attempted) return failed();
    const now = this.policyClock();
    if (!Number.isFinite(now) || now >= delivery.deadline) {
      return { status: "refused", error: failure(new OperationError("unavailable", "release_timed_out", { retry: "retry" }), effect, undefined) };
    }
    delivery.attempted = true;
    try {
      synchronous(Reflect.apply(write, delivery.receiver, [value]), "release_commit_failed");
      return { status: "committed" };
    } catch {
      // The write may have partially happened. Never retried, never followed by another envelope.
      return failed();
    }
  }

  /**
   * Writes a refusal established in this admitted phase. A refusal of the
   * release policy is only returned. Otherwise the policy is applied first when
   * this phase has not passed it yet (a revalidation, or a clock read of
   * `prepare`, that threw before it), then the deadline, then `refuse`. The
   * retry reads the clock through `policyClock`, so a clock still broken is
   * the policy's `release_timed_out`. Never throws.
   */
  private refuseIn<P>(delivery: MutationDelivery<P>, guard: PhaseGuard, error: unknown, effect: EffectState): MutationReleaseResult {
    const returned = (thrown: unknown): MutationReleaseResult => ({ status: "refused", error: failure(thrown, effect, delivery.signal) });
    if (typeof error === "object" && error !== null && delivery.policy.has(error)) return returned(error);
    if (!guard.passed) {
      try { guard.check(this.policyClock()); } catch (thrown) { return returned(thrown); }
    }
    return this.deliver(delivery, delivery.refuse, failure(error, effect, delivery.signal), effect);
  }

  /**
   * Buffered success (decision 5): the canonical DTO is captured, `stage` is
   * awaited once outside admission, and a final reserved admission repeats the
   * release decisions through `again` (no store lookup, no side effect),
   * compares the canonical DTO, checks the deadline and writes synchronously.
   * A final denial or a changed value is refused directly, once. A rejected
   * stage is `internal`/`release_stage_failed`, a cancellation during staging
   * `request_cancelled`, both classified with `effect` and returned. An abort
   * ends the wait even while `stage` is pending: no final phase follows, and a
   * late settlement of that `stage` admits and writes nothing. A signal
   * already aborted when staging begins means `stage` is never called. Called
   * from inside an admitted operation, an abort also refuses the caller's
   * re-admission at once instead of waiting for it (amendment C7); the caller
   * then returns unadmitted. The deadline does not interrupt a pending
   * `stage`; the final phase checks it. Never throws.
   */
  private async staged<P>(delivery: MutationDelivery<P>, value: P, effect: EffectState, again: (guard: PhaseGuard) => P): Promise<void> {
    const { admission } = this.runtime;
    const stageFailed = (): MutationReleaseResult => ({ status: "refused", error: failure(new OperationError("internal", "release_stage_failed"), effect, undefined) });
    let expected: string;
    try { expected = canonicalJson(value); } catch { delivery.outcome = stageFailed(); return; }
    const stage = delivery.stage!;
    const signal = delivery.signal;
    const cancelledNow = (): MutationReleaseResult => ({ status: "refused", error: failure(cancelled(), effect, undefined) });
    // Aborted since the phase that decided to stage: `stage` is never called, inside admission or not.
    if (signal?.aborted) { delivery.outcome = cancelledNow(); return; }
    let rejected = false, abandoned = false;
    try {
      await admission.idle(async () => {
        // Called once. With a signal, the wait ends at the abort even while `stage` is still pending:
        // its late settlement is absorbed (`untilAbort`) and reaches nothing below.
        let pending: Promise<unknown>;
        try { pending = Promise.resolve(Reflect.apply(stage, delivery.receiver, [value])); } catch (error) { pending = Promise.reject(error); }
        if (!signal) { await pending; return; }
        if (await untilAbort(pending, signal) === null) abandoned = true;
        // The signal also bounds the re-admission of a caller inside admission (amendment C7).
      }, { signal });
    } catch { rejected = true; }
    if (abandoned || signal?.aborted) { delivery.outcome = cancelledNow(); return; }
    if (rejected) { delivery.outcome = stageFailed(); return; }
    try {
      await admission.run(() => {
        const guard = this.guard(delivery);
        let fresh: P;
        try {
          fresh = again(guard);
          if (canonicalJson(fresh) !== expected) throw new OperationError("conflict", "release_payload_changed");
        } catch (error) {
          delivery.outcome = this.refuseIn(delivery, guard, error, effect);
          return;
        }
        delivery.outcome = this.deliver(delivery, delivery.commit, fresh, effect);
      }, { reserved: true });
    } catch (error) {
      if (!delivery.outcome) delivery.outcome = { status: "refused", error: failure(error, effect, delivery.signal) };
    }
  }

  /** Reserved admission, retried only while refused before the operation ran. */
  private async complete(operation: () => void): Promise<void> {
    const deadline = Date.now() + this.deadline;
    for (let delay = 10; ; delay = Math.min(delay * 2, 500)) {
      let ran = false;
      try {
        await this.runtime.admission.run(() => { ran = true; operation(); }, { reserved: true });
        return;
      } catch (error) {
        if (ran || !admissionFailureOf(error)?.retryable || Date.now() + delay > deadline) throw error;
      }
      await new Promise<void>(resolve => { const timer = setTimeout(resolve, delay); timer.unref?.(); });
    }
  }

  /** Disposes a stream source at most once, bounded; failures go to the observer. Never rejects. */
  private disposer(operationId: string, iterator: AsyncIterator<unknown>): () => Promise<boolean> {
    const disposeTimeoutMs = this.runtime.disposeTimeoutMs ?? 1_000;
    const report = (kind: "rejected" | "timed_out") => {
      try {
        const returned: unknown = this.runtime.observer.streamDisposalFailed(Object.freeze({ operationId, kind }));
        if (isThenable(returned)) absorb(returned);
      } catch { /* an observer cannot change the stream */ }
    };
    let disposal: Promise<boolean> | null = null;
    return () => {
      disposal ??= new Promise<boolean>(resolve => {
        let settled = false;
        const finish = (ok: boolean, kind?: "rejected" | "timed_out") => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (kind) report(kind);
          resolve(ok);
        };
        const timer = setTimeout(() => finish(false, "timed_out"), disposeTimeoutMs);
        timer.unref?.();
        let pending: Promise<unknown>;
        try {
          const close = iterator.return;
          pending = typeof close === "function" ? Promise.resolve(close.call(iterator)) : Promise.resolve();
        } catch (error) { pending = Promise.reject(error); }
        pending.then(() => finish(true), () => finish(false, "rejected"));
      });
      return disposal;
    };
  }

  /**
   * Opens a stream after an admitted decision. Each event is awaited outside
   * admission, then authorized and projected in its own admitted phase.
   *
   * Protocol (decision T):
   * - A failure of construction, of `next()`, a malformed iterator result
   *   (not an object, a throwing `done` or `value`, a non-boolean `done`) and a
   *   projection or serialization failure are source failures: the source is
   *   disposed once and the stream ends with one sanitized error item.
   * - A denial ends the stream with one error item and disposes the source.
   * - Abort of `signal` or the consumer's `return()` settles a pending read at
   *   once, ends the stream with `done`, and disposes the source exactly once;
   *   `return()` always resolves `{ done: true }`. No event is projected or
   *   yielded after abort, `return()` or a denial.
   * - A source that finishes by itself (`done: true`) is not disposed.
   * - Disposal is awaited at most `disposeTimeoutMs`. Every disposal failure
   *   or timeout is reported to `observer.streamDisposalFailed`. It never
   *   replaces or follows a denial, and adds nothing after the consumer ended
   *   the stream; otherwise the stream already ends with its one error item.
   * - `throw()` is not provided; transports handle abandonment (see the docs).
   * - A wait (`operation.wait`) is a stream of at most one released event:
   *   at most `maxWaiters` are open per operation ID (another is
   *   `busy`/`too_many_waiters` before admission); it ends with `done` and no
   *   event after `timeoutMs(input)`, and ends right after its one event;
   *   either way the source is disposed as when the consumer ends it.
   * - An operation excluded from the context's listener is
   *   `not_found`/`operation_not_registered` before its input is parsed.
   */
  async stream<I, E, P extends object>(operation: StreamOperation<I, E, P>, context: AuthenticationContext, raw: unknown, options: RunOptions = {}): Promise<{ ok: true; events: AsyncIterableIterator<StreamItem<P>> } | { ok: false; error: PublicOperationError }> {
    const opening = await this.openStream(operation, context, raw, options, {});
    return opening.ok ? { ok: true, events: opening.opened.events } : { ok: false, error: failure(opening.error, null, options.signal) };
  }

  /**
   * The shared core of `stream` and `waitRelease`: the protocol `stream`
   * documents. `hooks.check` is a release policy applied in the opening phase
   * and in every event's phase (`waitRelease`); `stream` passes none. With
   * `hooks.holdSlot` the waiter slot outlives the stream until the caller
   * frees it (`releaseSlot`, once). A refusal comes back as thrown, with the
   * opening's references when its input parsed, so the caller can tell a
   * release policy's refusal by identity and take a fresh decision without
   * opening the source again. `hooks.deliver` (`streamRelease`) receives each
   * released event inside the admitted phase that decided it; a throw ends the
   * stream like a denial. With `hooks.turns` an event waits for its turn there
   * before it asks for admission.
   */
  private async openStream<I, E, P extends object>(operation: StreamOperation<I, E, P>, context: AuthenticationContext, raw: unknown,
    options: RunOptions, hooks: { check?: (now: number) => void; holdSlot?: boolean; deliver?: (event: P) => void; turns?: Turnstile }): Promise<StreamOpening<I, P>> {
    const { admission } = this.runtime;
    const { signal } = options;
    const { check, holdSlot, deliver, turns } = hooks;
    const operationId = typeof operation.id === "string" ? operation.id : "unknown";
    const created: { iterator: AsyncIterator<E> | null } = { iterator: null };
    let opened: { input: I; refs: Readonly<Record<string, ResourceRef>>; phase: Phase; iterator: AsyncIterator<E> };
    let references: Readonly<Record<string, ResourceRef>> | null = null;
    const gate = gateOf(operation);
    // A waiter slot, held from before admission until the stream ends (or, with `holdSlot`, until the caller frees it); released exactly once.
    const waiter = { held: false, timeoutMs: 0 };
    const releaseWaiter = () => {
      if (!waiter.held) return;
      waiter.held = false;
      const count = (this.#waiters.get(operationId) ?? 1) - 1;
      if (count > 0) this.#waiters.set(operationId, count); else this.#waiters.delete(operationId);
    };
    try {
      if (!this.registeredFor(operation, context)) throw notRegistered();
      if (!this.presentationFits(operation, context)) throw purposeMismatch();
      this.idempotency(false, options.idempotencyKey);
      const wait: unknown = operation.wait;
      const input = this.parse(operation.parse, raw);
      if (wait !== undefined) {
        const { maxWaiters, timeoutMs } = (typeof wait === "object" && wait !== null ? wait : {}) as Record<string, unknown>;
        if (!Number.isSafeInteger(maxWaiters) || (maxWaiters as number) < 1 || typeof timeoutMs !== "function") throw new OperationError("internal", "invalid_operation");
        const timeout: unknown = synchronous((timeoutMs as (input: I) => number).call(wait, input), "wait_not_synchronous");
        if (!Number.isSafeInteger(timeout) || (timeout as number) < 1 || (timeout as number) > MAX_WAIT_TIMEOUT_MS) throw new OperationError("invalid_request", "invalid_wait_timeout");
        const count = this.#waiters.get(operationId) ?? 0;
        if (count >= (maxWaiters as number)) throw new OperationError("busy", "too_many_waiters", { retry: "retry" });
        this.#waiters.set(operationId, count + 1);
        waiter.held = true;
        waiter.timeoutMs = timeout as number;
      }
      const refs = this.references(operation, input);
      references = refs;
      opened = await admission.run(() => {
        const phase = this.admit(context, gate, refs, check);
        const live: Liveness = { open: true };
        let opening: AsyncIterable<E>;
        try { opening = operation.open(input, this.scope(phase, signal, live)); } finally { live.open = false; }
        const source = synchronous(opening, "invalid_stream");
        const iterator: unknown = source[Symbol.asyncIterator]();
        if (typeof iterator !== "object" || iterator === null) throw new OperationError("internal", "invalid_stream");
        // An iterator is never itself a thenable; one that is cannot be told apart from an unfinished step.
        if (isThenable(iterator)) { absorb(iterator); throw new OperationError("internal", "invalid_stream"); }
        created.iterator = iterator as AsyncIterator<E>;
        if (typeof (iterator as AsyncIterator<E>).next !== "function") throw new OperationError("internal", "invalid_stream");
        return { input, refs, phase, iterator: iterator as AsyncIterator<E> };
      }, { signal });
    } catch (error) {
      releaseWaiter();
      // A source created before the failure is still disposed, once.
      if (created.iterator) await this.disposer(operationId, created.iterator)();
      return { ok: false, error, gate, refs: references };
    }
    const { iterator, refs } = opened;
    const dispose = this.disposer(operationId, iterator);
    if (signal?.aborted) {
      releaseWaiter();
      await dispose();
      return { ok: false, error: cancelled(), gate, refs };
    }

    const stop = new AbortController();
    const done = (): IteratorResult<StreamItem<P>> => ({ done: true, value: undefined });
    const state: { end: StreamEnd } = { end: { kind: "open" } };
    let finished = false;
    let disposing: Promise<boolean> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    /** Ends the stream once; the first cause is the one recorded. */
    const close = (end: StreamEnd) => {
      if (!finished) state.end = end;
      finished = true;
      stop.abort();
      signal?.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
      if (!holdSlot) releaseWaiter();
    };
    /** Ended by the consumer (`return()`), by abort of the request signal or by a wait's timeout: `done`, and disposal failures only reach the observer. */
    const endByConsumer = async (end: StreamEnd = { kind: "ended" }): Promise<IteratorResult<StreamItem<P>>> => {
      close(end);
      disposing = dispose();
      await disposing;
      return done();
    };
    /** Ended by a denial or a source failure: one sanitized error item, after disposal. */
    const endWith = async (error: unknown): Promise<IteratorResult<StreamItem<P>>> => {
      const item: StreamItem<P> = { error: failure(error, null, undefined) };
      close({ kind: "failed", error });
      disposing = dispose();
      await disposing;
      return { done: false, value: item };
    };
    const onAbort = () => { if (!finished) void endByConsumer(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    if (waiter.held) {
      // The wait's deadline ends it like the consumer would: `done`, no event, the source disposed.
      timer = setTimeout(() => { if (!finished) void endByConsumer({ kind: "timeout" }); }, waiter.timeoutMs);
      timer.unref?.();
    }
    const invalidStream = () => new OperationError("internal", "invalid_stream");

    const step = async (): Promise<IteratorResult<StreamItem<P>>> => {
      for (;;) {
        if (finished) return done();
        if (signal?.aborted) return endByConsumer();
        let result: unknown;
        try {
          const read = await untilAbort(admission.idle(() => Promise.resolve().then(() => iterator.next())), stop.signal);
          // Ended meanwhile by the consumer or by abort: disposal is already under way there.
          if (!read || finished) return done();
          result = read.value;
        } catch (error) {
          if (finished) return done();
          return endWith(error);
        }
        let isDone: unknown, value: unknown;
        try {
          if (typeof result !== "object" || result === null) throw invalidStream();
          isDone = (result as { done?: unknown }).done;
          value = (result as { value?: unknown }).value;
          if (isDone !== undefined && typeof isDone !== "boolean") throw invalidStream();
        } catch (error) {
          return endWith(error);
        }
        if (isDone === true) {
          // The source finished by itself: nothing to dispose.
          close({ kind: "finished" });
          return done();
        }
        let item: P | null;
        try {
          const release = () => admission.run(() => {
            if (finished) return null;
            const phase = this.admit(context, gate, refs, check);
            if (!sameResolution(opened.phase.resources, phase.resources)) throw new OperationError("conflict", "resource_changed");
            const projected = synchronous(operation.projectEvent(value as E, phase.release), "projection_not_synchronous");
            const released = projected === null ? null : releaseValue<P>(projected, operation.publicKeys);
            if (released !== null) deliver?.(released);
            return released;
          }, { signal: stop.signal });
          item = await (turns ? turns.run(release, stop.signal) : release());
        } catch (error) {
          if (finished) return done();
          return endWith(error);
        }
        if (finished) return done();
        if (item !== null) {
          if (operation.wait !== undefined) {
            // A wait delivers at most one event: it ends here and its source is disposed.
            close({ kind: "event" });
            disposing = dispose();
          }
          return { done: false, value: { event: item } };
        }
      }
    };

    /** The consumer's `return()`: always `done`, after the one disposal (none for a source that finished by itself). */
    const finish = async (): Promise<IteratorResult<StreamItem<P>>> => {
      if (!finished) return endByConsumer();
      if (disposing) await disposing;
      return done();
    };
    let queue: Promise<unknown> = Promise.resolve();
    const events: AsyncIterableIterator<StreamItem<P>> = {
      next: () => {
        const result = queue.then(step, step);
        queue = result.catch(() => undefined);
        return result;
      },
      return: finish,
      [Symbol.asyncIterator]() { return this; },
    };
    return { ok: true, opened: { input: opened.input, gate, refs, resources: opened.phase.resources, events, state, finish, releaseSlot: releaseWaiter } };
  }

  /**
   * Releases a bounded one-event stream that defines `wait.answer` (D3-3c) as
   * one response inside admission, as `queryRelease` releases a query. Any
   * other operation is `internal`/`invalid_operation`; `expectedCanonical`
   * and a buffered `refusal` are `invalid_request`/`invalid_input`.
   *
   * The wait runs through the shared stream core once: the same waiter slot
   * (taken before admission, held until this call returns), opening phase,
   * events, timeout and disposal as `stream`, with the request's release
   * policy checked in the opening phase and in every event's phase. No
   * admission is held while the source is awaited. When the wait's event
   * arrives, its timeout passes or its source ends by itself, the source is
   * disposed (`return()`, once) and a fresh admitted phase decides again on
   * the opening's resolution, with the release policy, and calls
   * `wait.answer(input, scope)` for the fresh public result (a timeout
   * included), checked against `publicKeys`; `commit` writes it in that phase.
   * With `stage`, that phase's value is staged once outside admission, and a
   * last admitted phase computes the answer again and refuses a different
   * canonical value (`conflict`/`release_payload_changed`) before it commits.
   * An abort of `signal` is `unavailable`/`request_cancelled`, never a timeout.
   *
   * Refusals: one of the final phases is written there by `refuse` (after a
   * staged value too; the staged value is then dropped). A refusal found
   * before them (input, slot, opening, a denial or source failure on an
   * event) is written by `refuse` in one fresh admitted phase that first
   * takes a fresh decision (on the opening's resolution once the stream is
   * open); the source is never opened again. Without `refuse`, and for the
   * release policy, a refused admission, invalid options and a failed
   * `stage`, the refusal is only returned. At most one write per call.
   */
  async waitRelease<P extends object>(operation: AnyOperation, context: AuthenticationContext, raw: unknown,
    options: ReadReleaseOptions<P> & { stage?(value: P): Promise<void> }): Promise<ReadReleaseResult> {
    const { signal } = options;
    let opened: OpenedStream<unknown, P> | undefined;
    try {
      const wait: unknown = operation.kind === "stream" ? operation.wait : undefined;
      const answer: unknown = typeof wait === "object" && wait !== null ? (wait as { answer?: unknown }).answer : undefined;
      if (typeof answer !== "function") throw new OperationError("internal", "invalid_operation");
      const respondWith = answer as (input: unknown, scope: PhaseScope) => unknown;
      // Capture the call's policy and writes before waiting for admission.
      const { eligible, connected, commit, refuse, stage, idempotencyKey } = options;
      const deadline = options.deadline;
      if (typeof eligible !== "function" || typeof connected !== "function" || typeof commit !== "function"
        || !Number.isFinite(deadline) || (stage !== undefined && typeof stage !== "function") || (refuse !== undefined && typeof refuse !== "function")
        || options.expectedCanonical !== undefined || options.refusal !== undefined) {
        throw new OperationError("invalid_request", "invalid_input");
      }
      const active = readDelivery(options, eligible, connected, deadline, signal, refuse);
      const stream = operation as StreamOperation<unknown, unknown, P>;
      const opening = await this.openStream(stream, context, raw, { signal, idempotencyKey }, { check: active.check, holdSlot: true });
      if (!opening.ok) {
        const { error, gate, refs } = opening;
        // The input (refs unknown): the authority, listener and policy checks only, as for a read's input refusal.
        return await this.waitRefusal(active, error, () => {
          if (refs) this.admit(context, gate, refs, active.check); else this.revalidate(context, gate, active.check);
          throw error;
        });
      }
      opened = opening.opened;
      const session = opened;
      // One item at most: the wait's event, a denial or source failure, or the end (timeout, the source's own, abort).
      await session.events.next();
      await session.finish();
      const end = session.state.end;
      if (signal?.aborted || end.kind === "ended" || end.kind === "open") return { status: "refused", error: failure(cancelled(), null, signal) };
      /** A fresh decision on the opening's resolution with the release policy first, then the fresh answer. Must run inside admission. */
      const respond = (): P => {
        const phase = this.recheck(context, session.gate, session.refs, session.resources, signal, active.check);
        const live: Liveness = { open: true };
        let answered: unknown;
        try { answered = Reflect.apply(respondWith, wait, [session.input, this.scope(phase, signal, live)]); } finally { live.open = false; }
        return releaseValue<P>(synchronous(answered, "answer_not_synchronous"), stream.publicKeys);
      };
      if (end.kind === "failed") {
        const error = end.error;
        return await this.waitRefusal(active, error, () => {
          this.recheck(context, session.gate, session.refs, session.resources, signal, active.check);
          throw error;
        });
      }
      const { admission } = this.runtime;
      let expected: string | undefined;
      if (stage) {
        const staged = await admission.run((): ReadReleaseResult | { value: P } => {
          try { return { value: respond() }; } catch (error) { return this.refuseRead(active, error); }
        }, { signal });
        if (!("value" in staged)) return staged;
        // A caller who left during that phase: no envelope is prepared.
        if (signal?.aborted) throw cancelled();
        expected = canonicalJson(staged.value);
        await admission.idle(async () => { await Reflect.apply(stage, options, [staged.value]); });
        if (signal?.aborted) throw cancelled();
      }
      return await admission.run((): ReadReleaseResult => {
        let value: P;
        try {
          value = respond();
          if (expected !== undefined && canonicalJson(value) !== expected) throw new OperationError("conflict", "release_payload_changed");
        } catch (error) {
          return this.refuseRead(active, error);
        }
        return this.commitRelease(options, commit, value, active);
      }, { signal });
    } catch (error) {
      // Invalid options or operation, a refused admission, a failed `stage`, a late commit: returned, never written.
      return { status: "refused", error: failure(error, null, signal) };
    } finally {
      // Already disposed on every ordinary path; `finish` is idempotent and never rejects.
      if (opened) {
        await opened.finish();
        opened.releaseSlot();
      }
    }
  }

  /**
   * Releases a long-lived stream (D3-8b), one that defines no `wait`: every
   * event is decided, projected and written by `commit` in one synchronous
   * admitted phase, so no revocation commits between the decision and the
   * write. The stream runs through the shared core: no admission is held while
   * the source is awaited, and the source is disposed exactly once, whatever
   * ends the stream. An event the projection withholds writes nothing.
   *
   * One change reaches every open stream at once. The runner's streams take
   * their events' phases one after another, so together they never hold more
   * than one ticket of the admission queue and cannot fill it for ordinary
   * requests. A stream that waits for its turn still ends at once on abort.
   *
   * The release policy (`eligible`, `connected`, `signal`) is checked first in
   * the opening phase and in every event's phase; `deadline` bounds only the
   * time until the first event. A refusal before the first event is written by
   * `refuse` in a fresh admitted phase, or returned, exactly as for a wait's
   * opening. After the first event nothing but events is ever written, and a
   * denial ends the stream in silence. Resolves once the stream ended and its
   * source was disposed; never rejects.
   */
  async streamRelease<P extends object>(operation: AnyOperation, context: AuthenticationContext, raw: unknown,
    options: StreamReleaseOptions<P>): Promise<StreamReleaseResult> {
    const { signal } = options;
    const delivery: { state: "opening" | "open" | "stalled" | "failed" } = { state: "opening" };
    try {
      if (operation.kind !== "stream" || operation.wait !== undefined) throw new OperationError("internal", "invalid_operation");
      // Capture the call's policy and writes before waiting for admission.
      const { eligible, connected, deadline, commit, refuse, idempotencyKey } = options;
      if (typeof eligible !== "function" || typeof connected !== "function" || typeof commit !== "function"
        || !Number.isFinite(deadline) || (refuse !== undefined && typeof refuse !== "function")) {
        throw new OperationError("invalid_request", "invalid_input");
      }
      const active = readDelivery(options, eligible, connected, deadline, signal, refuse);
      const live = releaseCheck(options, eligible, connected, Number.POSITIVE_INFINITY, signal);
      const check = (now: number) => { (delivery.state === "opening" ? active.check : live)(now); };
      const deliver = (event: P) => {
        let flowing: unknown;
        try { flowing = synchronous(Reflect.apply(commit, options, [event]), "release_commit_failed"); } catch {
          // Part of the event may be written: nothing follows it, and the thrown value goes nowhere.
          delivery.state = "failed";
          throw new OperationError("internal", "release_commit_failed");
        }
        delivery.state = flowing === true ? "open" : "stalled";
        if (delivery.state === "stalled") throw new OperationError("unavailable", "stream_stalled", { retry: "retry" });
      };
      const opening = await this.openStream(operation as StreamOperation<unknown, unknown, P>, context, raw, { signal, idempotencyKey }, { check, deliver, turns: this.#eventTurns });
      if (!opening.ok) {
        const { error, gate, refs } = opening;
        return await this.waitRefusal(active, error, () => {
          if (refs) this.admit(context, gate, refs, active.check); else this.revalidate(context, gate, active.check);
          throw error;
        });
      }
      const { opened } = opening;
      // Every event was already written in its own phase; an error item or `done` is the end.
      for (;;) {
        const item = await opened.events.next();
        if (item.done || "error" in item.value) break;
      }
      await opened.finish();
      const end = opened.state.end;
      if (delivery.state === "failed") return { status: "commit_failed", error: failure(new OperationError("internal", "release_commit_failed"), null, undefined) };
      if (delivery.state !== "opening") {
        return { status: "ended", error: end.kind === "failed" && delivery.state === "open" ? failure(end.error, null, signal) : null };
      }
      if (signal?.aborted) throw cancelled();
      const error = end.kind === "failed" ? end.error : new OperationError("unavailable", "stream_closed", { retry: "retry" });
      return await this.waitRefusal(active, error, () => {
        this.recheck(context, opened.gate, opened.refs, opened.resources, signal, active.check);
        throw error;
      });
    } catch (error) {
      return { status: "refused", error: failure(error, null, signal) };
    }
  }

  /**
   * A refusal of a wait found before its final phases, as thrown. Returned as
   * it is without `refuse`, for this call's release policy (by identity) and
   * for a refused admission; `request_cancelled` for a caller who left;
   * otherwise written by `freshRefusal`, whose fresh phase runs `reproduce`
   * (a fresh decision, then the same refusal). Never throws.
   */
  private async waitRefusal(delivery: ReadDelivery, error: unknown, reproduce: () => void): Promise<ReadReleaseResult> {
    const { signal } = delivery;
    if (!delivery.refuse || !operationRefusal(delivery, error)) return { status: "refused", error: failure(error, null, signal) };
    if (signal?.aborted) return { status: "refused", error: failure(cancelled(), null, signal) };
    return this.freshRefusal(delivery, failure(error, null, signal), reproduce);
  }
}
