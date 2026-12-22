import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { epochFenceTriggers } from "./fence-epoch-migration";
import {
  COORDINATION_SESSION_BINDINGS, credentialIdChecks, hex64Check, integerCheck, PROVIDER_SESSION_ID_LIMIT, providerSessionIdCheck, uuidCheck, type CoordinationSessionPath,
} from "./coordination-session-migration";

/**
 * Step 60 (D3-4a): one claim slot per managed registration. It is provisional
 * until the release candidate; a database migrated by an unreleased build is
 * disposable.
 *
 * The step creates two tables, their fence triggers and their guards, and
 * writes one row (the floor's) besides its `schema_migrations` entry. No
 * legacy table changes: `reservations`, `human_runtime_leases` and their
 * writers stay as they are, and no reservation is converted into a slot.
 *
 * `registration_claim_slots`: at most one row per registration
 * (`projects.id`), created by its first acquisition and removed with its
 * registration (`ON DELETE CASCADE`; a direct deletion is refused, see the
 * removal mark below). A row has
 * one of two shapes, which a CHECK keeps coherent with an explicit NULL test
 * for every column:
 *
 * - active: a claim instance (`claim_id`, a lower-case version 4 UUID unique
 *   among active rows; the canonical, absolute `worktree_path`; an optional
 *   trimmed `reason`; `acquired_at`, `renewed_at`, `expires_at`) and its
 *   holder, the
 *   coordination session by value (`holder_*`, exactly the facts the
 *   operations' `sameSession` compares: session ID and generation, and the
 *   binding: the credential path, ID and generation, or for the local
 *   operator the installation, mode and policy generation). No foreign key to
 *   the session table, no verifier, token, hash, owner string or permission
 *   is stored: a session that ends simply stops renewing.
 * - inactive: every instance and holder column NULL; the revision stays.
 *
 * Times are integer epoch milliseconds in one domain, from 0 to the last
 * instant the receipts' canonical ISO text can write
 * ({@link CLAIM_SLOT_MAX_INSTANT}), for every column and every clock sample
 * (lead Amendment 6): a write may happen at any instant of it, and only a new
 * expiry past its end is refused, so a live claim stays readable, releasable
 * and collectable up to its expiry. A claim is live at `now` exactly when the row is active and
 * `now < expires_at`; at the expiry instant it is not, and it is never
 * renewed again. `changed_at` is the time of the row's last write (for an
 * active row its renewal time, and at its acquisition also `acquired_at`); a
 * write whose `now` is earlier is refused by the claim slot queries and by the
 * update guard.
 *
 * Versions (lead decision L3): `revision` only advances and never repeats
 * for a registration ID. An active row's version is `revision` while it is
 * live and `revision + 1` once elapsed; an inactive row's is `revision`; a
 * registration without a row has version 0. An acquisition stores the empty
 * version plus one; a release, a forced release, the collection of an elapsed
 * row and the quarantine store `revision + 1` with the instance cleared; a
 * renewal changes only `renewed_at`, `expires_at` and `changed_at`.
 *
 * `registration_claim_floor`: one row. A registration ID can be used again
 * after its registration is removed (a new registration with the same ID gets
 * a new incarnation, `mapping-structure-migration.ts`), and its slot is gone
 * with the old one. So that no version repeats for that ID, deleting a slot
 * raises the floor to at least its `revision + 1` (the highest version it
 * could have shown), and a new slot's first revision must exceed the floor.
 * The floor is global: a slot created after any removal starts above it.
 *
 * The floor row also carries the removal mark, `removing`: NULL at rest, and
 * the registration ID while that registration's row is being deleted. Two
 * triggers on `projects` set it before the deletion (only for a registration
 * with a slot) and clear it after; the cascade between them deletes the slot,
 * and the slot's deletion guard accepts exactly the marked registration. No
 * trigger body of the step names `projects`: SQLite re-reads every trigger
 * when a table is renamed, so a body naming `projects` would make the usual
 * rebuild of `projects` (copy, drop, rename) fail while `projects` is
 * missing. The two triggers on `projects` go with its table in such a rebuild,
 * like that table's own triggers from step 51, and recognition refuses the
 * database until they are created again.
 *
 * Both tables are fenced from their first migration (the step-54 epoch body,
 * as steps 55, 57, 58 and 59 add it). The guards hold against application
 * defects, not against a raw rewrite of the file, `DROP TRIGGER` or a restore
 * of an older database; the quarantine releases every active slot
 * ({@link releaseClaimSlots}).
 */
export const CLAIM_SLOT_VERSION = 60;
/** The bounds of a claim, as the table's CHECK and the claim slot queries enforce them. */
export const CLAIM_SLOT_LIMITS = Object.freeze({
  /** Shortest time to live of an acquisition or renewal, in milliseconds. */
  minimumTtl: 30_000,
  /** Longest time to live of an acquisition or renewal, in milliseconds: no expiry is further than this from the last write. */
  maximumTtl: 1_800_000,
  /** Longest worktree path, in UTF-16 code units (and code points). */
  worktreePath: 2048,
  /** Longest reason, in UTF-16 code units (and code points). */
  reason: 240,
});
/**
 * The end of the time domain: the last instant `Date.prototype.toISOString`
 * writes in its 24-character form (9999-12-31T23:59:59.999Z), which the claim
 * receipts require. Every stored time and every clock sample of the claim
 * slot code is an integer from 0 to this; an acquisition or renewal whose new
 * expiry would pass it is refused.
 */
export const CLAIM_SLOT_MAX_INSTANT = 253_402_300_799_999;
/** The largest stored revision: an inactive row's version, and the elapsed version of an active row at the next limit. */
export const CLAIM_SLOT_MAX_REVISION = Number.MAX_SAFE_INTEGER - 1;
/** The largest revision of an active row, so its release (and its elapsed version) still fits {@link CLAIM_SLOT_MAX_REVISION}. */
export const CLAIM_SLOT_MAX_ACTIVE_REVISION = Number.MAX_SAFE_INTEGER - 2;

/** Fence coverage added by step 60. The frozen schema-49 list is not extended. */
export const CLAIM_SLOT_SECURITY_TABLES: readonly string[] = Object.freeze(["registration_claim_floor", "registration_claim_slots"]);
/** The fence triggers the step adds, one per table and event, with the transaction-epoch body of step 54. */
export const claimSlotFenceTriggers: ReadonlyArray<{ name: string; sql: string }> = epochFenceTriggers(CLAIM_SLOT_SECURITY_TABLES);

const L = CLAIM_SLOT_LIMITS;
const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(",");
const timeCheck = (column: string) => integerCheck(column, 0, String(CLAIM_SLOT_MAX_INSTANT));
/**
 * The operation contract's registration ID (`ID_PATTERN` of
 * `src/shared/contracts/operations.ts`): 1 to 160 ASCII characters, a letter
 * or digit first, then letters, digits, '.', '_', ':' or '-'. `projects`
 * keeps its historical, wider IDs; a registration outside the grammar cannot
 * have a slot, as the contract could not address it.
 */
const registrationIdCheck = (column: string) => `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND 160`
  + ` AND instr(CAST(${column} AS BLOB),X'00')=0 AND length(${column})=length(CAST(${column} AS BLOB))`
  + ` AND ${column} GLOB '[A-Za-z0-9]*' AND NOT ${column} GLOB '*[^A-Za-z0-9._:-]*'`;
const nullable = (column: string, check: string) => `${column} IS NULL OR (${check})`;
/**
 * Text of 1 to `characters` code points and at most four UTF-8 bytes per
 * code point, without NUL. The NUL is searched for in the bytes, before the
 * character count, which stops at the first NUL.
 */
const boundedText = (column: string, characters: number) =>
  `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND ${4 * characters} AND instr(CAST(${column} AS BLOB),X'00')=0 AND length(${column}) BETWEEN 1 AND ${characters}`;
/**
 * No C0 control (NUL is searched for in the bytes, as GLOB cannot name it),
 * DEL or C1 control: the contract's control set. GLOB compares code points.
 */
const noControl = (column: string) => `NOT (${column} GLOB ('*[' || char(1) || '-' || char(31) || char(127) || '-' || char(159) || ']*'))`;
/**
 * The characters JavaScript's `String.prototype.trim` removes that are not
 * controls: the space separators, U+2028, U+2029 and U+FEFF. With
 * {@link noControl} a text that neither starts nor ends with one is trimmed
 * as the contract trims a reason; SQLite's `trim` removes only spaces.
 */
const SPACE_CLASS = "'[ ' || char(160,5760) || char(8192) || '-' || char(8202) || char(8232,8233,8239,8287,12288,65279) || ']'";
const trimmed = (column: string) => `NOT (${column} GLOB (${SPACE_CLASS} || '*')) AND NOT (${column} GLOB ('*' || ${SPACE_CLASS}))`;
/** A claim ID as the acquisition issues it and the contract accepts it: a lower-case version 4 UUID (version digit 4, variant 8, 9, a or b). */
const claimIdCheck = (column: string) => `${uuidCheck(column)} AND substr(${column},15,1)='4' AND substr(${column},20,1) IN ('8','9','a','b')`;

/** The holder's binding paths: the session paths, the operator's last. */
export const CLAIM_HOLDER_PATHS: readonly CoordinationSessionPath[] = Object.freeze(COORDINATION_SESSION_BINDINGS.map(binding => binding.path));
/** The modes a local operator's binding names, as step 59 accepts them for its path. */
export const CLAIM_HOLDER_OPERATOR_MODES: readonly string[] = Object.freeze([...COORDINATION_SESSION_BINDINGS.find(binding => binding.path === "operator_unix")!.modes]);

/** The column CHECKs, by column. Every nullable column is checked only when present; the shape CHECK ties them together. */
const columnChecks: Readonly<Record<string, string>> = Object.freeze({
  registration_id: registrationIdCheck("registration_id"),
  revision: integerCheck("revision", 1, String(CLAIM_SLOT_MAX_REVISION)),
  changed_at: timeCheck("changed_at"),
  claim_id: nullable("claim_id", claimIdCheck("claim_id")),
  // The contract's worktree path: absolute, without a control character.
  worktree_path: nullable("worktree_path", `${boundedText("worktree_path", L.worktreePath)} AND substr(worktree_path,1,1)='/' AND ${noControl("worktree_path")}`),
  reason: nullable("reason", `${boundedText("reason", L.reason)} AND ${noControl("reason")} AND ${trimmed("reason")}`),
  acquired_at: nullable("acquired_at", timeCheck("acquired_at")),
  renewed_at: nullable("renewed_at", timeCheck("renewed_at")),
  // The shape CHECK keeps an active row's renewal at least the shortest TTL before its expiry, so before the domain's end.
  expires_at: nullable("expires_at", timeCheck("expires_at")),
  holder_session_id: nullable("holder_session_id", uuidCheck("holder_session_id")),
  holder_session_generation: nullable("holder_session_generation", integerCheck("holder_session_generation", 1)),
  holder_path: nullable("holder_path", `typeof(holder_path)='text' AND holder_path IN (${list(CLAIM_HOLDER_PATHS)})`),
  holder_credential_id: nullable("holder_credential_id", providerSessionIdCheck("holder_credential_id")),
  holder_credential_generation: nullable("holder_credential_generation", integerCheck("holder_credential_generation", 0)),
  holder_installation_id: nullable("holder_installation_id", hex64Check("holder_installation_id")),
  holder_mode: nullable("holder_mode", `typeof(holder_mode)='text' AND holder_mode IN (${list(CLAIM_HOLDER_OPERATOR_MODES)})`),
  holder_policy_generation: nullable("holder_policy_generation", integerCheck("holder_policy_generation", 0)),
});

const COLUMNS = Object.freeze([
  ["registration_id", "TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE"], ["revision", "INTEGER NOT NULL"], ["changed_at", "INTEGER NOT NULL"],
  ["claim_id", "TEXT"], ["worktree_path", "TEXT"], ["reason", "TEXT"], ["acquired_at", "INTEGER"], ["renewed_at", "INTEGER"], ["expires_at", "INTEGER"],
  ["holder_session_id", "TEXT"], ["holder_session_generation", "INTEGER"], ["holder_path", "TEXT"], ["holder_credential_id", "TEXT"],
  ["holder_credential_generation", "INTEGER"], ["holder_installation_id", "TEXT"], ["holder_mode", "TEXT"], ["holder_policy_generation", "INTEGER"],
] as const);
/** Every column of the slot table, in order. */
export const CLAIM_SLOT_COLUMNS: readonly string[] = Object.freeze(COLUMNS.map(([name]) => name));
/** The holder's columns: the coordination session reference by value. */
export const CLAIM_HOLDER_COLUMNS: readonly string[] = Object.freeze(CLAIM_SLOT_COLUMNS.filter(column => column.startsWith("holder_")));
/** The columns of a claim instance besides its holder; all NULL on an inactive row. */
export const CLAIM_INSTANCE_COLUMNS: readonly string[] = Object.freeze(["claim_id", "worktree_path", "reason", "acquired_at", "renewed_at", "expires_at"]);
/** The columns an active row keeps while it stays active: its instance and holder, without the renewal and expiry times. */
export const CLAIM_ACTIVE_IMMUTABLE_COLUMNS: readonly string[] = Object.freeze(["claim_id", "worktree_path", "reason", "acquired_at", ...CLAIM_HOLDER_COLUMNS]);

/**
 * One branch of the holder's binding: a credential path names its credential
 * ID in that verifier's grammar and its generation, and no operator fact; the
 * operator's path names the installation, mode and policy generation, and no
 * credential.
 */
const holderBranch = (path: CoordinationSessionPath) => {
  const credential = credentialIdChecks[path];
  return [
    `holder_path='${path}'`,
    credential
      ? `holder_credential_id IS NOT NULL AND ${credential("holder_credential_id")} AND holder_credential_generation IS NOT NULL`
        + " AND holder_installation_id IS NULL AND holder_mode IS NULL AND holder_policy_generation IS NULL"
      : "holder_credential_id IS NULL AND holder_credential_generation IS NULL"
        + " AND holder_installation_id IS NOT NULL AND holder_mode IS NOT NULL AND holder_policy_generation IS NOT NULL",
  ].join(" AND ");
};
/** The holder of an active row: a session ID and generation and exactly one accepted binding. */
const holderCheck = `holder_session_id IS NOT NULL AND holder_session_generation IS NOT NULL AND holder_path IS NOT NULL AND (${CLAIM_HOLDER_PATHS.map(path => `(${holderBranch(path)})`).join(" OR ")})`;
/**
 * The shape CHECK. Inactive: every instance and holder column NULL. Active:
 * every instance column but the reason present, a revision that can still be
 * released, the acquisition no later than the renewal, the renewal the row's
 * last write, the expiry at least the shortest and at most the longest TTL
 * after the renewal (so a claim always has at least the shortest TTL left at
 * its last write), and the holder.
 */
const shapeCheck = [
  `(${[...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => `${column} IS NULL`).join(" AND ")})`,
  `(${["claim_id", "worktree_path", "acquired_at", "renewed_at", "expires_at"].map(column => `${column} IS NOT NULL`).join(" AND ")}`
    + ` AND revision<=${CLAIM_SLOT_MAX_ACTIVE_REVISION} AND acquired_at<=renewed_at AND renewed_at=changed_at`
    + ` AND renewed_at+${L.minimumTtl}<=expires_at AND expires_at<=renewed_at+${L.maximumTtl} AND ${holderCheck})`,
].join(" OR ");
/**
 * Every CHECK of a slot row as one expression, each check's NULL counted as a
 * failure: what validation and the claim slot queries evaluate on a stored
 * row, so a row written with the checks ignored is found.
 */
export const CLAIM_SLOT_ROW_CHECK = [...Object.values(columnChecks), shapeCheck].map(check => `ifnull((${check}),0)`).join(" AND ");

/** Keyed by registration ID, without a rowid, so no statement can address a slot other than by its registration. */
const slotTable = `CREATE TABLE registration_claim_slots (
${COLUMNS.map(([name, type]) => `  ${name} ${type} CHECK(${columnChecks[name]}),`).join("\n")}
  CHECK(${shapeCheck}),
  PRIMARY KEY(registration_id)
) WITHOUT ROWID`;
/** Unique live claim IDs, the lookup of `readClaim`. */
const claimIndex = "CREATE UNIQUE INDEX registration_claim_slots_claim ON registration_claim_slots(claim_id) WHERE claim_id IS NOT NULL";
/** Active rows by expiry: the claims expiring soonest, for a later renewal job. */
const expiryIndex = "CREATE INDEX registration_claim_slots_expiry ON registration_claim_slots(expires_at) WHERE claim_id IS NOT NULL";
const floorTable = `CREATE TABLE registration_claim_floor (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  revision INTEGER NOT NULL CHECK(${integerCheck("revision", 0)}),
  removing TEXT CHECK(${nullable("removing", "typeof(removing)='text' AND length(CAST(removing AS BLOB))>0")})
)`;
/** The floor's one row, unmarked, written before any trigger exists (no fence epoch is needed yet). */
const floorRow = "INSERT INTO registration_claim_floor(singleton,revision) VALUES(1,0)";

/** The refusals of the guard triggers, as SQLite reports them. */
export const CLAIM_SLOT_GUARD_MESSAGES = Object.freeze({
  insert: "a claim slot is created once per registration by an acquisition",
  claim: "a claim ID names one active claim slot",
  reused: "a claim slot revision is never reused",
  acquired: "a claim is acquired at the time of its write",
  registration: "a claim slot keeps its registration",
  clock: "a claim slot records no write earlier than its last",
  revision: "a claim slot revision advances by one when its holder changes",
  active: "an active claim keeps its instance, holder and revision and never shortens",
  elapsed: "an elapsed claim is never renewed",
  empty: "an empty claim slot changes only by an acquisition",
  delete: "a claim slot is removed only with its registration",
  floorRow: "the claim slot floor has one row",
  floor: "the claim slot floor only advances, or sets or clears its removal mark alone",
});
const M = CLAIM_SLOT_GUARD_MESSAGES;
const FLOOR = "(SELECT revision FROM registration_claim_floor WHERE singleton=1)";
const ACTIVE = (row: "NEW" | "OLD") => `${row}.claim_id IS NOT NULL`;
const EMPTY = (row: "NEW" | "OLD") => `${row}.claim_id IS NULL`;

/**
 * The step's own triggers, in the order it creates them. Each refusal is
 * RAISE(ABORT), which no conflict clause can turn into IGNORE or REPLACE.
 *
 * - `registration_claim_slots_insert`: a second row of a registration is
 *   refused before any conflict resolution (so `INSERT OR REPLACE` cannot
 *   rewrite a slot), and so is an inactive new row, a claim ID another slot
 *   holds (the second unique key: without this, `INSERT OR REPLACE` would
 *   delete that slot, and with `recursive_triggers` off no delete trigger
 *   would refuse it or raise the floor), a revision at or below the floor (a
 *   missing floor refuses too) and an acquisition time other than the write's.
 * - `registration_claim_slots_update`: the registration never changes, the
 *   last write time never goes back, an inactive row changes only by becoming
 *   active, an active row stays active only with its instance, holder and
 *   revision, with no earlier renewal or expiry and with a renewal strictly
 *   before its old expiry (a claim elapsed at its expiry instant already
 *   reads as the next version), an activation takes no claim ID another slot
 *   holds (the update's `OR REPLACE` as for the insert) and is acquired at
 *   its write, and a change between active and inactive advances the
 *   revision by exactly one.
 * - `registration_claim_slots_removing` (on `projects`): before a
 *   registration with a slot is deleted, the floor's removal mark names it.
 *   SQLite deletes row by row: this trigger, the row, the foreign key cascade,
 *   then the AFTER triggers, so a statement deleting several registrations
 *   marks each in turn. A stale mark refuses the deletion (the floor guard).
 * - `registration_claim_slots_delete`: a slot is deleted only while the mark
 *   names its registration, that is by the cascade of that registration's
 *   deletion; any other deletion is refused, including a cascade that no
 *   delete trigger on `projects` announced.
 * - `registration_claim_slots_retire`: after a deletion, the floor rises to
 *   the slot's `revision + 1` when it is lower.
 * - `registration_claim_slots_removed` (on `projects`): after the deletion,
 *   the mark is cleared.
 * - `registration_claim_floor_insert`, `registration_claim_floor_delete`,
 *   `registration_claim_floor_update`: the floor keeps its one row; an update
 *   either advances the revision and keeps the mark, or keeps the revision and
 *   sets an absent mark or clears a present one.
 *
 * A direct write of the mark followed by a direct deletion passes the guards:
 * like `DROP TRIGGER`, that is a deliberate rewrite, not an application
 * defect, and validation refuses a mark at rest.
 */
export const claimSlotTriggers: ReadonlyArray<{ name: string; sql: string }> = Object.freeze([
  { name: "registration_claim_slots_insert", sql: `CREATE TRIGGER registration_claim_slots_insert BEFORE INSERT ON registration_claim_slots BEGIN`
    + ` SELECT RAISE(ABORT,'${M.insert}') WHERE EXISTS(SELECT 1 FROM registration_claim_slots WHERE registration_id=NEW.registration_id) OR ${EMPTY("NEW")};`
    + ` SELECT RAISE(ABORT,'${M.claim}') WHERE EXISTS(SELECT 1 FROM registration_claim_slots WHERE claim_id=NEW.claim_id);`
    + ` SELECT RAISE(ABORT,'${M.reused}') WHERE NOT ifnull(NEW.revision>${FLOOR},0);`
    + ` SELECT RAISE(ABORT,'${M.acquired}') WHERE NOT ifnull(NEW.acquired_at=NEW.changed_at,0); END` },
  { name: "registration_claim_slots_update", sql: `CREATE TRIGGER registration_claim_slots_update BEFORE UPDATE ON registration_claim_slots BEGIN`
    + ` SELECT RAISE(ABORT,'${M.registration}') WHERE NEW.registration_id IS NOT OLD.registration_id;`
    + ` SELECT RAISE(ABORT,'${M.clock}') WHERE NOT ifnull(NEW.changed_at>=OLD.changed_at,0);`
    + ` SELECT RAISE(ABORT,'${M.empty}') WHERE ${EMPTY("OLD")} AND ${EMPTY("NEW")};`
    + ` SELECT RAISE(ABORT,'${M.active}') WHERE ${ACTIVE("OLD")} AND ${ACTIVE("NEW")} AND (NEW.revision IS NOT OLD.revision`
    + ` OR ${CLAIM_ACTIVE_IMMUTABLE_COLUMNS.map(column => `NEW.${column} IS NOT OLD.${column}`).join(" OR ")}`
    + ` OR NOT ifnull(NEW.renewed_at>=OLD.renewed_at AND NEW.expires_at>=OLD.expires_at,0));`
    + ` SELECT RAISE(ABORT,'${M.elapsed}') WHERE ${ACTIVE("OLD")} AND ${ACTIVE("NEW")} AND NOT ifnull(NEW.renewed_at<OLD.expires_at,0);`
    + ` SELECT RAISE(ABORT,'${M.claim}') WHERE ${EMPTY("OLD")} AND ${ACTIVE("NEW")}`
    + ` AND EXISTS(SELECT 1 FROM registration_claim_slots WHERE claim_id=NEW.claim_id AND registration_id IS NOT NEW.registration_id);`
    + ` SELECT RAISE(ABORT,'${M.acquired}') WHERE ${EMPTY("OLD")} AND ${ACTIVE("NEW")} AND NOT ifnull(NEW.acquired_at=NEW.changed_at,0);`
    + ` SELECT RAISE(ABORT,'${M.revision}') WHERE (${ACTIVE("OLD")}) IS NOT (${ACTIVE("NEW")}) AND NOT ifnull(NEW.revision=OLD.revision+1,0); END` },
  { name: "registration_claim_slots_removing", sql: `CREATE TRIGGER registration_claim_slots_removing BEFORE DELETE ON projects BEGIN`
    + ` UPDATE registration_claim_floor SET removing=OLD.id WHERE singleton=1 AND EXISTS(SELECT 1 FROM registration_claim_slots WHERE registration_id=OLD.id); END` },
  { name: "registration_claim_slots_delete", sql: `CREATE TRIGGER registration_claim_slots_delete BEFORE DELETE ON registration_claim_slots BEGIN`
    + ` SELECT RAISE(ABORT,'${M.delete}') WHERE NOT EXISTS(SELECT 1 FROM registration_claim_floor WHERE singleton=1 AND removing=OLD.registration_id); END` },
  { name: "registration_claim_slots_retire", sql: `CREATE TRIGGER registration_claim_slots_retire AFTER DELETE ON registration_claim_slots BEGIN`
    + ` UPDATE registration_claim_floor SET revision=OLD.revision+1 WHERE singleton=1 AND revision<OLD.revision+1; END` },
  { name: "registration_claim_slots_removed", sql: `CREATE TRIGGER registration_claim_slots_removed AFTER DELETE ON projects BEGIN`
    + ` UPDATE registration_claim_floor SET removing=NULL WHERE singleton=1 AND removing=OLD.id; END` },
  { name: "registration_claim_floor_insert", sql: `CREATE TRIGGER registration_claim_floor_insert BEFORE INSERT ON registration_claim_floor BEGIN SELECT RAISE(ABORT,'${M.floorRow}'); END` },
  { name: "registration_claim_floor_delete", sql: `CREATE TRIGGER registration_claim_floor_delete BEFORE DELETE ON registration_claim_floor BEGIN SELECT RAISE(ABORT,'${M.floorRow}'); END` },
  { name: "registration_claim_floor_update", sql: `CREATE TRIGGER registration_claim_floor_update BEFORE UPDATE ON registration_claim_floor`
    + ` WHEN NOT ifnull(NEW.singleton=OLD.singleton AND ((NEW.revision>OLD.revision AND NEW.removing IS OLD.removing)`
    + ` OR (NEW.revision=OLD.revision AND (NEW.removing IS NULL) IS NOT (OLD.removing IS NULL))),0) BEGIN SELECT RAISE(ABORT,'${M.floor}'); END` },
]);

/** The step's tables and indexes, in the order it creates them. */
export const CLAIM_SLOT_OBJECTS: readonly string[] = Object.freeze(["registration_claim_floor", "registration_claim_slots", "registration_claim_slots_claim", "registration_claim_slots_expiry"]);
/**
 * Every statement of the step, in the order it runs: the floor and its row,
 * the slot table and its indexes, then the fence triggers and the step's own.
 */
const statements = [floorTable, floorRow, slotTable, claimIndex, expiryIndex, ...claimSlotFenceTriggers.map(trigger => trigger.sql), ...claimSlotTriggers.map(trigger => trigger.sql)];
/** `sql` is the complete text the step executes, in order, and the checksum covers it. */
export const claimSlotMigration = {
  version: CLAIM_SLOT_VERSION, name: "registration-claim-slots",
  sql: statements.map(statement => `${statement};`).join("\n"),
};
export const claimSlotChecksum = createHash("sha256")
  .update(`${claimSlotMigration.version}\0${claimSlotMigration.name}\0${claimSlotMigration.sql}`).digest("hex");

/**
 * Applies step 60 inside the ordered schema transaction. Safe in ordinary
 * startup, before the fence registers its epoch function (the floor's row is
 * written before any trigger exists), and inside the maintenance and upgrade
 * transactions, whose acts run after it.
 */
export function applyClaimSlotMigration(database: Database.Database): void {
  // A direct call checks the step against the supported version, as initializeSchema's target does.
  schemaTarget(CLAIM_SLOT_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=60").get()) return;
  if (!database.inTransaction) throw new Error("Migration 60 requires the ordered schema transaction.");
  const present = database.prepare("SELECT 1 FROM sqlite_master WHERE name=?");
  if (CLAIM_SLOT_OBJECTS.some(name => present.get(name)) || [...claimSlotFenceTriggers, ...claimSlotTriggers].some(trigger => present.get(trigger.name))) {
    throw new Error("Migration 60 found its own table, index or trigger before the step.");
  }
  for (const statement of statements) database.exec(statement);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(60,?,?,?)")
    .run(new Date().toISOString(), claimSlotMigration.name, claimSlotChecksum);
}

/**
 * The quarantine's act from step 60, and the upgrade's release of running
 * work: every active slot, live or elapsed, becomes inactive at its
 * `revision + 1` (its elapsed version), its last write at `at` unless it
 * records a later one. Inactive slots stay as they are. Each changed row
 * advances the fence, so it runs only under an epoch owner. Returns the
 * number of slots released.
 */
export function releaseClaimSlots(database: Database.Database, at: number): number {
  schemaTarget(CLAIM_SLOT_VERSION);
  if (!Number.isSafeInteger(at) || at < 0 || at > CLAIM_SLOT_MAX_INSTANT) throw new TypeError("Invalid claim slot release time.");
  return database.prepare(`UPDATE registration_claim_slots SET revision=revision+1,changed_at=max(changed_at,?),
    ${[...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => `${column}=NULL`).join(",")} WHERE claim_id IS NOT NULL`).run(at).changes;
}

/**
 * Validation from step 60 (see `validateDatabase`): the name of the first
 * rule a database breaks, or null.
 *
 * - `claim slot floor`: not exactly one floor row, one outside its CHECKs, or
 *   one with a removal mark (a mark lives only within a registration's
 *   deletion).
 * - `claim slot shape`: a slot row that the table's CHECKs would refuse
 *   (written with the checks ignored), every check evaluated with a NULL
 *   result counted as a failure: its shape (active or inactive), the holder's
 *   binding, the contract's grammar of the claim ID (version 4), the worktree
 *   path (absolute, no control character) and the reason (trimmed as the
 *   contract trims it, no control character), the registration ID in the
 *   operation contract's grammar, the expiry between the shortest and the
 *   longest TTL after the renewal, every time within the one time domain
 *   ({@link CLAIM_SLOT_MAX_INSTANT}) and the revision bounds.
 *
 * - `claim slot shape` again: a stored text the claim slot queries cannot
 *   read back although the CHECK admits it. The CHECK bounds code points and
 *   bytes; here the raw bytes of every active row's worktree path, reason and
 *   provider session ID must be well-formed UTF-8 that round-trips, of 1 to
 *   2048, 240 and 512 UTF-16 code units, as the queries count them. The table
 *   holds at most one row per registration.
 *
 * A slot without its registration is the foreign key check's. Elapsed active
 * rows are ordinary: expiry is evaluated at `now`, and a writer collects them.
 */
export function claimSlotViolation(database: Database.Database): string | null {
  schemaTarget(CLAIM_SLOT_VERSION);
  const floors = database.prepare(`SELECT ifnull(singleton=1 AND ${integerCheck("revision", 0)} AND removing IS NULL,0) AS ok FROM registration_claim_floor LIMIT 2`).all() as Array<{ ok: number }>;
  if (floors.length !== 1 || floors[0].ok !== 1) return "claim slot floor";
  if (database.prepare(`SELECT 1 FROM registration_claim_slots WHERE NOT (${CLAIM_SLOT_ROW_CHECK}) LIMIT 1`).get()) return "claim slot shape";
  const texts = database.prepare(`SELECT CAST(worktree_path AS BLOB) AS path,CAST(reason AS BLOB) AS reason,
    CASE WHEN holder_path='provider_session' THEN CAST(holder_credential_id AS BLOB) END AS credential FROM registration_claim_slots WHERE claim_id IS NOT NULL`)
    .iterate() as Iterable<{ path: Buffer; reason: Buffer | null; credential: Buffer | null }>;
  for (const row of texts) {
    if (!readableText(row.path, L.worktreePath) || (row.reason !== null && !readableText(row.reason, L.reason))
      || (row.credential !== null && !readableText(row.credential, PROVIDER_SESSION_ID_LIMIT))) return "claim slot shape";
  }
  return null;
}

/** Decodes only well-formed UTF-8 and keeps a leading byte-order mark, so a decoded value re-encodes to its bytes or the bytes are refused. */
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** Whether stored bytes are well-formed UTF-8 that re-encodes to the same bytes, without NUL, of 1 to `limit` UTF-16 code units. */
function readableText(bytes: Buffer, limit: number): boolean {
  let text: string;
  try { text = utf8.decode(bytes); } catch { return false; }
  return text.length >= 1 && text.length <= limit && !text.includes("\0") && Buffer.from(text, "utf8").equals(bytes);
}
