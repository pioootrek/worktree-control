import { authenticationModes, listenerKinds, type AccountId, type AuthenticationMode, type ListenerKind } from "@/shared/contracts/operations";
import { pathActorKind, resolveAcceptance, type AcceptedPath, type PresentedCredentials } from "./acceptance";
import { copySession, sameSession, type CoordinationSessionRef } from "./coordination-binding";
import {
  beginCoordination, claimCoordinationIssuer, coordinationOption, parseCoordinationPresentation,
  type CoordinationKind, type CoordinationPresentation, type CoordinationStore,
} from "./coordination-authority";
import type { Actor, CredentialIdentity, CurrentAuthority, ProviderEvidence } from "./authority-types";
import { databaseUnavailable } from "@/server/database-admission";
import { classify, OperationError } from "./errors";
import { absorb, holds, isThenable } from "./synchronous";

// Shared type definitions live in `authority-types.ts`, so this module and
// `coordination-authority.ts` do not import each other; re-exported here under
// their existing names.
export type { Actor, CredentialIdentity, CurrentAuthority, ProviderEvidence } from "./authority-types";

export type { CoordinationBinding, CoordinationSessionRef, CredentialBindingPath } from "./coordination-binding";

export interface VerifiedCredential {
  identity: CredentialIdentity;
  actor: Actor;
  evidence: ProviderEvidence | null;
  coordinationSession: CoordinationSessionRef | null;
}

/**
 * Port to the credential stores. Implementations never substitute another
 * credential or actor. Whatever they return is copied before use, so an
 * implementation that keeps, mutates or shares the returned objects cannot
 * change a context's baseline.
 */
export interface CredentialVerifier {
  /** Checks a presented secret for an accepted path. `null` when invalid; throws only what `databaseUnavailable` names. */
  verify(path: AcceptedPath, secret: string | null): VerifiedCredential | null;
  /** Current state of a previously verified credential. `null` when revoked, rotated, expired or unknown; throws as `verify`. */
  current(identity: CredentialIdentity): VerifiedCredential | null;
}

/** Type-level brand only. There is no runtime symbol: membership is checked against a module-private registry. */
declare const mintedBrand: unique symbol;

/**
 * Opaque, server-owned authentication of one request. Only a listener or
 * offline boundary of this module can mint it. Consumers accept a context only
 * when it is registered in this module's private registry (`currentAuthority`);
 * an object of the same shape, a copy or a proxy is `unauthenticated`. It is
 * never serialized: `toJSON` throws.
 */
export interface AuthenticationContext {
  readonly mode: AuthenticationMode;
  readonly listener: ListenerKind;
  /** Re-reads the original credential. Throws `unauthenticated`; never falls back. */
  revalidate(): CurrentAuthority;
  readonly [mintedBrand]: true;
}

const unauthenticated = (reason: string) => new OperationError("unauthenticated", reason);

/**
 * Module-private identity of every `listener_closed` a listener boundary's
 * revalidation threw because its listener no longer serves. An equal error
 * made anywhere else (an operation, a port, a caller) is never in it.
 */
const listenerClosures = new WeakSet<object>();
function listenerClosed(): OperationError {
  const error = unauthenticated("listener_closed");
  listenerClosures.add(error);
  return error;
}

/**
 * Whether `error` is the very refusal a listener boundary's revalidation threw
 * for its closed listener: by identity, never by its fields. Never throws.
 */
export function isListenerClosure(error: unknown): boolean {
  return typeof error === "object" && error !== null && listenerClosures.has(error);
}

/** Module-private registry of minted contexts and their revalidation closures. Never exported. */
type Revalidate = (purpose?: "unclaimed_work") => CurrentAuthority;
const minted = new WeakMap<object, Revalidate>();
/**
 * Module-private baseline credential of each minted context (`null` for the
 * operator, which presents none). Fixed at mint: revalidation fails unless the
 * verifier still answers this exact identity and generation.
 */
const credentials = new WeakMap<object, CredentialRef | null>();
/** Listener of each minted context, for listener-level checks before input is parsed. */
const listeners = new WeakMap<object, ListenerKind>();
/**
 * Coordination presentation of each context minted with one. A context
 * without an entry presented none. `open` and `close` contexts are dedicated
 * to their purpose; `active` serves ordinary work and renewal.
 */
const presentations = new WeakMap<object, CoordinationKind>();
/** The only writer of the coordination facts registry, claimed while this module loads. */
const issueCoordinationFacts = claimCoordinationIssuer();

/**
 * The trusted purpose of a coordination operation, set by the runner from
 * the operation's identity, never from a request.
 */
export type CoordinationPurpose = "open" | "renew" | "close";

/**
 * Whether a context's presentation fits a purpose: without a purpose (an
 * ordinary operation) only a context without a presentation or with an
 * `active` one; `open` needs an `open` presentation, `renew` an `active` one
 * and `close` a `close` one. Anything else fits nothing.
 */
function fitsPurpose(kind: CoordinationKind | undefined, purpose: unknown): boolean {
  if (purpose === undefined) return kind === undefined || kind === "active";
  if (purpose === "open") return kind === "open";
  if (purpose === "renew") return kind === "active";
  if (purpose === "close") return kind === "close";
  return false;
}

/**
 * Pre-parse guard for the runner: whether a minted context's presentation
 * fits `purpose`, from private metadata alone, without revalidation. A value
 * not minted here answers `true` and is refused by revalidation, as
 * `mintedListener` defers. Every revalidation enforces the purpose again.
 */
export function matchesCoordinationPurpose(context: unknown, purpose?: CoordinationPurpose): boolean {
  if (typeof context !== "object" || context === null || !minted.has(context)) return true;
  return fitsPurpose(presentations.get(context), purpose);
}

/** The credential a context was minted from: identity and generation, never the secret. */
export interface CredentialRef { readonly credentialId: string; readonly generation: number }

/**
 * Current authority plus the credential it was minted from, in one
 * revalidation. Throws exactly as `currentAuthority`. Used by decisions that
 * bind to the original credential (`intent_origin`). With a `purpose` (a
 * coordination operation), the context must carry the matching presentation;
 * without one it must carry none or an `active` one.
 */
export function currentAuthorityWithCredential(context: unknown, purpose?: CoordinationPurpose): { authority: CurrentAuthority; credential: CredentialRef | null } {
  const authority = revalidated(context, purpose);
  const credential = credentials.get(context as object) ?? null;
  return { authority, credential: credential ? Object.freeze({ credentialId: credential.credentialId, generation: credential.generation }) : null };
}

/** Listener of a minted context without revalidating it; `null` for anything not minted here. */
export function mintedListener(context: unknown): ListenerKind | null {
  return typeof context === "object" && context !== null ? listeners.get(context) ?? null : null;
}

/**
 * The only way a consumer of this module obtains authority from a context.
 * Anything not minted here (including a structurally identical object) is
 * `unauthenticated`; the object's own `revalidate` is never called. A context
 * dedicated to `coordination.open` or `coordination.close` is refused here:
 * only its own operation, through `currentAuthorityWithCredential` with that
 * purpose, can use it.
 */
export function currentAuthority(context: unknown): CurrentAuthority {
  return revalidated(context, undefined);
}

/**
 * Already accepted work with no claim does not depend on continued
 * coordination activity. Re-read the same credential, listener and policy,
 * without authority to exercise any session predicate. Never mint a context.
 * @internal
 */
export function unclaimedRequester(context: AuthenticationContext): CurrentAuthority {
  const current = minted.get(context);
  if (!current || !fitsPurpose(presentations.get(context), undefined)) throw unauthenticated("unrecognized_context");
  return current("unclaimed_work");
}

function revalidated(context: unknown, purpose: unknown): CurrentAuthority {
  const current = typeof context === "object" && context !== null ? minted.get(context) : undefined;
  if (!current) throw unauthenticated("unrecognized_context");
  if (!fitsPurpose(presentations.get(context as object), purpose)) throw unauthenticated("coordination_purpose_mismatch");
  return current();
}

/** Whether a value is a context minted by this module. */
export function isMintedContext(value: unknown): value is AuthenticationContext {
  return typeof value === "object" && value !== null && minted.has(value);
}

class MintedAuthenticationContext {
  readonly mode: AuthenticationMode;
  readonly listener: ListenerKind;
  constructor(mode: AuthenticationMode, listener: ListenerKind) {
    this.mode = mode;
    this.listener = listener;
  }
  revalidate(): CurrentAuthority { return currentAuthority(this); }
  toJSON(): never { throw new TypeError("An authentication context is never released."); }
}
Object.freeze(MintedAuthenticationContext.prototype);

function mint(mode: AuthenticationMode, listener: ListenerKind, current: Revalidate, credential: CredentialRef | null = null,
  presentation?: CoordinationKind): AuthenticationContext {
  const context = Object.freeze(new MintedAuthenticationContext(mode, listener));
  minted.set(context, current);
  credentials.set(context, credential ? Object.freeze({ credentialId: credential.credentialId, generation: credential.generation }) : null);
  listeners.set(context, listener);
  if (presentation !== undefined) presentations.set(context, presentation);
  return context as unknown as AuthenticationContext;
}

// Copies read every field once and keep only known fields, so getters, extra
// properties and later mutation of the verifier's objects cannot reach the baseline.
const isString = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isGeneration = (value: unknown): value is number => Number.isSafeInteger(value);

function copyActor(value: unknown): Actor | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  const kind = source.kind;
  if (kind === "installation") return Object.freeze({ kind });
  if (kind === "operator") {
    const via = source.via;
    return via === "unix" || via === "offline" ? Object.freeze({ kind, via }) : null;
  }
  if (kind === "human" || kind === "agent") {
    const accountId = source.accountId;
    return isString(accountId) ? Object.freeze({ kind, accountId: accountId as AccountId }) : null;
  }
  return null;
}

function copyEvidence(value: unknown): ProviderEvidence | null | undefined {
  if (value === null) return null;
  if (typeof value !== "object" || value === undefined) return undefined;
  const authenticatedAt = (value as Record<string, unknown>).authenticatedAt;
  return typeof authenticatedAt === "number" && Number.isFinite(authenticatedAt) ? Object.freeze({ authenticatedAt }) : undefined;
}

function copyIdentity(value: unknown): CredentialIdentity | null {
  if (typeof value !== "object" || value === null) return null;
  const source = value as Record<string, unknown>;
  const path = source.path, credentialId = source.credentialId, generation = source.generation;
  if (typeof path !== "string" || !(path in pathActorKind) || !isString(credentialId) || !isGeneration(generation)) return null;
  return Object.freeze({ path: path as AcceptedPath, credentialId, generation });
}

interface Verified { identity: CredentialIdentity; actor: Actor; evidence: ProviderEvidence | null; session: CoordinationSessionRef | null }

/**
 * One verifier call and the copy of its answer. A throw, from the verifier or
 * from a getter on what it returned, is no answer: `null`, and the thrown
 * value goes nowhere. One exception: a database that cannot answer says
 * nothing about the credential, so the call is refused as `unavailable` (or
 * `busy`), never as an invalid credential, and nothing is granted.
 */
function ask(path: AcceptedPath, call: () => VerifiedCredential | null): Verified | null {
  try { return copyVerification(path, call()); } catch (error) {
    if (databaseUnavailable(error)) throw classify(error, null);
    return null;
  }
}

/**
 * The mint-time verification of a presented credential on `path`, in a scope
 * of its own: the presented secret and the verifier call that reads it live
 * only here, so no closure a minted context keeps (its `current`) shares a
 * scope with them. The context keeps the verified copy alone and revalidates
 * through `verifier.current`, which never receives a secret.
 */
function verifyPresented(verifier: CredentialVerifier, path: AcceptedPath, presented: PresentedCredentials): Verified | null {
  const secret = path === "provider_session" ? presented.providerSession?.secret ?? null
    : path === "anonymous_installation" ? null : presented.bearers[0]?.secret ?? null;
  return ask(path, () => verifier.verify(path, secret));
}

/** Copies and validates one verifier answer for `path`. `null` when anything is malformed or does not fit the path. */
function copyVerification(path: AcceptedPath, value: VerifiedCredential | null): Verified | null {
  // A verifier is synchronous (decision W): a thenable answer is no answer, and its rejection is absorbed.
  if (isThenable(value)) { absorb(value); return null; }
  if (typeof value !== "object" || value === null) return null;
  const source = value as unknown as Record<string, unknown>;
  const identity = copyIdentity(source.identity);
  const actor = copyActor(source.actor);
  const evidence = copyEvidence(source.evidence);
  const session = copySession(source.coordinationSession);
  if (!identity || !actor || evidence === undefined || session === undefined) return null;
  if (identity.path !== path || actor.kind !== pathActorKind[path]) return null;
  if (path !== "provider_session" && evidence !== null) return null;
  // A verified credential's session is bound to exactly this credential: its path, ID and generation.
  // A local-operator binding never comes from a credential verifier.
  if (session && !boundTo(session, identity)) return null;
  return { identity, actor, evidence, session };
}

function sameActor(left: Actor, right: Actor): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "operator" && right.kind === "operator") return left.via === right.via;
  if ((left.kind === "human" || left.kind === "agent") && (right.kind === "human" || right.kind === "agent")) return left.accountId === right.accountId;
  return true;
}

function sameIdentity(left: CredentialIdentity, right: CredentialIdentity): boolean {
  return left.path === right.path && left.credentialId === right.credentialId && left.generation === right.generation;
}

function boundTo(session: CoordinationSessionRef, identity: CredentialIdentity): boolean {
  const binding = session.binding;
  return binding.kind === "credential" && binding.path === identity.path
    && binding.credentialId === identity.credentialId && binding.generation === identity.generation;
}

function authority(actor: Actor, mode: AuthenticationMode, listener: ListenerKind, evidence: ProviderEvidence | null, session: CoordinationSessionRef | null): CurrentAuthority {
  // Fresh frozen copies on every call: a caller mutating or retaining one result affects nothing else.
  const coordinationSession = copySession(session);
  if (coordinationSession === undefined) throw unauthenticated("coordination_session_changed");
  return Object.freeze({
    actor: copyActor(actor)!, mode, listener,
    evidence: evidence ? Object.freeze({ authenticatedAt: evidence.authenticatedAt }) : null,
    coordinationSession,
  });
}

export interface ListenerBoundary {
  readonly mode: AuthenticationMode;
  readonly listener: Exclude<ListenerKind, "offline">;
  /**
   * Throws `unauthenticated` for a rejected combination or an invalid
   * credential. A `presentation` is additional evidence checked against the
   * coordination store; without one, minting is unchanged.
   */
  mint(presented: PresentedCredentials, presentation?: CoordinationPresentation): AuthenticationContext;
}

/**
 * Bootstrap creates one boundary per listener with the mode active at start.
 * `open()` reports whether this listener is still serving (a closed unix
 * listener must not keep operator authority alive). Only a synchronous `true`
 * means open; anything else, a promise included, is closed (decision W).
 * `coordination` configures session presentations; a boundary without it,
 * and the worker listener's in any case, refuses every presentation.
 */
export function createListenerBoundary(options: {
  mode: AuthenticationMode;
  listener: Exclude<ListenerKind, "offline">;
  verifier: CredentialVerifier;
  open: () => boolean;
  coordination?: { store: CoordinationStore; now: () => number };
}): ListenerBoundary {
  const { mode, listener, verifier, open } = options;
  if (!(authenticationModes as readonly string[]).includes(mode) || !(listenerKinds as readonly string[]).includes(listener) || listener === ("offline" as string)) {
    throw new TypeError("Invalid listener boundary.");
  }
  const coordination = coordinationOption(options.coordination);

  /**
   * A context minted with a coordination presentation. The credential is
   * verified exactly as without one and is never replaced by the session; a
   * verifier answer that already carries a session conflicts with the
   * presentation. Every phase, the first one at mint included, checks the
   * listener, the credential (or the live unix boundary), the live policy and
   * the stored row against the mint baseline.
   */
  const mintPresented = (presented: PresentedCredentials, presentation: unknown): AuthenticationContext => {
    if (!coordination) throw unauthenticated("coordination_unavailable");
    if (listener === "worker") throw unauthenticated("coordination_listener_excluded");
    const acceptance = resolveAcceptance(mode, listener, presented);
    if (!acceptance.accepted) throw unauthenticated(acceptance.reason);
    const { path } = acceptance;
    const parsed = parseCoordinationPresentation(presentation, presentedSecrets(presented));
    if (path === "operator_unix") {
      const actor: Actor = { kind: "operator", via: "unix" };
      const admission = beginCoordination(coordination, parsed, { mode, listener, actor, identity: null });
      const current: Revalidate = purpose => {
        if (!holds(open())) throw listenerClosed();
        if (purpose === "unclaimed_work") {
          admission.checkPolicy();
          return authority(actor, mode, listener, null, null);
        }
        const { session, facts } = admission.phase();
        const result = authority(actor, mode, listener, null, session);
        issueCoordinationFacts(result, facts);
        return result;
      };
      current();
      return mint(mode, listener, current, null, admission.kind);
    }
    if (path === "operator_offline") throw unauthenticated("coordination_listener_excluded");
    const baseline = verifyPresented(verifier, path, presented);
    if (!baseline) throw unauthenticated("invalid_credential");
    if (baseline.session !== null) throw unauthenticated("coordination_session_conflict");
    const admission = beginCoordination(coordination, parsed, { mode, listener, actor: baseline.actor, identity: baseline.identity });
    const current: Revalidate = purpose => {
      if (!holds(open())) throw listenerClosed();
      const now = ask(path, () => verifier.current({ ...baseline.identity }));
      if (!now || !sameIdentity(baseline.identity, now.identity) || !sameActor(baseline.actor, now.actor)) {
        throw unauthenticated("credential_no_longer_valid");
      }
      if (now.session !== null) throw unauthenticated("coordination_session_changed");
      if (purpose === "unclaimed_work") {
        admission.checkPolicy();
        return authority(baseline.actor, mode, listener, now.evidence, null);
      }
      const { session, facts } = admission.phase();
      const result = authority(baseline.actor, mode, listener, now.evidence, session);
      issueCoordinationFacts(result, facts);
      return result;
    };
    current();
    return mint(mode, listener, current, baseline.identity, admission.kind);
  };

  return Object.freeze({
    mode, listener,
    mint(presented: PresentedCredentials, presentation?: CoordinationPresentation): AuthenticationContext {
      if (presentation !== undefined) return mintPresented(presented, presentation);
      const acceptance = resolveAcceptance(mode, listener, presented);
      if (!acceptance.accepted) throw unauthenticated(acceptance.reason);
      const { path } = acceptance;
      if (path === "operator_unix") {
        const current = (): CurrentAuthority => {
          if (!holds(open())) throw listenerClosed();
          return authority({ kind: "operator", via: "unix" }, mode, listener, null, null);
        };
        current();
        return mint(mode, listener, current);
      }
      // The baseline is a deep, frozen copy taken once at mint.
      const baseline = verifyPresented(verifier, path, presented);
      if (!baseline) throw unauthenticated("invalid_credential");
      const current: Revalidate = purpose => {
        if (!holds(open())) throw listenerClosed();
        // The verifier receives its own copy of the identity, never the baseline object.
        const now = ask(path, () => verifier.current({ ...baseline.identity }));
        if (!now || !sameIdentity(baseline.identity, now.identity) || !sameActor(baseline.actor, now.actor)) {
          throw unauthenticated("credential_no_longer_valid");
        }
        if (purpose === "unclaimed_work") return authority(baseline.actor, mode, listener, now.evidence, null);
        if (!sameSession(baseline.session, now.session)) throw unauthenticated("coordination_session_changed");
        return authority(baseline.actor, mode, listener, now.evidence, now.session);
      };
      return mint(mode, listener, current, baseline.identity);
    },
  });
}

/**
 * Every secret a request presented beside a coordination presentation, read
 * once; an unreadable value counts as a coordination secret, so it fails as
 * duplicate evidence.
 */
function presentedSecrets(presented: PresentedCredentials): readonly unknown[] {
  try {
    const secrets: unknown[] = presented.bearers.map(bearer => bearer.secret);
    if (presented.providerSession) secrets.push(presented.providerSession.secret);
    return secrets;
  } catch {
    return ["wcs_"];
  }
}

/** An offline CLI invocation: operator authority only while the exclusive lock is held. Never presents a coordination session. */
export function mintOfflineContext(options: { mode: AuthenticationMode; lockHeld: () => boolean }): AuthenticationContext {
  const { mode, lockHeld } = options;
  const none: PresentedCredentials = { bearers: [], providerSession: null, legacySecret: false, browserHeaders: false };
  // Only a synchronous `true` means the lock is held; a promise is not (decision W).
  const acceptance = resolveAcceptance(mode, "offline", none, holds(lockHeld()));
  if (!acceptance.accepted) throw unauthenticated(acceptance.reason);
  const current = (): CurrentAuthority => {
    if (!holds(lockHeld())) throw unauthenticated("offline_lock_not_held");
    return authority({ kind: "operator", via: "offline" }, mode, "offline", null, null);
  };
  return mint(mode, "offline", current);
}

export function isFullAuthority(actor: Actor): boolean {
  return actor.kind === "installation" || actor.kind === "operator";
}
