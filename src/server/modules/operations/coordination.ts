import { createHash } from "node:crypto";
import type {
  CoordinationCloseResult, CoordinationOpenReceipt, CoordinationRenewResult,
} from "@/shared/contracts/operations";
import type { Actor, CurrentAuthority } from "./authentication-context";
import {
  coordinationFacts, createCoordinationSecret,
  type CoordinationFacts, type CoordinationKind, type CoordinationRow, type CoordinationStore,
} from "./coordination-authority";
import { copyBinding, sameBinding, type CoordinationBinding } from "./coordination-binding";
import { OperationError, portFailure } from "./errors";
import { claimCoordinationBranding, type AdmittedCommitScope, type CoordinationTrust, type EffectScope, type MutationOperation, type Receipt } from "./operation";
import { canonicalJson, pick } from "./release";
import { authenticated, type OperationRequirement } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * Coordination session operations (D1c-1): `coordination.open`,
 * `coordination.renew` and `coordination.close` (contract "Coordination
 * authority", dispositions 3.1 and 4.3). Mounted since D1c-2 on the API and
 * unix operations paths and as MCP protocol (initialize, a bound ping and
 * DELETE), never as an MCP tool.
 *
 * Each is an admitted mutation that requires `authenticated` alone, takes
 * exactly `{}`, names no resource and is never on the worker or offline
 * listener. The listener presents the session separately; the runner
 * revalidates every phase with the operation's trusted purpose, so each phase's
 * fresh authority carries the coordination facts of that phase (the store, the
 * original binding, the live installation and policy generation and, for
 * `active` and `close`, the stored row as that phase read it). No payload,
 * receipt or error carries the secret or names an owner.
 *
 * - `open`: a fresh session for the verified actor and binding. A new ID and
 *   secret (`wcs_<id>_<64 hex>`), whose SHA-256 alone is stored, generation 1,
 *   first-use deadline 120 s after the phase clock. Capacity is checked before
 *   the declared commit point; the store re-checks it atomically. Secret-bearing:
 *   the receipt is `{ sessionId }`, the first release `{ sessionId, secret,
 *   expiresAt }` once, a keyed replay the receipt alone, even after expiry.
 *   The runner binds a keyed request's fingerprint to the verified admission
 *   facts. A lost or refused first release burns that attempt: a new key opens
 *   a new session.
 * - `renew`: an `active` presentation; the binding, the identity and the
 *   deadlines are checked again before the declared commit point; the store
 *   extends the deadline within the first-use and absolute limits. No key.
 * - `close`: a `close` presentation of the exact live row or of its retained
 *   close receipt; commits at entry, after the phase's revalidation. A repeat
 *   close returns the original terminal result. No key.
 *
 * Before every fresh release (never a replay) the runner calls this module's
 * synchronous confirmation under that phase's authority: the exact new live
 * row with its binding and verifier before the secret is released, the
 * unchanged identity of a still-live renewed session, the exact original
 * close receipt.
 *
 * A phase clock (the runner's, sampled after the boundary's own) that
 * observes the authenticated, matching row at or past its deadline (an
 * unclosed row's expiry, a close receipt's retention) removes that exact row
 * through `CoordinationStore.expire` before refusing, as the boundary does: an
 * observed expiry stays final however the clock moves afterwards. A reversed
 * clock, a mismatched row, a still-valid read and any other failure write
 * nothing.
 */

/** Deadline of a never-used session, from its creation. */
const FIRST_USE_MS = 120_000;
/** Absolute lifetime from creation: no stored time plus it may pass the safe integer range. */
const LIFETIME_MS = 28_800_000;

const FIELDS = Object.freeze([
  "id", "generation", "verifier", "installationId", "mode", "policyGeneration", "listener", "actorKind", "accountId", "path",
  "credentialId", "credentialGeneration", "createdAt", "firstUsedAt", "lastActivityAt", "expiresAt", "closedAt", "retainUntil",
] as const);
/** Fields fixed when a row is created. */
const IDENTITY = Object.freeze([
  "id", "generation", "verifier", "installationId", "mode", "policyGeneration", "listener", "actorKind", "accountId", "path",
  "credentialId", "credentialGeneration", "createdAt",
] as const);
const NUMERIC: ReadonlySet<string> = new Set(["generation", "policyGeneration", "credentialGeneration", "createdAt", "firstUsedAt",
  "lastActivityAt", "expiresAt", "closedAt", "retainUntil"]);
/** Each credential path with the only actor kind it carries. */
const PATH_ACTORS: Readonly<Record<string, Actor["kind"]>> = Object.freeze({
  anonymous_installation: "installation", installation_token: "installation", provider_session: "human", agent_token: "agent",
});
/** A new session ID: `randomUUID`'s lowercase version-4 form. */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const SECRET_LENGTH = 105;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const invalid = (reason: string) => new OperationError("invalid_request", reason);
const corrupt = (reason: string) => new OperationError("internal", reason);
const purposeMismatch = () => new OperationError("unauthenticated", "coordination_purpose_mismatch");
const sessionChanged = () => new OperationError("unauthenticated", "coordination_session_changed");
const sessionNotLive = () => new OperationError("unauthenticated", "coordination_session_not_live");
/** A fresh release whose stored session no longer confirms the effect's result. Carries nothing about the session. */
const unconfirmed = () => new OperationError("conflict", "coordination_release_unconfirmed");

/** Data value of an own property, never an accessor and never anything inherited. */
function own(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A synchronous store answer before the commit point; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

/**
 * A store write past the commit point. A throw passes through unchanged (the
 * runner reports it as an unknown outcome); a thenable is absorbed and is
 * `internal`/`coordination_write_not_synchronous`, never a success.
 */
function written<T>(value: T, nothing: boolean): T {
  if (isThenable(value)) { absorb(value); throw corrupt("coordination_write_not_synchronous"); }
  if (nothing && value !== undefined) throw corrupt("coordination_write_not_synchronous");
  return value;
}

/**
 * A detached, frozen copy of a row: exactly its eighteen fields as own data
 * values of their column types; `undefined` otherwise. The store's grammar and
 * deadline coherence are its own; this module compares rows by value.
 */
function rowCopy(value: unknown): Readonly<CoordinationRow> | undefined {
  try {
    if (typeof value !== "object" || value === null) return undefined;
    const row: Record<string, unknown> = {};
    for (const field of FIELDS) {
      const item = own(value, field);
      const valid = item === null || (NUMERIC.has(field) ? Number.isSafeInteger(item) : typeof item === "string");
      if (!valid) return undefined;
      row[field] = item;
    }
    return Object.freeze(row) as unknown as Readonly<CoordinationRow>;
  } catch {
    return undefined;
  }
}
const sameRow = (left: Readonly<CoordinationRow>, right: Readonly<CoordinationRow>) => FIELDS.every(field => left[field] === right[field]);
const sameIdentity = (left: Readonly<CoordinationRow>, right: Readonly<CoordinationRow>) => IDENTITY.every(field => left[field] === right[field]);

/** The latest time a row records; a phase clock earlier than it is a reversal, as the boundary and the store treat it. */
const latest = (row: Readonly<CoordinationRow>) => Math.max(row.createdAt, row.firstUsedAt ?? 0, row.lastActivityAt ?? 0, row.closedAt ?? 0);

/** The deadline that ends a row: an unclosed row's expiry, a close receipt's retention (`null` when missing). */
const deadline = (row: Readonly<CoordinationRow>) => row.closedAt === null ? row.expiresAt : row.retainUntil;

/** Whether `now` observes `row` at or past its deadline; never under a reversed clock. */
function elapsed(row: Readonly<CoordinationRow>, now: number): boolean {
  const end = deadline(row);
  return now >= latest(row) && end !== null && now >= end;
}

/**
 * Removes an authenticated row, matched under this phase's authority, that
 * `now` observes at or past its deadline. Only a synchronous `undefined` is a
 * cleanup; a throw, a thenable or any answer is
 * `internal`/`coordination_expire_failed`. Callers refuse in every case: the
 * renew and close effects pass that failure through, while the final confirmations
 * (open, renew, close) wrap it, like every other confirmation failure, as
 * `conflict`/`coordination_release_unconfirmed`.
 */
function expire(store: CoordinationStore, row: Readonly<CoordinationRow>, now: number): void {
  if (port(() => store.expire({ ...row }, now), "coordination_expire_failed") !== undefined) throw corrupt("coordination_expire_failed");
}

const accountOf = (actor: Actor): string | null => actor.kind === "human" || actor.kind === "agent" ? actor.accountId : null;

/** The binding a row records, rebuilt from its columns; `undefined` when they form none. */
function rowBinding(row: Readonly<CoordinationRow>): CoordinationBinding | undefined {
  if (row.path === "operator_unix") {
    return copyBinding({ kind: "local_operator", installationId: row.installationId, actor: "operator", via: "unix", mode: row.mode,
      policyGeneration: row.policyGeneration });
  }
  return copyBinding({ kind: "credential", path: row.path, credentialId: row.credentialId, generation: row.credentialGeneration });
}

/**
 * Whether a stored row was issued under exactly this phase's authority and
 * facts: installation, policy generation, mode, listener, actor and the
 * complete binding.
 */
function issued(row: Readonly<CoordinationRow>, authority: CurrentAuthority, facts: CoordinationFacts): boolean {
  if (row.installationId !== facts.installationId || row.policyGeneration !== facts.policyGeneration) return false;
  if (row.mode !== authority.mode || row.listener !== authority.listener) return false;
  if (row.actorKind !== authority.actor.kind || row.accountId !== accountOf(authority.actor)) return false;
  const binding = rowBinding(row);
  return binding !== undefined && sameBinding(binding, facts.binding);
}

/** The facts of this phase's authority, of exactly the presentation `kind` the operation's purpose requires. */
function factsOf(authority: CurrentAuthority, kind: CoordinationKind): CoordinationFacts {
  const facts = coordinationFacts(authority);
  if (facts.kind !== kind) throw purposeMismatch();
  return facts;
}

/** The phase clock as a stored time: a safe non-negative integer whose lifetime stays safe. */
function phaseClock(now: unknown): number {
  if (!Number.isSafeInteger(now) || (now as number) < 0 || (now as number) + LIFETIME_MS > Number.MAX_SAFE_INTEGER) throw corrupt("invalid_phase_clock");
  return now as number;
}

/** A stored time as the canonical instant a release carries. */
function instant(time: unknown, reason: string): string {
  let at: unknown;
  try { at = Number.isSafeInteger(time) ? new Date(time as number).toISOString() : undefined; } catch { at = undefined; }
  if (typeof at !== "string" || !INSTANT.test(at)) throw corrupt(reason);
  return at;
}

const verifierOf = (secret: string) => createHash("sha256").update(secret, "utf8").digest("hex");
const secretOf = (id: string, secret: unknown): secret is string =>
  typeof secret === "string" && secret.length === SECRET_LENGTH && secret.startsWith(`wcs_${id}_`) && HEX64.test(secret.slice(41));

/** The binding columns of a new row for this phase's authority and facts. */
function bindingColumns(authority: CurrentAuthority, facts: CoordinationFacts): Pick<CoordinationRow, "actorKind" | "accountId" | "path" | "credentialId" | "credentialGeneration"> {
  const { actor, listener, mode } = authority;
  const binding = facts.binding;
  const invalidBinding = () => corrupt("coordination_binding_invalid");
  if (listener !== "api" && listener !== "mcp" && listener !== "unix") throw invalidBinding();
  if (binding.kind === "local_operator") {
    if (actor.kind !== "operator" || actor.via !== "unix" || listener !== "unix" || binding.installationId !== facts.installationId
      || binding.mode !== mode || binding.policyGeneration !== facts.policyGeneration) throw invalidBinding();
    return { actorKind: "operator", accountId: null, path: "operator_unix", credentialId: null, credentialGeneration: null };
  }
  if (binding.kind !== "credential" || listener === "unix" || PATH_ACTORS[binding.path] !== actor.kind) throw invalidBinding();
  return { actorKind: actor.kind, accountId: accountOf(actor), path: binding.path, credentialId: binding.credentialId, credentialGeneration: binding.generation };
}

/** Exactly `{}`: a plain object without any own key. */
function emptyInput(raw: unknown): Record<string, never> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalid("invalid_input");
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) throw invalid("invalid_input");
  if (Reflect.ownKeys(raw).length !== 0) throw invalid("unexpected_input");
  return Object.freeze({}) as Record<string, never>;
}

// ---------------------------------------------------------------------------
// Released DTOs

const RECEIPT_KEYS = Object.freeze(["sessionId"] as const);
const OPENED_KEYS = Object.freeze(["sessionId", "secret", "expiresAt"] as const);
const RENEWED_KEYS = Object.freeze(["sessionId", "expiresAt"] as const);
const CLOSED_KEYS = Object.freeze(["sessionId", "closedAt"] as const);

/** The internal result of `coordination.open`: the stored row and, for the first release only, the secret. */
interface Opened { readonly row: Readonly<CoordinationRow>; readonly secret: string }
/** `CoordinationOpenResult` as one object type, so that `secret` and `expiresAt` are allowlisted keys of the release. */
type OpenRelease = CoordinationOpenReceipt & { secret?: string; expiresAt?: string };

/** The internal open result, validated: a row copy and a secret naming the same session. */
function openedOf(value: unknown): Opened {
  const row = rowCopy(own(value, "row"));
  const secret = own(value, "secret");
  if (!row || typeof row.id !== "string" || !SESSION_ID.test(row.id) || !secretOf(row.id, secret)) throw corrupt("invalid_coordination_result");
  return { row, secret };
}
/** A session row as an effect returned it, validated. */
function sessionRow(value: unknown, reason: string): Readonly<CoordinationRow> {
  const row = rowCopy(value);
  if (!row || typeof row.id !== "string" || !SESSION_ID.test(row.id)) throw corrupt(reason);
  return row;
}
function receiptOf(value: unknown): CoordinationOpenReceipt {
  if (typeof value !== "object" || value === null || Reflect.ownKeys(value).length !== 1) throw corrupt("invalid_coordination_receipt");
  const sessionId = own(value, "sessionId");
  if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) throw corrupt("invalid_coordination_receipt");
  return pick({ sessionId }, RECEIPT_KEYS);
}

// ---------------------------------------------------------------------------
// Definitions

const REQUIREMENT: OperationRequirement = Object.freeze({ require: authenticated() });
/** CLI coordination uses the running controller's unix socket; a lock-held offline context and a worker cannot. */
const EXCLUDED = Object.freeze(["worker", "offline"] as const);
const NO_RESOURCES = () => Object.freeze({});

type Empty = Record<string, never>;

function openOperation(): MutationOperation<Empty, Opened, OpenRelease> {
  return {
    id: "coordination.open", kind: "mutation", excludedListeners: EXCLUDED, requirement: REQUIREMENT,
    retain: true,
    parse: emptyInput,
    resources: NO_RESOURCES,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run(_input: Empty, scope: AdmittedCommitScope): Opened {
        // 1. Preconditions in this admitted phase: an `open` presentation that borrows no session, the clock,
        //    the binding columns of the verified actor, a fresh unused ID, and room under every bound.
        const { authority } = scope;
        const facts = factsOf(authority, "open");
        if (authority.coordinationSession !== null || facts.row !== null) throw purposeMismatch();
        const now = phaseClock(scope.now);
        const columns = bindingColumns(authority, facts);
        const generated = port(() => createCoordinationSecret(), "coordination_secret_failed");
        const id = own(generated, "id"), secret = own(generated, "secret");
        if (typeof id !== "string" || !SESSION_ID.test(id) || !secretOf(id, secret)) throw corrupt("coordination_secret_failed");
        const verifier = verifierOf(secret);
        const row: CoordinationRow = {
          id, generation: 1, verifier, installationId: facts.installationId, mode: authority.mode, policyGeneration: facts.policyGeneration,
          listener: authority.listener, ...columns,
          createdAt: now, firstUsedAt: null, lastActivityAt: null, expiresAt: now + FIRST_USE_MS, closedAt: null, retainUntil: null,
        };
        const store: CoordinationStore = facts.store;
        if (port(() => store.read(id), "coordination_read_failed") !== null) throw corrupt("coordination_id_collision");
        const room = port(() => store.capacity({ ...row }, now), "coordination_capacity_failed");
        if (room === false) throw new OperationError("busy", "coordination_capacity");
        if (room !== true) throw corrupt("coordination_capacity_failed");
        // 2. The durable `started` record, never inside the store's transaction.
        scope.commit();
        // 3. One transaction re-checks the policy, the ID and every bound, then stores the verifier only.
        written(store.create({ ...row }, now), true);
        return Object.freeze({ row: Object.freeze(row), secret });
      },
    },
    secret: {
      // Retained: the session ID alone, never the secret, the verifier or a deadline.
      receipt: (result: Opened): Receipt => ({ sessionId: openedOf(result).row.id }),
      // A replay: the receipt alone, no claim about the session's current state.
      projectReceipt: (receipt: Receipt): OpenRelease => receiptOf(receipt),
    },
    publicKeys: OPENED_KEYS,
    // The first release, once: the secret with the first-use deadline.
    project(result: Opened): OpenRelease {
      const { row, secret } = openedOf(result);
      return pick({ sessionId: row.id, secret, expiresAt: instant(row.expiresAt, "invalid_coordination_result") }, OPENED_KEYS);
    },
  };
}

const openTrust: CoordinationTrust = Object.freeze({
  purpose: "open" as const,
  admission(authority: CurrentAuthority): string {
    const facts = factsOf(authority, "open");
    const { actor } = authority;
    return canonicalJson({
      actor: { kind: actor.kind, accountId: accountOf(actor), via: actor.kind === "operator" ? actor.via : null },
      listener: authority.listener, mode: authority.mode,
      installationId: facts.installationId, policyGeneration: facts.policyGeneration,
      binding: { ...facts.binding },
    });
  },
  confirm(authority: CurrentAuthority, result: unknown, now: number): void {
    try {
      const { row, secret } = openedOf(result);
      const at = phaseClock(now);
      const facts = factsOf(authority, "open");
      if (authority.coordinationSession !== null || facts.row !== null) throw unconfirmed();
      // The open presentation carries no row: the new one is read here, live in [createdAt, expiresAt) of this phase's clock.
      const stored = rowCopy(port(() => facts.store.read(row.id), "coordination_read_failed"));
      if (!stored || !sameRow(stored, row) || stored.closedAt !== null || at < latest(stored)) throw unconfirmed();
      if (!issued(stored, authority, facts) || stored.verifier !== verifierOf(secret)) throw unconfirmed();
      // The exact new row, observed expired by this clock: removed, never released.
      if (elapsed(stored, at)) { expire(facts.store, stored, at); throw unconfirmed(); }
    } catch {
      throw unconfirmed();
    }
  },
});

function renewOperation(): MutationOperation<Empty, Readonly<CoordinationRow>, CoordinationRenewResult> {
  return {
    id: "coordination.renew", kind: "mutation", excludedListeners: EXCLUDED, requirement: REQUIREMENT,
    parse: emptyInput,
    resources: NO_RESOURCES,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run(_input: Empty, scope: AdmittedCommitScope): Readonly<CoordinationRow> {
        // 1. An `active` presentation: the authority's session is the row this phase read, issued under exactly
        //    this binding, live at the phase clock.
        const { authority } = scope;
        const facts = factsOf(authority, "active");
        const session = authority.coordinationSession, row = facts.row ? rowCopy(facts.row) : undefined;
        if (!session || !row) throw purposeMismatch();
        const now = phaseClock(scope.now);
        if (session.id !== row.id || session.generation !== row.generation || !sameBinding(session.binding, facts.binding)
          || !issued(row, authority, facts)) throw sessionChanged();
        if (row.closedAt !== null || now < latest(row)) throw sessionNotLive();
        // Observed expired by this clock after the boundary's earlier sample: removed before the refusal, never extended.
        if (elapsed(row, now)) { expire(facts.store, row, now); throw sessionNotLive(); }
        // 2. The commit point; renewal keeps no record.
        scope.commit();
        // 3. One transaction re-checks the exact row and extends only its deadline.
        const renewed = sessionRow(written(facts.store.renew({ ...row }, now), false), "invalid_renew_outcome");
        if (!sameIdentity(renewed, row) || renewed.closedAt !== null || renewed.expiresAt < row.expiresAt || !(now < renewed.expiresAt)) {
          throw corrupt("invalid_renew_outcome");
        }
        return renewed;
      },
    },
    publicKeys: RENEWED_KEYS,
    project(result: Readonly<CoordinationRow>): CoordinationRenewResult {
      const row = sessionRow(result, "invalid_coordination_result");
      return pick({ sessionId: row.id, expiresAt: instant(row.expiresAt, "invalid_coordination_result") }, RENEWED_KEYS);
    },
  };
}

const renewTrust: CoordinationTrust = Object.freeze({
  purpose: "renew" as const,
  confirm(authority: CurrentAuthority, result: unknown, now: number): void {
    try {
      const renewed = sessionRow(result, "invalid_coordination_result");
      const at = phaseClock(now);
      const facts = factsOf(authority, "active");
      const session = authority.coordinationSession, current = facts.row ? rowCopy(facts.row) : undefined;
      if (!session || !current || !sameIdentity(current, renewed)) throw unconfirmed();
      if (session.id !== current.id || session.generation !== current.generation || !sameBinding(session.binding, facts.binding)) throw unconfirmed();
      if (!issued(current, authority, facts) || current.closedAt !== null || at < latest(current) || at < latest(renewed)
        || current.expiresAt < renewed.expiresAt) {
        throw unconfirmed();
      }
      if (elapsed(current, at)) { expire(facts.store, current, at); throw unconfirmed(); }
    } catch {
      throw unconfirmed();
    }
  },
});

function closeOperation(): MutationOperation<Empty, Readonly<CoordinationRow>, CoordinationCloseResult> {
  return {
    id: "coordination.close", kind: "mutation", excludedListeners: EXCLUDED, requirement: REQUIREMENT,
    parse: emptyInput,
    resources: NO_RESOURCES,
    effect: {
      // At entry, after this phase's revalidation of the `close` presentation: the exact live row or its
      // retained close receipt. Anything thrown from here on is an unknown outcome.
      mode: "admitted",
      run(_input: Empty, scope: EffectScope): Readonly<CoordinationRow> {
        const { authority } = scope;
        const facts = factsOf(authority, "close");
        const row = facts.row ? rowCopy(facts.row) : undefined;
        if (!row || authority.coordinationSession !== null) throw purposeMismatch();
        const now = phaseClock(scope.now);
        if (!issued(row, authority, facts)) throw sessionChanged();
        // Past the entry commit point: a reversed clock is an unknown outcome, never a write the store would refuse anyway.
        if (now < latest(row)) throw sessionNotLive();
        // Observed past its expiry or its receipt's retention by this clock: removed instead of a close the store would refuse.
        if (elapsed(row, now)) { expire(facts.store, row, now); throw sessionNotLive(); }
        // One transaction closes the exact live row once, or answers its retained receipt unchanged.
        const closed = sessionRow(written(facts.store.close({ ...row }, now), false), "invalid_close_outcome");
        if (!sameIdentity(closed, row) || closed.closedAt === null || closed.retainUntil === null || !(now < closed.retainUntil)
          || (row.closedAt !== null && !sameRow(closed, row))) throw corrupt("invalid_close_outcome");
        return closed;
      },
    },
    publicKeys: CLOSED_KEYS,
    project(result: Readonly<CoordinationRow>): CoordinationCloseResult {
      const row = sessionRow(result, "invalid_coordination_result");
      return pick({ sessionId: row.id, closedAt: instant(row.closedAt, "invalid_coordination_result") }, CLOSED_KEYS);
    },
  };
}

const closeTrust: CoordinationTrust = Object.freeze({
  purpose: "close" as const,
  confirm(authority: CurrentAuthority, result: unknown, now: number): void {
    try {
      const closed = sessionRow(result, "invalid_coordination_result");
      const at = phaseClock(now);
      const facts = factsOf(authority, "close");
      const current = facts.row ? rowCopy(facts.row) : undefined;
      if (!current || authority.coordinationSession !== null || !sameRow(current, closed)) throw unconfirmed();
      if (current.closedAt === null || current.retainUntil === null || at < latest(current) || !issued(current, authority, facts)) {
        throw unconfirmed();
      }
      if (elapsed(current, at)) { expire(facts.store, current, at); throw unconfirmed(); }
    } catch {
      throw unconfirmed();
    }
  },
});

/** Claimed while this module loads: the only trusted coordination definitions are the ones made below. */
const brand = claimCoordinationBranding();

/**
 * The three frozen, trusted definitions. They take no ports: each phase reads
 * the store and the binding from its own authority's coordination facts. A
 * registry's sealed copy keeps the trust; any other copy, look-alike or proxy
 * is an ordinary operation that a dedicated `open` or `close` presentation
 * cannot reach.
 */
export function createCoordinationOperations() {
  return Object.freeze({
    open: brand(openOperation(), openTrust),
    renew: brand(renewOperation(), renewTrust),
    close: brand(closeOperation(), closeTrust),
  });
}

/** The three trusted coordination definitions. */
export type CoordinationOperations = ReturnType<typeof createCoordinationOperations>;
