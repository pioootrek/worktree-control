import { CLAIM_AUDIT_LIMIT, CLAIM_CUTOVER_VERSION } from "./claim-cutover-migration";
import type {
  ClaimCredentialPath, ClaimHolder, LiveClaim, ClaimSlotState, ClaimAcquireInput, ClaimRenewInput, ClaimReleaseInput, ClaimForceReleaseInput,
  ClaimClockReversal, ClaimAcquisition, ClaimRenewal, ClaimRelease, ClaimForceRelease, ClaimSlotPort, ClaimCheckInput, ClaimSwitchInput, ClaimSwitch,
} from "@/server/state-store";
export type { ClaimCredentialPath, ClaimHolderBinding, ClaimHolder, LiveClaim, ClaimSlotState, ClaimAcquireInput, ClaimRenewInput, ClaimReleaseInput,
  ClaimForceReleaseInput, ClaimClockReversal, ClaimAcquisition, ClaimRenewal, ClaimRelease, ClaimForceRelease, ClaimCheckInput, ClaimSwitchInput, ClaimSwitch, ClaimSlotPort } from "@/server/state-store";
import type Database from "better-sqlite3";
import { PROJECT_CREATION_REGISTRATION_LIMIT } from "./project-creation-queries";
import { schemaTarget } from "./migration-registry";
import {
  CLAIM_HOLDER_COLUMNS, CLAIM_HOLDER_OPERATOR_MODES, CLAIM_INSTANCE_COLUMNS, CLAIM_SLOT_LIMITS, CLAIM_SLOT_MAX_ACTIVE_REVISION, CLAIM_SLOT_MAX_INSTANT,
  CLAIM_SLOT_ROW_CHECK, CLAIM_SLOT_VERSION,
} from "./registration-claim-slot-migration";

/**
 * One slot per registration on the owner's admitted connection. All effects
 * compare the caller's phase time in milliseconds against the last committed
 * change and the latest observation. A live read only advances an in-memory
 * bound. An observed expiry persists its boundary once, without collecting
 * the instance or moving its revision. Readers fail closed on clock reversal.
 *
 * A registration without a slot reads as version 0. Its first acquisition
 * exceeds the retirement floor. A switch, acquisition or release increments
 * the revision. Expiry reads as the next revision until collection stores it.
 * Renewal keeps the version and never shortens the lease. A switch keeps its
 * instance, full session binding and expiry. The slot check and selection
 * write share an immediate transaction.
 *
 * The bounded registration audit records acquisition, switch, expiry and
 * release, excluding the reason and credential. No legacy reservation can
 * be issued at this schema. A residual row would still veto acquisition.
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

type ClaimReleased = Extract<ClaimRelease, { readonly outcome: "released" }>;

/** One stored slot, validated; the columns are the snake_case of these fields. */
interface SlotRow {
  registrationId: string;
  revision: number;
  changedAt: number;
  observedAt: number | null;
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
const SELECT = `SELECT ${SLOT_COLUMNS.join(",")},(${CLAIM_SLOT_ROW_CHECK}) AS well_formed,
  (SELECT observed_at FROM registration_claim_observations WHERE registration_id=registration_claim_slots.registration_id) AS observed_at
  FROM registration_claim_slots`;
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
    const observedAt = raw.observed_at === null ? null : time(raw.observed_at, "observation");
    const revision = generation(raw.revision, 1, "revision"), changedAt = time(raw.changed_at, "change");
    if (raw.claim_id === null) return { registrationId: registration, revision, changedAt, observedAt, claim: null };
    const { holder } = holderOf({
      id: raw.holder_session_id, generation: raw.holder_session_generation,
      binding: raw.holder_path === "operator_unix"
        ? { kind: "local_operator", installationId: raw.holder_installation_id, actor: "operator", via: "unix", mode: raw.holder_mode, policyGeneration: raw.holder_policy_generation }
        : { kind: "credential", path: raw.holder_path, credentialId: raw.holder_credential_id, generation: raw.holder_credential_generation },
    });
    return { registrationId: registration, revision, changedAt, observedAt, claim: {
      claimId: claimId(raw.claim_id), worktreePath: worktree(raw.worktree_path), reason: raw.reason === null ? null : reason(raw.reason),
      acquiredAt: time(raw.acquired_at), renewedAt: time(raw.renewed_at), expiresAt: time(raw.expires_at, "expiry"), holder,
    } };
  } catch {
    return malformed();
  }
}

const lowerBound = (row: SlotRow) => Math.max(row.changedAt, row.observedAt ?? 0);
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

function matches(state: ClaimSlotState, input: ClaimCheckInput): boolean {
  if (state.legacyOccupied || state.version !== input.expectedVersion) return false;
  if (!state.claim) return input.claimId === null;
  return state.claim.claimId === input.claimId && input.holder !== null && sameHolder(state.claim.holder, holderOf(input.holder).holder);
}

// Shared by the owner's short-lived port views. At most one sample per active
// registration. The durable bound takes over on release, switch or expiry.
interface Observation { revision: number; now: number }
const observations = new WeakMap<Database.Database, Map<string, Observation>>();

export class ClaimSlotQueries implements ClaimSlotPort {
  readonly #seen: Map<string, Observation>;
  constructor(private readonly database: Database.Database) {
    schemaTarget(CLAIM_CUTOVER_VERSION);
    this.#seen = observations.get(database) ?? new Map<string, Observation>();
    observations.set(database, this.#seen);
  }

  /**
   * The registration's slot at `now`, or null when the registration does not
   * exist. The observation advances its clock floor: an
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
    this.#observe(row, instant);
    return Object.freeze({ registrationId: id, version: versionAt(row, instant), claim: live(row, instant) ? liveClaim(row) : null, legacyOccupied: occupied });
  }

  /**
   * The live claim of that exact ID at `now`, or null: an unknown, released,
   * expired or superseded ID, or one outside the canonical grammar, never
   * resolves. Advances its clock floor. Throws on a malformed stored slot.
   */
  readClaim(claim: string, now: number): LiveClaim | null {
    if (typeof claim !== "string") invalid("claim");
    const instant = time(now);
    if (!CLAIM_ID.test(claim)) return null;
    const found = this.database.prepare(`${SELECT} WHERE claim_id=?`).get(claim) as Record<string, unknown> | undefined;
    if (!found) return null;
    const row = slotOf(found);
    this.#observe(row, instant);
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
    const result = this.database.transaction((): ClaimAcquisition => {
      if (!this.database.prepare("SELECT 1 FROM projects WHERE id=?").get(registration)) return { outcome: "registration_missing" };
      const row = this.#slot(registration);
      if (row && now < this.#bound(row)) return { outcome: "clock_reversal" };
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
    if (result.outcome === "acquired") this.#seen.delete(registration);
    return result;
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
    const result = this.database.transaction((): ClaimRelease => {
      const current = this.#current(registration, claim, now);
      if (current.outcome !== "live") return current;
      if (!sameHolder(current.row.claim!.holder, holder)) return { outcome: "another_holder" };
      return this.#release(current.row, now, by, "claim.released");
    }).immediate();
    if (result.outcome === "released") this.#seen.delete(registration);
    return result;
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
    const result = this.database.transaction((): ClaimForceRelease => {
      const current = this.#current(registration, claim, now);
      if (current.outcome !== "live") return current;
      return this.#release(current.row, now, by, "claim.force_released");
    }).immediate();
    if (result.outcome === "released") this.#seen.delete(registration);
    return result;
  }

  #bound(row: SlotRow): number {
    const seen = this.#seen.get(row.registrationId);
    return seen?.revision === row.revision ? Math.max(lowerBound(row), seen.now) : lowerBound(row);
  }

  // A nested write may still roll back. Never prune an observation on the
  // strength of uncommitted changes. A revision cannot repeat for this ID.
  #remember(row: SlotRow, now: number): void {
    if (now <= lowerBound(row)) return;
    if (this.#seen.size >= PROJECT_CREATION_REGISTRATION_LIMIT && !this.#seen.has(row.registrationId)) {
      if (!this.database.inTransaction) {
        const active = this.database.prepare(`SELECT registration_id,revision FROM registration_claim_slots
          WHERE claim_id IS NOT NULL LIMIT ?`).all(PROJECT_CREATION_REGISTRATION_LIMIT + 1) as { registration_id: string; revision: number }[];
        if (active.length > PROJECT_CREATION_REGISTRATION_LIMIT) throw new Error("Claim observation capacity exceeded.");
        const revisions = new Map(active.map(record => [record.registration_id, record.revision]));
        for (const [id, seen] of this.#seen) if (revisions.get(id) !== seen.revision) this.#seen.delete(id);
      }
      if (this.#seen.size >= PROJECT_CREATION_REGISTRATION_LIMIT) throw new Error("Claim observation capacity exceeded.");
    }
    this.#seen.set(row.registrationId, { revision: row.revision, now });
  }

  /** Read every requested slot once. Only first expirations need a transaction. */
  catalog(ids: readonly string[], now: number): ReadonlyMap<string, LiveClaim> {
    const instant = time(now);
    const rows = this.database.prepare(`${SELECT} WHERE registration_id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as Record<string, unknown>[];
    const claims = new Map<string, LiveClaim>(), expired: SlotRow[] = [];
    for (const raw of rows) {
      const row = slotOf(raw);
      if (row.claim && !live(row, instant) && lowerBound(row) < row.claim.expiresAt) expired.push(row);
      else {
        this.#observe(row, instant);
        if (live(row, instant)) claims.set(row.registrationId, liveClaim(row));
      }
    }
    if (expired.length) this.database.transaction(() => {
      for (const row of expired) this.#observe(row, instant);
    }).immediate();
    if (!this.database.inTransaction) for (const row of expired) this.#seen.delete(row.registrationId);
    return claims;
  }

  #observe(row: SlotRow, now: number): void {
    if (now < this.#bound(row)) throw new Error("Claim clock reversal.");
    if (!row.claim) return;
    if (live(row, now)) {
      this.#remember(row, now);
      return;
    }
    // Never return absence before the expiry is durable. A failed write
    // propagates to the caller, which must not proceed as if the slot were free.
    this.#persist(row, row.claim.expiresAt);
    if (!this.database.inTransaction) this.#seen.delete(row.registrationId);
  }

  #persist(row: SlotRow, now: number): void {
    if (now <= lowerBound(row)) return;
    if (row.observedAt === null) {
      this.#change("INSERT INTO registration_claim_observations(registration_id,observed_at) VALUES(@registration,@now)",
        { registration: row.registrationId, now });
    } else {
      this.#change("UPDATE registration_claim_observations SET observed_at=@now WHERE registration_id=@registration AND observed_at=@prior",
        { registration: row.registrationId, now, prior: row.observedAt });
    }
  }

  recheck(input: ClaimCheckInput): boolean {
    const state = this.readSlot(input.registrationId, input.now);
    return !!state && matches(state, input);
  }

  /** Select the worktree and move the pinned instance in one transaction. No implicit renewal. */
  switchWorktree(input: ClaimSwitchInput): ClaimSwitch {
    this.#outside();
    const id = registrationId(input.registrationId), now = time(input.now), path = worktree(input.worktreePath), by = actor(input.by);
    const result = this.database.transaction((): ClaimSwitch => {
      const row = this.#slot(id);
      if (row && now < this.#bound(row)) return { outcome: "clock_reversal" };
      const state = this.readSlot(id, now);
      if (!state || !matches(state, input)) return { outcome: "changed" };
      let claim: LiveClaim | null = null;
      if (state.claim) {
        if (state.version >= CLAIM_SLOT_MAX_ACTIVE_REVISION) throw new Error("Claim slot revision exhausted.");
        this.#persist(row!, now);
        this.#change(`UPDATE registration_claim_slots SET worktree_path=@path,revision=revision+1
          WHERE registration_id=@id AND revision=@revision AND claim_id=@claim AND expires_at>@now`,
          { path, id, revision: state.version, claim: state.claim.claimId, now });
        const moved = this.#slot(id);
        if (!moved?.claim || moved.revision !== state.version + 1 || moved.claim.worktreePath !== path
          || moved.claim.claimId !== state.claim.claimId || !sameHolder(moved.claim.holder, state.claim.holder)
          || moved.claim.expiresAt !== state.claim.expiresAt) throw new Error("Claim slot was not stored as switched.");
        claim = liveClaim(moved);
      }
      this.#change("UPDATE projects SET selected_worktree_path=@path,updated_at=@at WHERE id=@id", { id, path, at: at(now) });
      const version = claim?.version ?? state.version;
      this.#audit(id, claim ? "claim.switched" : "worktree.selected", by, { worktreePath: path, version }, now);
      return { outcome: "switched", version, claim };
    }).immediate();
    if (result.outcome === "switched") this.#seen.delete(id);
    return result;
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
    if (now < this.#bound(row)) return { outcome: "clock_reversal" };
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
    if (eventType.startsWith("claim.")) this.database.prepare(`DELETE FROM audit_events WHERE id IN (
      SELECT id FROM audit_events WHERE project_id=? AND event_type GLOB 'claim.*' ORDER BY id DESC LIMIT -1 OFFSET ?)`)
      .run(registration, CLAIM_AUDIT_LIMIT);
  }
}
