import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { AuthenticationMode, ListenerKind } from "@/shared/contracts/operations";
import type { Actor, CredentialIdentity, CurrentAuthority } from "./authority-types";
import { copyBinding, type CoordinationBinding, type CoordinationSessionRef } from "./coordination-binding";
import { databaseUnavailable } from "@/server/database-admission";
import { classify, OperationError } from "./errors";
import { absorb, isThenable } from "./synchronous";

/**
 * Trusted decoration of a listener boundary's credential with a coordination
 * session presentation (D1c-1). The boundary authenticates the request as
 * usual; this module checks the separate presentation against the stored row
 * and the server's live policy, at mint and at every revalidation, and
 * attaches the facts an operation needs to the fresh authority of that phase.
 *
 * A presentation is additional evidence, never a substitute: the credential
 * (or, for the online unix operator, the live private boundary) is still
 * verified on every phase. Only an `active` presentation yields an authority
 * with a `coordinationSession`; `open` and `close` presentations are dedicated
 * to their operation and confer no session. The raw secret is hashed once at
 * mint and never kept: later phases compare the stored row with the mint
 * baseline, the verifier included.
 */

/**
 * One stored coordination session as the store's port answers it. Mirrors
 * the scalar fields of the SQLite adapter's row; times are integer
 * milliseconds since the epoch.
 */
export interface CoordinationRow {
  id: string;
  generation: number;
  verifier: string;
  installationId: string;
  mode: string;
  policyGeneration: number;
  listener: string;
  actorKind: string;
  accountId: string | null;
  path: string;
  credentialId: string | null;
  credentialGeneration: number | null;
  createdAt: number;
  firstUsedAt: number | null;
  lastActivityAt: number | null;
  expiresAt: number;
  closedAt: number | null;
  retainUntil: number | null;
}

/**
 * Structural port to the session store on the store owner's admitted
 * connection. Synchronous (decision W): a thenable answer is no answer.
 * Writes re-check the exact row inside their own transaction and throw
 * instead of writing.
 */
export interface CoordinationStore {
  /** The security checkpoint's installation and the authentication policy's generation. */
  policy(): { installationId: string; policyGeneration: number };
  read(id: string): CoordinationRow | null;
  capacity(row: CoordinationRow, now: number): boolean;
  create(row: CoordinationRow, now: number): void;
  renew(row: CoordinationRow, now: number): CoordinationRow;
  use(row: CoordinationRow, now: number): CoordinationRow;
  close(row: CoordinationRow, now: number): CoordinationRow;
  /**
   * Immediate cleanup of an observed expiry: deletes `row` under the fence
   * only while the stored row is still exactly `row` and, at `now`, an
   * unclosed row past its expiry or a close receipt past its retention;
   * anything else is left unchanged. Called only for a correctly
   * authenticated, matching presentation. Returns nothing.
   */
  expire(row: CoordinationRow, now: number): void;
}

/**
 * What the listener presents beside the credential. `open` asks for a new
 * session; `active` presents a live session's secret for ordinary work and
 * renewal; `close` presents it to `coordination.close` alone, which also
 * accepts the session's retained close receipt.
 */
export type CoordinationPresentation =
  | { kind: "open" }
  | { kind: "active" | "close"; secret: string };

export type CoordinationKind = CoordinationPresentation["kind"];

/**
 * The trusted facts of one admitted phase: the store, the original binding,
 * the live installation and policy generation (equal to the mint baseline)
 * and, for `active` and `close`, the stored row as this phase read it. Never
 * carries the secret. Deeply frozen except for the store port itself.
 */
export interface CoordinationFacts {
  readonly store: CoordinationStore;
  readonly binding: CoordinationBinding;
  readonly installationId: string;
  readonly policyGeneration: number;
  readonly row: Readonly<CoordinationRow> | null;
  readonly kind: CoordinationKind;
}

/** Deadline of a never-used session, from its creation. */
const FIRST_USE_MS = 120_000;
/** Absolute lifetime from creation. */
const LIFETIME_MS = 28_800_000;
/** Retention of a close receipt from the close. */
const RECEIPT_MS = 120_000;
/** Provider session IDs reach 512 UTF-16 code units; account IDs stay within the same bound. */
const MAX_TEXT = 512;

/** `wcs_<lowercase UUID v4>_<64 lowercase hex>`; the length also refuses a final newline. */
const SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
const SECRET_LENGTH = 105;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const MODES: readonly string[] = Object.freeze(["open", "token", "better-auth"]);
const LISTENERS: readonly string[] = Object.freeze(["api", "mcp", "unix"]);
const PATH_ACTORS: Readonly<Record<string, string>> = Object.freeze({
  anonymous_installation: "installation", installation_token: "installation",
  provider_session: "human", agent_token: "agent", operator_unix: "operator",
});
const CREDENTIAL_PATHS: readonly string[] = Object.freeze(["anonymous_installation", "installation_token", "provider_session", "agent_token"]);
const FIELDS = Object.freeze([
  "id", "generation", "verifier", "installationId", "mode", "policyGeneration", "listener", "actorKind", "accountId", "path",
  "credentialId", "credentialGeneration", "createdAt", "firstUsedAt", "lastActivityAt", "expiresAt", "closedAt", "retainUntil",
] as const);
/** Fields fixed when a row is created; a phase whose row differs in any of them is refused. */
const IMMUTABLE = Object.freeze([
  "id", "generation", "verifier", "installationId", "mode", "policyGeneration", "listener", "actorKind", "accountId", "path",
  "credentialId", "credentialGeneration", "createdAt",
] as const);

const unauthenticated = (reason: string) => new OperationError("unauthenticated", reason);

/** SHA-256 of the whole wire string, lowercase hex: the only form of a secret that is stored. */
function verifierOf(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex");
}

/** Constant-time equality of two validated 64-character lowercase hex verifiers. */
function sameVerifier(left: string, right: string): boolean {
  if (!HEX64.test(left) || !HEX64.test(right)) return false;
  return timingSafeEqual(Buffer.from(left, "hex"), Buffer.from(right, "hex"));
}

/**
 * A new session's ID, wire secret and stored verifier. The secret is for the
 * one delivery of `coordination.open`; only the verifier is stored.
 */
export function createCoordinationSecret(): { id: string; secret: string; verifier: string } {
  const id = randomUUID();
  const secret = `wcs_${id}_${randomBytes(32).toString("hex")}`;
  return { id, secret, verifier: verifierOf(secret) };
}

// ---------------------------------------------------------------------------
// Facts registry. The facts of a phase are associated with the fresh, frozen
// authority object of that phase in a module-private WeakMap: nothing is
// attached to the authority itself, so it carries no enumerable metadata and
// a copy, proxy or look-alike has no facts.

const factsByAuthority = new WeakMap<object, CoordinationFacts>();
let issuerClaimed = false;

/**
 * The only writer of the facts registry, handed out once. The listener
 * boundary module claims it while it loads; any later claim throws, and a
 * claim made before it makes that module fail to load rather than share it.
 * @internal
 */
export function claimCoordinationIssuer(): (authority: object, facts: CoordinationFacts) => void {
  if (issuerClaimed) throw new Error("The coordination facts issuer is already claimed.");
  issuerClaimed = true;
  return (authority, facts) => { factsByAuthority.set(authority, facts); };
}

/**
 * The coordination facts of one admitted phase's authority. Throws
 * `unauthenticated` for an authority minted without a presentation, a copy of
 * one, or anything not issued by a listener boundary.
 */
export function coordinationFacts(authority: CurrentAuthority): CoordinationFacts {
  const facts = typeof authority === "object" && authority !== null ? factsByAuthority.get(authority) : undefined;
  if (!facts) throw unauthenticated("coordination_facts_unavailable");
  return facts;
}

// ---------------------------------------------------------------------------
// Copies. Every value from a port or a caller is read once and validated
// before use; getters, proxies, extra properties and later mutation of the
// returned objects cannot reach a baseline.

const isTime = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) + LIFETIME_MS <= Number.MAX_SAFE_INTEGER;
const isGeneration = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isText = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= MAX_TEXT;

/** A port answer: a throw or a thenable is no answer. A database that cannot answer is refused as that: the session may well be live. */
function call<T>(effect: () => T): T {
  let value: T;
  try { value = effect(); } catch (error) { throw databaseUnavailable(error) ? classify(error, null) : unauthenticated("coordination_unavailable"); }
  if (isThenable(value)) { absorb(value); throw unauthenticated("coordination_unavailable"); }
  return value;
}

interface Policy { readonly installationId: string; readonly policyGeneration: number }

function readPolicy(store: CoordinationStore): Policy {
  const value: unknown = call(() => store.policy());
  try {
    if (typeof value !== "object" || value === null) throw new TypeError();
    const source = value as Record<string, unknown>;
    const installationId = source.installationId, policyGeneration = source.policyGeneration;
    if (typeof installationId !== "string" || !HEX64.test(installationId) || !isGeneration(policyGeneration)) throw new TypeError();
    return Object.freeze({ installationId, policyGeneration });
  } catch {
    throw unauthenticated("coordination_unavailable");
  }
}

function readNow(now: () => number): number {
  const value: unknown = call(now);
  if (!isTime(value)) throw unauthenticated("coordination_unavailable");
  return value;
}

/**
 * A validated, frozen copy of a stored row; `undefined` when malformed. The
 * same grammar, binding coherence and deadline coherence as the store's own
 * validation, so a tampered row (an expiry past the first-use deadline or the
 * absolute lifetime, a receipt longer than its retention) is never accepted.
 */
function copyRow(value: unknown): Readonly<CoordinationRow> | undefined {
  try {
    if (typeof value !== "object" || value === null) return undefined;
    const source = value as Record<string, unknown>;
    const raw: Record<string, unknown> = Object.create(null);
    for (const field of FIELDS) raw[field] = source[field];
    const nullable = <T>(field: string, check: (item: unknown) => item is T): T | null | undefined =>
      raw[field] === null ? null : check(raw[field]) ? raw[field] as T : undefined;
    const row = {
      id: typeof raw.id === "string" && UUID.test(raw.id) ? raw.id : undefined,
      generation: Number.isSafeInteger(raw.generation) && (raw.generation as number) >= 1 ? raw.generation as number : undefined,
      verifier: typeof raw.verifier === "string" && HEX64.test(raw.verifier) ? raw.verifier : undefined,
      installationId: typeof raw.installationId === "string" && HEX64.test(raw.installationId) ? raw.installationId : undefined,
      mode: typeof raw.mode === "string" && MODES.includes(raw.mode) ? raw.mode : undefined,
      policyGeneration: isGeneration(raw.policyGeneration) ? raw.policyGeneration : undefined,
      listener: typeof raw.listener === "string" && LISTENERS.includes(raw.listener) ? raw.listener : undefined,
      actorKind: typeof raw.actorKind === "string" ? raw.actorKind : undefined,
      accountId: nullable("accountId", isText),
      path: typeof raw.path === "string" && Object.prototype.hasOwnProperty.call(PATH_ACTORS, raw.path) ? raw.path : undefined,
      credentialId: nullable("credentialId", isText),
      credentialGeneration: nullable("credentialGeneration", isGeneration),
      createdAt: isTime(raw.createdAt) ? raw.createdAt : undefined,
      firstUsedAt: nullable("firstUsedAt", isTime),
      lastActivityAt: nullable("lastActivityAt", isTime),
      expiresAt: isTime(raw.expiresAt) ? raw.expiresAt : undefined,
      closedAt: nullable("closedAt", isTime),
      retainUntil: nullable("retainUntil", isTime),
    };
    if (Object.values(row).some(item => item === undefined)) return undefined;
    const valid = row as CoordinationRow;
    if (PATH_ACTORS[valid.path] !== valid.actorKind) return undefined;
    if ((valid.actorKind === "human" || valid.actorKind === "agent") !== (valid.accountId !== null)) return undefined;
    const operator = valid.path === "operator_unix";
    if (operator !== (valid.credentialId === null) || operator !== (valid.credentialGeneration === null)) return undefined;
    if (operator && valid.listener !== "unix") return undefined;
    if (!operator && valid.listener === "unix") return undefined;
    if (valid.path === "anonymous_installation" && valid.mode !== "open") return undefined;
    if ((valid.path === "provider_session" || valid.path === "agent_token") && valid.mode !== "better-auth") return undefined;
    if (valid.path === "installation_token" && valid.mode !== "token") return undefined;
    if ((valid.firstUsedAt === null) !== (valid.lastActivityAt === null)) return undefined;
    if (valid.firstUsedAt === null) {
      if (valid.expiresAt !== valid.createdAt + FIRST_USE_MS) return undefined;
    } else {
      if (valid.firstUsedAt < valid.createdAt || valid.firstUsedAt >= valid.createdAt + FIRST_USE_MS) return undefined;
      if (valid.lastActivityAt! < valid.firstUsedAt || valid.lastActivityAt! >= valid.expiresAt) return undefined;
      if (valid.expiresAt > valid.createdAt + LIFETIME_MS) return undefined;
    }
    if ((valid.closedAt === null) !== (valid.retainUntil === null)) return undefined;
    if (valid.closedAt !== null) {
      if (valid.closedAt < Math.max(valid.createdAt, valid.lastActivityAt ?? 0) || valid.closedAt >= valid.expiresAt) return undefined;
      if (valid.retainUntil !== valid.closedAt + RECEIPT_MS) return undefined;
    }
    return Object.freeze(valid);
  } catch {
    return undefined;
  }
}

function readRow(store: CoordinationStore, id: string): Readonly<CoordinationRow> | null {
  const value: unknown = call(() => store.read(id));
  if (value === null) return null;
  const row = copyRow(value);
  if (!row) throw unauthenticated("coordination_unavailable");
  return row;
}

// ---------------------------------------------------------------------------
// Presentation.

/** A parsed presentation. Holds the secret's ID and verifier, never the secret. */
export interface ParsedPresentation {
  readonly kind: CoordinationKind;
  readonly id: string | null;
  readonly verifier: string | null;
}
const parsedPresentations = new WeakSet<object>();

/** Own data property values of a plain record with exactly `keys`; `undefined` otherwise. */
function exactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !own.every(key => typeof key === "string" && keys.includes(key))) return undefined;
  const record: Record<string, unknown> = Object.create(null);
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) return undefined;
    record[key] = descriptor.value;
  }
  return record;
}

/**
 * Validates a presentation before any credential or store is consulted.
 * `others` are the other secrets presented on the same request: the session
 * secret presented again as a credential, or any other coordination secret
 * among them, is duplicate evidence. Throws `unauthenticated`.
 * @internal
 */
export function parseCoordinationPresentation(value: unknown, others: readonly unknown[]): ParsedPresentation {
  const invalid = () => unauthenticated("invalid_coordination_presentation");
  let parsed: ParsedPresentation | undefined;
  try {
    const kindDescriptor = typeof value === "object" && value !== null ? Object.getOwnPropertyDescriptor(value, "kind") : undefined;
    const kind: unknown = kindDescriptor && "value" in kindDescriptor ? kindDescriptor.value : undefined;
    if (kind === "open") {
      if (exactRecord(value, ["kind"])) parsed = { kind, id: null, verifier: null };
    } else if (kind === "active" || kind === "close") {
      const record = exactRecord(value, ["kind", "secret"]);
      const secret = record?.secret;
      const match = typeof secret === "string" && secret.length === SECRET_LENGTH ? SECRET.exec(secret) : null;
      if (match && !others.some(other => typeof other === "string" && (other === secret || other.startsWith("wcs_")))) {
        parsed = { kind, id: match[1]!, verifier: verifierOf(secret as string) };
      }
    }
  } catch {
    parsed = undefined;
  }
  if (!parsed) throw invalid();
  if (parsed.kind === "open" && others.some(other => typeof other === "string" && other.startsWith("wcs_"))) throw invalid();
  const frozen = Object.freeze(parsed);
  parsedPresentations.add(frozen);
  return frozen;
}

/** A boundary's coordination option, validated once at boundary creation. */
export interface CoordinationOption { readonly store: CoordinationStore; readonly now: () => number }

/**
 * Validates `createListenerBoundary`'s `coordination` option: `undefined`
 * when absent, a frozen copy of its two references otherwise. Throws
 * `TypeError` for anything malformed.
 * @internal
 */
export function coordinationOption(value: unknown): CoordinationOption | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null) throw new TypeError("Invalid coordination option.");
  const { store, now } = value as Record<string, unknown>;
  if (typeof now !== "function" || typeof store !== "object" || store === null) throw new TypeError("Invalid coordination option.");
  for (const method of ["policy", "read", "capacity", "create", "renew", "use", "close", "expire"]) {
    if (typeof (store as Record<string, unknown>)[method] !== "function") throw new TypeError("Invalid coordination option.");
  }
  return Object.freeze({ store: store as CoordinationStore, now: now as () => number });
}

// ---------------------------------------------------------------------------
// Admission.

/** Who presents the session: the verified actor and credential, or the unix operator (`identity: null`). */
export interface CoordinationSubject {
  readonly mode: AuthenticationMode;
  readonly listener: ListenerKind;
  readonly actor: Actor;
  readonly identity: CredentialIdentity | null;
}

/** One presentation's admission for the whole life of its context. @internal */
export interface CoordinationAdmission {
  readonly kind: CoordinationKind;
  /** Revalidate the installation and policy alone for accepted work without a claim. */
  checkPolicy(): void;
  /**
   * One phase: re-reads the live policy and the stored row and compares them
   * with the mint baseline. Returns the session reference the phase's
   * authority carries (only for `active`) and the phase's facts. Throws
   * `unauthenticated`. The boundary calls it at mint, after its live listener
   * and credential checks, before the context exists; that first phase is the
   * earliest that may expire the row in the store.
   */
  phase(): { session: CoordinationSessionRef | null; facts: CoordinationFacts };
}

function bindingOf(subject: CoordinationSubject, policy: Policy): CoordinationBinding | undefined {
  const { identity, actor } = subject;
  if (identity === null) {
    if (subject.listener !== "unix" || actor.kind !== "operator" || actor.via !== "unix") return undefined;
    return copyBinding({ kind: "local_operator", installationId: policy.installationId, actor: "operator", via: "unix",
      mode: subject.mode, policyGeneration: policy.policyGeneration });
  }
  if (!CREDENTIAL_PATHS.includes(identity.path) || subject.listener === "unix") return undefined;
  return copyBinding({ kind: "credential", path: identity.path, credentialId: identity.credentialId, generation: identity.generation });
}

/** Whether a stored row was issued to exactly this subject, binding, listener, mode and policy. */
function issuedTo(row: Readonly<CoordinationRow>, subject: CoordinationSubject, binding: CoordinationBinding, policy: Policy): boolean {
  const { actor } = subject;
  const accountId = actor.kind === "human" || actor.kind === "agent" ? actor.accountId as string : null;
  if (row.installationId !== policy.installationId || row.policyGeneration !== policy.policyGeneration) return false;
  if (row.mode !== subject.mode || row.listener !== subject.listener) return false;
  if (row.actorKind !== actor.kind || row.accountId !== accountId) return false;
  if (binding.kind === "local_operator") {
    return row.path === "operator_unix" && row.credentialId === null && row.credentialGeneration === null
      && binding.installationId === row.installationId && binding.mode === row.mode && binding.policyGeneration === row.policyGeneration;
  }
  return row.path === binding.path && row.credentialId === binding.credentialId && row.credentialGeneration === binding.generation;
}

/** Whether `next` can follow `last` for the same session: identity unchanged, nothing reverts. */
function follows(last: Readonly<CoordinationRow>, next: Readonly<CoordinationRow>): boolean {
  if (!IMMUTABLE.every(field => last[field] === next[field])) return false;
  if (last.firstUsedAt !== null && next.firstUsedAt !== last.firstUsedAt) return false;
  if (last.lastActivityAt !== null && (next.lastActivityAt === null || next.lastActivityAt < last.lastActivityAt)) return false;
  if (next.expiresAt < last.expiresAt) return false;
  if (last.closedAt !== null && (next.closedAt !== last.closedAt || next.retainUntil !== last.retainUntil)) return false;
  return true;
}

/** The latest time a row records; a clock earlier than it is refused. */
const latest = (row: Readonly<CoordinationRow>) => Math.max(row.createdAt, row.firstUsedAt ?? 0, row.lastActivityAt ?? 0, row.closedAt ?? 0);

/** The deadline that ends a row: an unclosed row's expiry, a close receipt's retention. */
const deadline = (row: Readonly<CoordinationRow>) => row.closedAt === null ? row.expiresAt : row.retainUntil!;

/** Whether `now` observes the row at or past its deadline; never under a reversed clock. */
const elapsed = (row: Readonly<CoordinationRow>, now: number) => now >= latest(row) && now >= deadline(row);

const sameRow = (left: Readonly<CoordinationRow>, right: Readonly<CoordinationRow>) => FIELDS.every(field => left[field] === right[field]);

/**
 * Refuses, without a write, a row that a presentation of `kind` cannot use
 * at `now`: a clock earlier than the row's latest time, a row past its
 * deadline, or a close receipt presented for anything but `close`.
 */
function requireLive(kind: CoordinationKind, row: Readonly<CoordinationRow>, now: number): void {
  if (now < latest(row) || now >= deadline(row)) throw unauthenticated("coordination_session_not_live");
  if (row.closedAt !== null && kind !== "close") throw unauthenticated("coordination_session_not_live");
}

/**
 * Removes an authenticated, matching row observed at or past its deadline,
 * then refuses it with `coordination_session_not_live`: an observed expiry is
 * final once the cleanup commits. A cleanup that throws, answers a thenable
 * or answers anything is `coordination_unavailable`, never an admission.
 */
function expireAndRefuse(store: CoordinationStore, row: Readonly<CoordinationRow>, now: number): never {
  const answer: unknown = call(() => store.expire({ ...row }, now));
  if (answer !== undefined) throw unauthenticated("coordination_unavailable");
  throw unauthenticated("coordination_session_not_live");
}

/**
 * Begins the admission of a parsed presentation for an authenticated subject.
 * At mint the row must exist, match the presented verifier in constant time
 * and have been issued to exactly this subject, binding, listener, mode and
 * live policy, and be usable now. Every phase admits only a row that follows
 * the last one it admitted. Only such an authenticated, matching row observed
 * at or past its deadline is expired in the store; a missing or mismatched
 * row, a reversed clock and a valid read write nothing. Mint itself never
 * writes: an expiry it observes is removed by the mandatory first phase, after
 * the boundary's live listener and credential checks, at the later of the two
 * observations, and refused whatever that phase meets. Throws
 * `unauthenticated`.
 * @internal
 */
export function beginCoordination(option: CoordinationOption, presentation: ParsedPresentation, subject: CoordinationSubject): CoordinationAdmission {
  if (!parsedPresentations.has(presentation)) throw unauthenticated("invalid_coordination_presentation");
  const { store, now } = option;
  const { kind } = presentation;
  const baselinePolicy = readPolicy(store);
  const binding = bindingOf(subject, baselinePolicy);
  if (!binding) throw unauthenticated("invalid_coordination_session");
  let last: Readonly<CoordinationRow> | null = null;
  /** The mint's clock when it observed `last` at or past its deadline; consumed by the first phase. */
  let observedExpiry: number | null = null;
  if (kind !== "open") {
    const id = presentation.id!, verifier = presentation.verifier!;
    const at = readNow(now);
    const row = readRow(store, id);
    if (!row || row.id !== id || !sameVerifier(row.verifier, verifier) || !issuedTo(row, subject, binding, baselinePolicy)) {
      throw unauthenticated("invalid_coordination_session");
    }
    if (elapsed(row, at)) observedExpiry = at;
    else requireLive(kind, row, at);
    last = row;
  }
  const session: CoordinationSessionRef | null = kind === "active" && last
    ? Object.freeze({ id: last.id, generation: last.generation, binding })
    : null;
  const checkPolicy = () => {
    const policy = readPolicy(store);
    if (policy.installationId !== baselinePolicy.installationId || policy.policyGeneration !== baselinePolicy.policyGeneration) {
      throw unauthenticated("coordination_session_changed");
    }
    return policy;
  };
  return Object.freeze({
    kind,
    checkPolicy,
    phase() {
      const policy = checkPolicy();
      let row: Readonly<CoordinationRow> | null = null;
      if (last) {
        const at = readNow(now);
        row = readRow(store, last.id);
        const observed = observedExpiry;
        observedExpiry = null;
        if (observed !== null) {
          // The first phase of a mint that observed the expiry: the listener and the credential were checked
          // live just before. Only the unchanged row is removed; this context is refused in every case.
          if (row && sameRow(row, last) && issuedTo(row, subject, binding, policy)) expireAndRefuse(store, row, Math.max(observed, at));
          throw unauthenticated("coordination_session_not_live");
        }
        if (!row || !follows(last, row) || !issuedTo(row, subject, binding, policy)) throw unauthenticated("coordination_session_changed");
        if (elapsed(row, at)) expireAndRefuse(store, row, at);
        requireLive(kind, row, at);
        last = row;
      }
      const facts: CoordinationFacts = Object.freeze({
        store, binding, installationId: policy.installationId, policyGeneration: policy.policyGeneration, row, kind,
      });
      return { session, facts };
    },
  });
}
