import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import {
  CLAIM_HOLDER_COLUMNS, CLAIM_HOLDER_OPERATOR_MODES, CLAIM_INSTANCE_COLUMNS, CLAIM_SLOT_LIMITS, CLAIM_SLOT_MAX_ACTIVE_REVISION, CLAIM_SLOT_MAX_INSTANT,
  CLAIM_SLOT_ROW_CHECK, CLAIM_SLOT_VERSION,
} from "./registration-claim-slot-migration";

/**
 * The storage side of claims (D3-4a: `claim.acquire`, `claim.renew`,
 * `claim.release`, `claim.force_release`), exposed by the store as a
 * structural port on its owned core connection, over the step-60
 * `registration_claim_slots` table. It opens no connection, runs no
 * authorization and imports no operations code: it answers stored slots and
 * performs the compare-and-set writes. The operation authorizes and decides
 * every refusal before its commit point; each write re-reads, in its own
 * immediate transaction, the registration's slot at the caller's `now`,
 * collects an elapsed claim, compares the exact claim ID, liveness and (but
 * for a forced release) the full holder, and answers a refusal instead of
 * writing. A write never starts inside an open transaction.
 *
 * Times are integer milliseconds since the epoch, chosen by the caller and
 * never read from a clock here, in one domain from 0 to
 * `CLAIM_SLOT_MAX_INSTANT` (9999-12-31T23:59:59.999Z) for every `now` and
 * every stored time. An acquisition or renewal whose new expiry would pass
 * that instant is refused as invalid input (`TypeError`, "Invalid claim slot
 * expiry.") before its transaction, with nothing written; every other write
 * and read works at any instant of the domain. A claim is live at `now` while its slot is
 * active and `now < expiresAt`; at equality it has expired. A write whose
 * `now` is earlier than the slot's last recorded write is refused with
 * `clock_reversal` and writes nothing.
 *
 * Versions (lead decision L3), never reused for a registration ID: no slot is
 * version 0; a live claim is its slot's revision; an elapsed active slot is
 * `revision + 1`; an inactive slot is its revision. An acquisition takes the
 * empty version plus one (a new slot: one more than the step-60 floor); a
 * release, a forced release and the collection of an elapsed claim store
 * `revision + 1`; a renewal keeps the version and only moves the expiry,
 * never earlier.
 *
 * The holder is a coordination session reference by value: exactly the facts
 * `sameSession` compares. Two references are the same holder when the session
 * ID, the session generation and every binding field are equal.
 *
 * Legacy occupancy (lead decision L9): until the cutover step releases every
 * legacy reservation and guards the legacy table, an acquisition also reads
 * `reservations` and refuses as held by another while the registration has an
 * unreleased row of any kind or expiry (fail closed); `readSlot` reports the
 * same fact as `legacyOccupied`, so the operation can refuse before its
 * commit point. This read is the store's only coupling to the legacy table;
 * it never writes a legacy row, and it goes when the legacy table does.
 *
 * Audit: acquisitions, releases, forced releases and the collection of an
 * elapsed claim write one `audit_events` row each (the registration's audit,
 * which reservations also use; it is removed with its registration). Renewals
 * are not audited. No row names the holder's binding, a credential or the
 * reason.
 */
export { CLAIM_SLOT_VERSION };
export const CLAIM_TTL_MIN_MS = CLAIM_SLOT_LIMITS.minimumTtl;
export const CLAIM_TTL_MAX_MS = CLAIM_SLOT_LIMITS.maximumTtl;
/** The audit actor of the collection of an elapsed claim, as reservations name their expiry. */
export const CLAIM_EXPIRY_ACTOR = "system:expiry";
/** The audit actor prefix of an acquisition: the holder's session ID follows. */
export const CLAIM_ACQUIRER_PREFIX = "coordination-session:";
/** The longest audit actor a release or forced release may name. */
export const CLAIM_ACTOR_LIMIT = 200;

/** The credential paths of a holder's binding. */
export type ClaimCredentialPath = "anonymous_installation" | "installation_token" | "provider_session" | "agent_token";
/** The holder's binding, structurally the operations' `CoordinationBinding`. */
export type ClaimHolderBinding =
  | { readonly kind: "credential"; readonly path: ClaimCredentialPath; readonly credentialId: string; readonly generation: number }
  | { readonly kind: "local_operator"; readonly installationId: string; readonly actor: "operator"; readonly via: "unix"; readonly mode: "open" | "token" | "better-auth"; readonly policyGeneration: number };
/** The holder, structurally the operations' `CoordinationSessionRef`. */
export interface ClaimHolder { readonly id: string; readonly generation: number; readonly binding: ClaimHolderBinding }
/** One live claim instance. `version` is its slot's revision, constant for the claim's whole life. */
export interface LiveClaim {
  readonly claimId: string;
  readonly registrationId: string;
  readonly worktreePath: string;
  readonly expiresAt: number;
  readonly holder: ClaimHolder;
  readonly version: number;
}
/**
 * A registration's slot at `now`: its version, its live claim, if any, and
 * whether an unreleased legacy reservation occupies the registration (L9:
 * any kind, its expiry not evaluated), which refuses every acquisition.
 */
export interface ClaimSlotState { readonly registrationId: string; readonly version: number; readonly claim: LiveClaim | null; readonly legacyOccupied: boolean }

export interface ClaimAcquireInput {
  registrationId: string;
  /** A fresh lower-case version 4 UUID, chosen by the operation. */
  claimId: string;
  /** The exact discovered worktree path: absolute, 1 to 2048 characters, no control character. */
  worktreePath: string;
  /** Trimmed, 1 to 240 characters without a control character, or null. */
  reason: string | null;
  holder: ClaimHolder;
  ttlMs: number;
  now: number;
}
export interface ClaimRenewInput { registrationId: string; claimId: string; holder: ClaimHolder; ttlMs: number; now: number }
export interface ClaimReleaseInput { registrationId: string; claimId: string; holder: ClaimHolder; now: number; by: string }
export interface ClaimForceReleaseInput { registrationId: string; claimId: string; now: number; by: string }

/** `now` is earlier than the slot's last recorded write; nothing was written. A failure, never an absence. */
export type ClaimClockReversal = { readonly outcome: "clock_reversal" };
export type ClaimAcquisition =
  | { readonly outcome: "acquired"; readonly claim: LiveClaim }
  /** The same session already holds the slot's live claim; nothing was written. */
  | { readonly outcome: "held_by_same_session"; readonly claim: LiveClaim }
  /** Another session holds the live claim, or the registration has an unreleased legacy reservation; nothing was written. */
  | { readonly outcome: "held_by_another"; readonly version: number }
  | { readonly outcome: "registration_missing" }
  | ClaimClockReversal;
export type ClaimRenewal =
  | { readonly outcome: "renewed"; readonly claim: LiveClaim }
  /** No live claim of that ID on that registration: unknown, released, expired, superseded or another registration's. */
  | { readonly outcome: "not_live" }
  /** The live claim of that ID on that registration has another holder; nothing was written. */
  | { readonly outcome: "another_holder" }
  | ClaimClockReversal;
export type ClaimRelease =
  | { readonly outcome: "released"; readonly registrationId: string; readonly claimId: string; readonly version: number }
  | { readonly outcome: "not_live" }
  | { readonly outcome: "another_holder" }
  | ClaimClockReversal;
export type ClaimForceRelease = Exclude<ClaimRelease, { readonly outcome: "another_holder" }>;
type ClaimReleased = Extract<ClaimRelease, { readonly outcome: "released" }>;

/** The store's port (`SqliteStateStore.claimSlots()`). */
export interface ClaimSlotPort {
  readSlot(registrationId: string, now: number): ClaimSlotState | null;
  readClaim(claimId: string, now: number): LiveClaim | null;
  acquire(input: ClaimAcquireInput): ClaimAcquisition;
  renew(input: ClaimRenewInput): ClaimRenewal;
  release(input: ClaimReleaseInput): ClaimRelease;
  forceRelease(input: ClaimForceReleaseInput): ClaimForceRelease;
}

/** One stored slot, validated; the columns are the snake_case of these fields. */
interface SlotRow {
  registrationId: string;
  revision: number;
  changedAt: number;
  claim: null | {
    claimId: string;
    worktreePath: string;
    reason: string | null;
    acquiredAt: number;
    renewedAt: number;
    expiresAt: number;
    holder: ClaimHolder;
  };
}
type HolderColumns = Record<typeof CLAIM_HOLDER_COLUMNS[number], string | number | null>;

const SLOT_COLUMNS = ["registration_id", "revision", "changed_at", ...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS];
/** Every column, and whether the stored row passes every CHECK of step 60 (a NULL result counted as a failure). */
const SELECT = `SELECT ${SLOT_COLUMNS.join(",")},(${CLAIM_SLOT_ROW_CHECK}) AS well_formed FROM registration_claim_slots`;
const CLEARED = [...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => `${column}=NULL`).join(",");
const ACTIVATE = [...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => `${column}=@${column}`).join(",");
const INSERT = `INSERT INTO registration_claim_slots(${SLOT_COLUMNS.join(",")}) VALUES(${SLOT_COLUMNS.map(column => `@${column}`).join(",")})`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A claim ID: a lower-case version 4 UUID, the grammar of the contract's `isClaimId` and of the step-60 CHECK. */
const CLAIM_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
/** C0 controls, DEL and C1 controls: the contract's control set. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const HEX64 = /^[0-9a-f]{64}$/;
const AGENT_TOKEN_ID = /^[0-9a-f-]{36}$/;
/** A UTF-16 surrogate without its pair: SQLite could not store the text as given. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** The anonymous installation verifier's fixed credential ID (step 59). */
const ANONYMOUS_INSTALLATION_CREDENTIAL_ID = "anonymous-installation";
/** Each credential path's credential ID grammar, as its verifier issues it and steps 59 and 60 accept it. */
const CREDENTIAL_IDS: Readonly<Record<ClaimCredentialPath, (value: string) => boolean>> = Object.freeze({
  anonymous_installation: (value: string) => value === ANONYMOUS_INSTALLATION_CREDENTIAL_ID,
  installation_token: (value: string) => UUID.test(value),
  provider_session: (value: string) => value.length >= 1 && value.length <= 512 && !value.includes("\0") && !LONE_SURROGATE.test(value),
  agent_token: (value: string) => AGENT_TOKEN_ID.test(value),
});
const OPERATOR_MODES: ReadonlySet<string> = new Set(CLAIM_HOLDER_OPERATOR_MODES);

const invalid = (what: string): never => { throw new TypeError(`Invalid claim slot ${what}.`); };
const malformed = (): never => { throw new Error("Malformed stored claim slot."); };
/** An instant of the one time domain: an integer from 0 to the last 24-character ISO instant. */
const time = (value: unknown, what = "time"): number =>
  Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= CLAIM_SLOT_MAX_INSTANT ? value as number : invalid(what);
/** A new expiry, `now + ttl`, refused when it would pass the domain's end. */
const newExpiry = (now: number, lifetime: number): number => now + lifetime <= CLAIM_SLOT_MAX_INSTANT ? now + lifetime : invalid("expiry");
const generation = (value: unknown, minimum: number, what: string): number =>
  Number.isSafeInteger(value) && (value as number) >= minimum ? value as number : invalid(what);
/** Text of 1 to `limit` UTF-16 code units, without NUL or a lone surrogate. */
const boundedText = (value: unknown, limit: number, what: string): string =>
  typeof value === "string" && value.length >= 1 && value.length <= limit && !value.includes("\0") && !LONE_SURROGATE.test(value) ? value : invalid(what);
/** The operation contract's registration ID grammar (`ID_PATTERN` of `src/shared/contracts/operations.ts`), as the step-60 CHECK holds it. */
const REGISTRATION_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const registrationId = (value: unknown): string => typeof value === "string" && REGISTRATION_ID.test(value) ? value : invalid("registration");
const claimId = (value: unknown): string => typeof value === "string" && CLAIM_ID.test(value) ? value : invalid("claim");
/** The contract's worktree path (`isClaimWorktreePath`): absolute, 1 to 2048 UTF-16 code units, well-formed, without a control character. */
const worktree = (value: unknown): string => {
  const path = boundedText(value, CLAIM_SLOT_LIMITS.worktreePath, "worktree");
  return path.startsWith("/") && !CONTROL.test(path) ? path : invalid("worktree");
};
const ttl = (value: unknown): number =>
  Number.isSafeInteger(value) && (value as number) >= CLAIM_TTL_MIN_MS && (value as number) <= CLAIM_TTL_MAX_MS ? value as number : invalid("time to live");
const actor = (value: unknown): string => boundedText(value, CLAIM_ACTOR_LIMIT, "actor");
const reason = (value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  const text = boundedText(value, CLAIM_SLOT_LIMITS.reason, "reason");
  return text.trim() === text && !CONTROL.test(text) ? text : invalid("reason");
};

/**
 * A validated, frozen copy of a holder and its columns: every field read
 * once, then checked for type and grammar as step 60 stores it. Throws a
 * `TypeError` for anything a coordination session reference cannot be.
 */
function holderOf(value: unknown): { holder: ClaimHolder; columns: HolderColumns } {
  if (typeof value !== "object" || value === null) invalid("holder");
  const source = value as Record<string, unknown>;
  const id = source.id, sessionGeneration = source.generation, binding = source.binding;
  if (typeof id !== "string" || !UUID.test(id)) invalid("holder session");
  generation(sessionGeneration, 1, "holder generation");
  if (typeof binding !== "object" || binding === null) invalid("holder binding");
  const fields = binding as Record<string, unknown>;
  const kind = fields.kind;
  if (kind === "credential") {
    const path = fields.path, credentialId = fields.credentialId, credentialGeneration = fields.generation;
    if (typeof path !== "string" || !Object.hasOwn(CREDENTIAL_IDS, path)) invalid("holder path");
    if (typeof credentialId !== "string" || !CREDENTIAL_IDS[path as ClaimCredentialPath](credentialId)) invalid("holder credential");
    generation(credentialGeneration, 0, "holder credential generation");
    const holder: ClaimHolder = Object.freeze({ id: id as string, generation: sessionGeneration as number,
      binding: Object.freeze({ kind, path: path as ClaimCredentialPath, credentialId: credentialId as string, generation: credentialGeneration as number }) });
    return { holder, columns: {
      holder_session_id: holder.id, holder_session_generation: holder.generation, holder_path: path as string, holder_credential_id: credentialId as string,
      holder_credential_generation: credentialGeneration as number, holder_installation_id: null, holder_mode: null, holder_policy_generation: null,
    } };
  }
  if (kind === "local_operator") {
    const installationId = fields.installationId, mode = fields.mode, policyGeneration = fields.policyGeneration;
    if (typeof installationId !== "string" || !HEX64.test(installationId)) invalid("holder installation");
    if (fields.actor !== "operator" || fields.via !== "unix") invalid("holder operator");
    if (typeof mode !== "string" || !OPERATOR_MODES.has(mode)) invalid("holder mode");
    generation(policyGeneration, 0, "holder policy generation");
    const holder: ClaimHolder = Object.freeze({ id: id as string, generation: sessionGeneration as number,
      binding: Object.freeze({ kind, installationId: installationId as string, actor: "operator", via: "unix", mode: mode as "open" | "token" | "better-auth",
        policyGeneration: policyGeneration as number }) });
    return { holder, columns: {
      holder_session_id: holder.id, holder_session_generation: holder.generation, holder_path: "operator_unix", holder_credential_id: null,
      holder_credential_generation: null, holder_installation_id: installationId as string, holder_mode: mode as string, holder_policy_generation: policyGeneration as number,
    } };
  }
  return invalid("holder binding");
}

/** Whether two validated holders are the same session: its ID, its generation and every field of the same binding branch. */
function sameHolder(left: ClaimHolder, right: ClaimHolder): boolean {
  if (left.id !== right.id || left.generation !== right.generation) return false;
  const a = left.binding, b = right.binding;
  if (a.kind === "credential" && b.kind === "credential") return a.path === b.path && a.credentialId === b.credentialId && a.generation === b.generation;
  if (a.kind === "local_operator" && b.kind === "local_operator") {
    return a.installationId === b.installationId && a.actor === b.actor && a.via === b.via && a.mode === b.mode && a.policyGeneration === b.policyGeneration;
  }
  return false;
}

/** A stored row as the store reads it: a validated copy, or a failure for any row outside step 60's CHECKs. */
function slotOf(raw: Record<string, unknown>): SlotRow {
  if (raw.well_formed !== 1) malformed();
  try {
    const registration = registrationId(raw.registration_id);
    const revision = generation(raw.revision, 1, "revision"), changedAt = time(raw.changed_at, "change");
    if (raw.claim_id === null) return { registrationId: registration, revision, changedAt, claim: null };
    const { holder } = holderOf({
      id: raw.holder_session_id, generation: raw.holder_session_generation,
      binding: raw.holder_path === "operator_unix"
        ? { kind: "local_operator", installationId: raw.holder_installation_id, actor: "operator", via: "unix", mode: raw.holder_mode, policyGeneration: raw.holder_policy_generation }
        : { kind: "credential", path: raw.holder_path, credentialId: raw.holder_credential_id, generation: raw.holder_credential_generation },
    });
    return { registrationId: registration, revision, changedAt, claim: {
      claimId: claimId(raw.claim_id), worktreePath: worktree(raw.worktree_path), reason: raw.reason === null ? null : reason(raw.reason),
      acquiredAt: time(raw.acquired_at), renewedAt: time(raw.renewed_at), expiresAt: time(raw.expires_at, "expiry"), holder,
    } };
  } catch {
    return malformed();
  }
}

const live = (row: SlotRow, now: number): boolean => row.claim !== null && now < row.claim.expiresAt;
/** The slot's version at `now` (L3). */
const versionAt = (row: SlotRow, now: number): number => row.claim !== null && now >= row.claim.expiresAt ? row.revision + 1 : row.revision;
const liveClaim = (row: SlotRow): LiveClaim => Object.freeze({
  claimId: row.claim!.claimId, registrationId: row.registrationId, worktreePath: row.claim!.worktreePath, expiresAt: row.claim!.expiresAt,
  holder: row.claim!.holder, version: row.revision,
});
const at = (now: number) => new Date(now).toISOString();
/**
 * Whether the registration `registration` (an SQL expression) has an
 * unreleased legacy reservation (L9), whatever its kind or expiry: the
 * store's only read of `reservations`, by `readSlot` and inside `acquire`.
 */
const legacyOccupied = (registration: string) => `EXISTS(SELECT 1 FROM reservations WHERE project_id=${registration} AND released_at IS NULL)`;

export class ClaimSlotQueries implements ClaimSlotPort {
  constructor(private readonly database: Database.Database) {
    schemaTarget(CLAIM_SLOT_VERSION);
  }

  /**
   * The registration's slot at `now`, or null when the registration does not
   * exist. A pure read in one statement, at and after expiry included: an
   * elapsed claim reads as an empty slot at its elapsed version, and nothing
   * is collected. `legacyOccupied` is the acquisition's own legacy check
   * (L9), so the operation can refuse before its commit point; the
   * acquisition still checks again in its transaction. Throws on a malformed
   * stored slot, which is never read as an empty one.
   */
  readSlot(registration: string, now: number): ClaimSlotState | null {
    const id = registrationId(registration), instant = time(now);
    const found = this.database.prepare(`SELECT p.id AS registration,${legacyOccupied("p.id")} AS legacy_occupied,s.* FROM projects p
      LEFT JOIN (${SELECT}) s ON s.registration_id=p.id WHERE p.id=?`).get(id) as Record<string, unknown> | undefined;
    if (!found) return null;
    const occupied = found.legacy_occupied === 1;
    if (found.registration_id === null) return Object.freeze({ registrationId: id, version: 0, claim: null, legacyOccupied: occupied });
    const row = slotOf(found);
    return Object.freeze({ registrationId: id, version: versionAt(row, instant), claim: live(row, instant) ? liveClaim(row) : null, legacyOccupied: occupied });
  }

  /**
   * The live claim of that exact ID at `now`, or null: an unknown, released,
   * expired or superseded ID, or one outside the canonical grammar, never
   * resolves. A pure read. Throws on a malformed stored slot.
   */
  readClaim(claim: string, now: number): LiveClaim | null {
    if (typeof claim !== "string") invalid("claim");
    const instant = time(now);
    if (!CLAIM_ID.test(claim)) return null;
    const found = this.database.prepare(`${SELECT} WHERE claim_id=?`).get(claim) as Record<string, unknown> | undefined;
    if (!found) return null;
    const row = slotOf(found);
    return live(row, instant) ? liveClaim(row) : null;
  }

  /**
   * Acquires the registration's slot for `holder` at `now` in one immediate
   * transaction: it re-reads the registration and its slot, refuses a clock
   * reversal, answers a live claim of the same holder or of another (or an
   * unreleased legacy reservation) without a write, then collects an elapsed
   * claim (audited as an expiry) and stores the new live claim at the empty
   * version plus one, expiring at `now + ttlMs`, with its audit row. A
   * `now + ttlMs` past the time domain's end is refused before the transaction.
   */
  acquire(input: ClaimAcquireInput): ClaimAcquisition {
    this.#outside();
    const registration = registrationId(input.registrationId), claim = claimId(input.claimId);
    const worktreePath = worktree(input.worktreePath), stated = reason(input.reason);
    const { holder, columns } = holderOf(input.holder), lifetime = ttl(input.ttlMs), now = time(input.now), expiresAt = newExpiry(now, lifetime);
    return this.database.transaction((): ClaimAcquisition => {
      if (!this.database.prepare("SELECT 1 FROM projects WHERE id=?").get(registration)) return { outcome: "registration_missing" };
      const row = this.#slot(registration);
      if (row && now < row.changedAt) return { outcome: "clock_reversal" };
      if (row && live(row, now)) {
        return sameHolder(row.claim!.holder, holder) ? { outcome: "held_by_same_session", claim: liveClaim(row) } : { outcome: "held_by_another", version: row.revision };
      }
      // Legacy occupancy (L9): any unreleased reservation of the registration, whatever its kind or expiry.
      if (this.database.prepare(`SELECT ${legacyOccupied("?")}`).pluck().get(registration) === 1) {
        return { outcome: "held_by_another", version: row ? versionAt(row, now) : 0 };
      }
      let empty: number;
      if (!row) empty = this.#floor();
      else if (row.claim !== null) empty = this.#collect(row, now);
      else empty = row.revision;
      const revision = empty + 1;
      if (revision > CLAIM_SLOT_MAX_ACTIVE_REVISION) throw new Error("Claim slot revision exhausted.");
      const values = {
        registration_id: registration, revision, changed_at: now, claim_id: claim, worktree_path: worktreePath, reason: stated,
        acquired_at: now, renewed_at: now, expires_at: expiresAt, ...columns,
      };
      if (!row) this.database.prepare(INSERT).run(values);
      else this.#change(`UPDATE registration_claim_slots SET revision=@revision,changed_at=@changed_at,${ACTIVATE}
        WHERE registration_id=@registration_id AND revision=@expected AND claim_id IS NULL`, { ...values, expected: empty });
      const stored = this.#slot(registration);
      if (!stored || stored.revision !== revision || stored.claim?.claimId !== claim || !sameHolder(stored.claim.holder, holder) || !live(stored, now)) {
        throw new Error("Claim slot was not stored as acquired.");
      }
      this.#audit(registration, "claim.acquired", `${CLAIM_ACQUIRER_PREFIX}${holder.id}`, { claimId: claim, worktreePath, expiresAt: stored.claim.expiresAt, version: revision }, now);
      return { outcome: "acquired", claim: liveClaim(stored) };
    }).immediate();
  }

  /**
   * Renews the live claim `claimId` of `registrationId` for the same holder
   * at `now`: the expiry becomes `max(expiresAt, now + ttlMs)` and the
   * renewal time `now`; the version stays. An elapsed claim of that ID is
   * collected first and answers `not_live`; so do any other claim ID, another
   * registration's claim and an inactive slot. A live claim of another holder
   * answers `another_holder` without a write. A `now + ttlMs` past the time
   * domain's end is refused before the transaction, even when the kept
   * expiry would fit.
   */
  renew(input: ClaimRenewInput): ClaimRenewal {
    this.#outside();
    const registration = registrationId(input.registrationId), claim = claimId(input.claimId);
    const { holder } = holderOf(input.holder), lifetime = ttl(input.ttlMs), now = time(input.now), extended = newExpiry(now, lifetime);
    return this.database.transaction((): ClaimRenewal => {
      const current = this.#current(registration, claim, now);
      if (current.outcome !== "live") return current;
      const row = current.row;
      if (!sameHolder(row.claim!.holder, holder)) return { outcome: "another_holder" };
      const expiresAt = Math.max(row.claim!.expiresAt, extended);
      this.#change(`UPDATE registration_claim_slots SET renewed_at=@now,changed_at=@now,expires_at=@expiresAt
        WHERE registration_id=@registration AND revision=@revision AND claim_id=@claim`, { now, expiresAt, registration, revision: row.revision, claim });
      const stored = this.#slot(registration);
      if (!stored || stored.revision !== row.revision || stored.claim?.claimId !== claim || stored.claim.expiresAt !== expiresAt) {
        throw new Error("Claim slot was not stored as renewed.");
      }
      return { outcome: "renewed", claim: liveClaim(stored) };
    }).immediate();
  }

  /**
   * Releases the live claim `claimId` of `registrationId` held by `holder` at
   * `now`: the slot becomes empty at `revision + 1`, audited with `by` as the
   * actor. Every refusal is the renewal's, and writes nothing but the
   * collection of an elapsed claim; a stale claim ID never releases the
   * current one.
   */
  release(input: ClaimReleaseInput): ClaimRelease {
    this.#outside();
    const registration = registrationId(input.registrationId), claim = claimId(input.claimId);
    const { holder } = holderOf(input.holder), now = time(input.now), by = actor(input.by);
    return this.database.transaction((): ClaimRelease => {
      const current = this.#current(registration, claim, now);
      if (current.outcome !== "live") return current;
      if (!sameHolder(current.row.claim!.holder, holder)) return { outcome: "another_holder" };
      return this.#release(current.row, now, by, "claim.released");
    }).immediate();
  }

  /**
   * Releases the live claim `claimId` of `registrationId` at `now` whoever
   * holds it (the operation admits only a human with `runtime:administer`),
   * audited with the acting human `by`. Refusals as for a release, without
   * the holder.
   */
  forceRelease(input: ClaimForceReleaseInput): ClaimForceRelease {
    this.#outside();
    const registration = registrationId(input.registrationId), claim = claimId(input.claimId);
    const now = time(input.now), by = actor(input.by);
    return this.database.transaction((): ClaimForceRelease => {
      const current = this.#current(registration, claim, now);
      if (current.outcome !== "live") return current;
      return this.#release(current.row, now, by, "claim.force_released");
    }).immediate();
  }

  /** Writes start outside every transaction: they own theirs. */
  #outside(): void {
    if (this.database.inTransaction) throw new Error("Claim slot writes start outside a transaction.");
  }

  #slot(registration: string): SlotRow | null {
    const found = this.database.prepare(`${SELECT} WHERE registration_id=?`).get(registration) as Record<string, unknown> | undefined;
    return found ? slotOf(found) : null;
  }

  /** The step-60 floor: a new slot's first revision exceeds it. */
  #floor(): number {
    const rows = this.database.prepare("SELECT revision FROM registration_claim_floor WHERE singleton=1").all() as Array<{ revision: unknown }>;
    if (rows.length !== 1 || !Number.isSafeInteger(rows[0].revision) || (rows[0].revision as number) < 0) throw new Error("Missing or malformed claim slot floor.");
    return rows[0].revision as number;
  }

  /**
   * The registration's slot when it holds the live claim `claim` at `now`;
   * otherwise the refusal: a clock reversal, or `not_live` for a missing or
   * inactive slot and any other claim ID. An elapsed claim of that ID is
   * collected first, in the caller's transaction.
   */
  #current(registration: string, claim: string, now: number): { outcome: "live"; row: SlotRow } | ClaimClockReversal | { outcome: "not_live" } {
    const row = this.#slot(registration);
    if (!row) return { outcome: "not_live" };
    if (now < row.changedAt) return { outcome: "clock_reversal" };
    if (row.claim === null || row.claim.claimId !== claim) return { outcome: "not_live" };
    if (!live(row, now)) {
      this.#collect(row, now);
      return { outcome: "not_live" };
    }
    return { outcome: "live", row };
  }

  /** Stores an elapsed active slot as empty at `revision + 1` (the same logical state), audited as an expiry; returns that version. */
  #collect(row: SlotRow, now: number): number {
    if (row.claim === null || now < row.claim.expiresAt) throw new Error("Claim slot collection of a live or empty slot.");
    const version = row.revision + 1;
    this.#change(`UPDATE registration_claim_slots SET revision=@version,changed_at=@now,${CLEARED}
      WHERE registration_id=@registration AND revision=@revision AND claim_id=@claim`, { version, now, registration: row.registrationId, revision: row.revision, claim: row.claim.claimId });
    this.#audit(row.registrationId, "claim.expired", CLAIM_EXPIRY_ACTOR, { claimId: row.claim.claimId, version }, now);
    return version;
  }

  #release(row: SlotRow, now: number, by: string, eventType: "claim.released" | "claim.force_released"): ClaimReleased {
    const version = row.revision + 1, claim = row.claim!.claimId;
    this.#change(`UPDATE registration_claim_slots SET revision=@version,changed_at=@now,${CLEARED}
      WHERE registration_id=@registration AND revision=@revision AND claim_id=@claim`, { version, now, registration: row.registrationId, revision: row.revision, claim });
    this.#audit(row.registrationId, eventType, by, { claimId: claim, version }, now);
    return { outcome: "released", registrationId: row.registrationId, claimId: claim, version };
  }

  #change(sql: string, values: Record<string, unknown>): void {
    if (this.database.prepare(sql).run(values).changes !== 1) throw new Error("Claim slot write changed an unexpected number of rows.");
  }

  /** One row of the registration's audit; its details never name the holder's binding, a credential or the reason. */
  #audit(registration: string, eventType: string, actorName: string, details: Record<string, unknown>, now: number): void {
    this.database.prepare("INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES(?,?,?,?,?)")
      .run(registration, eventType, actorName, JSON.stringify(details), at(now));
  }
}
