import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { epochFenceTriggers } from "./fence-epoch-migration";
import { hash } from "./security-fence-record";

/**
 * Step 57 (D3-1a): owner accounts become ordinary human accounts, and the
 * security fence keeps the identity it bound to their owners through a
 * versioned, immutable continuity record. It is provisional until the release
 * candidate; a database migrated by an unreleased build is disposable.
 *
 * The step changes structure only (DDL, in the one schema transaction), as
 * steps 52 and 55 did:
 *
 * - `owner_continuity`: one row, written once, never changed or deleted. It
 *   records how many owners were converted and the owner identity the fence
 *   bound to them (`null`, the one owner's ID, or the digest of up to 64 IDs
 *   in SQLite's `ORDER BY id` order, exactly as {@link legacyOwnerIdentity}
 *   computes it), the plan that converted them and when. Origin `fresh`: a new
 *   installation, which never had an owner (no plan, no owner, no identity).
 * - `owner_continuity_members`: the converted principals, by ID, with the
 *   status each had when it was converted. Written before the record, in the
 *   same transaction, and never afterwards.
 * - Both tables are fenced (the step-54 epoch body, as step 55 adds it), and
 *   guard triggers keep them append-once and immutable, keep every converted
 *   principal a human account with its ID (never deleted or replaced), refuse
 *   any new principal of kind `owner` and any new or revived `owner_session`.
 *
 * The record is provenance for the fence only. It is never read as an
 * account, a role, a grant or an anchor for one: nothing authorizes from it,
 * and a later upgrade or quarantine never grants anything from it.
 *
 * Writers: a fresh installation's own step inserts the `fresh` record (before
 * the tables' triggers exist, as step 56 writes its row); every other database
 * leaves the step with old rows as they are (owners and their sessions), its
 * upgrade marker pending, and only the explicit upgrade's `convert_owners` act
 * (`account-upgrade-acts.ts`) converts them and writes the record. Neither
 * `auth fence establish` nor `auth fence resume` converts anything or decides
 * a privilege: they may only bring the structure current, pending.
 *
 * From step 57 `validateDatabase` refuses a complete marker without the
 * record, a record beside any owner principal or a usable owner session, and
 * any member that is not a human account (see {@link ownerContinuityViolation}).
 */
export const OWNER_CONTINUITY_VERSION = 57;
/** The only record format this build writes and reads. */
export const OWNER_CONTINUITY_FORMAT = 1;
/**
 * The most owners one identity binds: the fence's historical bound (more than
 * 64 owners made its owner identity refuse), so a converted installation
 * never records more than its witness could have named.
 */
export const OWNER_CONTINUITY_LIMIT = 64;

/** Fence coverage added by step 57. The frozen schema-49 list is not extended. */
export const OWNER_CONTINUITY_SECURITY_TABLES: readonly string[] = Object.freeze(["owner_continuity", "owner_continuity_members"]);
/** The fence triggers the step adds, one per table and event, with the transaction-epoch body of step 54. */
export const ownerContinuityFenceTriggers: ReadonlyArray<{ name: string; sql: string }> = epochFenceTriggers(OWNER_CONTINUITY_SECURITY_TABLES);

/** IDs as the contracts bound them (at most 160 characters, no NUL), stored as text (as in steps 51 and 52). */
const idCheck = (column: string) => `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND 640 AND instr(CAST(${column} AS BLOB),X'00')=0 AND length(${column})<=160`;
const instantCheck = (column: string) => `typeof(${column})='text' AND ${column} IS strftime('%Y-%m-%dT%H:%M:%fZ',julianday(${column}))`;

/**
 * The record. `identity` is null exactly when no owner was converted; with
 * one owner it is that owner's ID, with more the 64-hex digest. `plan_hash`
 * is the converting plan's hash, null exactly for a fresh installation.
 */
const recordTable = `CREATE TABLE owner_continuity (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  format INTEGER NOT NULL CHECK(typeof(format)='integer' AND format=${OWNER_CONTINUITY_FORMAT}),
  origin TEXT NOT NULL CHECK(origin IN ('fresh','upgrade')),
  owners INTEGER NOT NULL CHECK(typeof(owners)='integer' AND owners BETWEEN 0 AND ${OWNER_CONTINUITY_LIMIT}),
  identity TEXT CHECK(identity IS NULL OR (${idCheck("identity")})),
  plan_hash TEXT CHECK(plan_hash IS NULL OR (typeof(plan_hash)='text' AND length(plan_hash)=64 AND length(CAST(plan_hash AS BLOB))=64 AND NOT plan_hash GLOB '*[^0-9a-f]*')),
  recorded_at TEXT NOT NULL CHECK(${instantCheck("recorded_at")}),
  CHECK((origin='fresh')=(plan_hash IS NULL)),
  CHECK(origin='upgrade' OR owners=0),
  CHECK((owners=0)=(identity IS NULL))
)`;
/**
 * The converted principals. `CHECK(rowid>0)` keeps an explicit rowid out of
 * the -1 that a BEFORE INSERT trigger reads for an omitted one, as in step 52.
 */
const membersTable = `CREATE TABLE owner_continuity_members (
  principal_id TEXT NOT NULL PRIMARY KEY REFERENCES remote_principals(id) CHECK(${idCheck("principal_id")}),
  source_status TEXT NOT NULL CHECK(source_status IN ('active','revoked')),
  CHECK(rowid>0)
)`;

/** The refusals of the guard triggers, as SQLite reports them. */
export const OWNER_CONTINUITY_GUARD_MESSAGES = Object.freeze({
  record: "the owner continuity record is written once and never changed",
  members: "the converted owners are recorded once and never changed",
  owner: "owner principals are retired; accounts are human",
  converted: "a converted owner stays a human account with its ID",
  session: "owner sessions are retired; a converted owner session stays revoked",
});
const M = OWNER_CONTINUITY_GUARD_MESSAGES;
/** A converted principal at the position of `NEW` other than `OLD` (by ID or rowid), so no REPLACE resolution can delete it. */
const convertedAt = (condition: string) => `EXISTS(SELECT 1 FROM owner_continuity_members m JOIN remote_principals p ON p.id=m.principal_id WHERE ${condition})`;

/**
 * The step's guard triggers, in the order it creates them. Each refusal is
 * RAISE(ABORT), which no conflict clause can turn into IGNORE or REPLACE.
 *
 * - `owner_continuity_record_*`: one record, inserted once (an INSERT while it
 *   exists is refused before conflict resolution, so REPLACE cannot rewrite
 *   it), never updated or deleted.
 * - `owner_continuity_member_*`: members are inserted only before the record
 *   (in the converting transaction), each once (also by rowid), and never
 *   updated or deleted.
 * - `owner_continuity_principal_*`: no INSERT of kind `owner` and no UPDATE
 *   into it; a converted principal keeps its ID and kind `human` (its status
 *   may change: disabling an account is ordinary), is never deleted, and no
 *   other row is written onto its ID or rowid (a REPLACE deletion fires no
 *   DELETE trigger while `recursive_triggers` is off).
 * - `owner_continuity_credential_*`: no new `owner_session`, no credential
 *   turned into one, and none left or made usable (an UPDATE of an owner
 *   session must leave it revoked with a time).
 *
 * Like the other guards, these hold against application defects, not against
 * a raw rewrite of the file, `DROP TRIGGER` or a restore of an older database;
 * the validation and the fence's continuity reader refuse those states.
 */
export const ownerContinuityTriggers: ReadonlyArray<{ name: string; sql: string }> = Object.freeze([
  { name: "owner_continuity_record_insert", sql: `CREATE TRIGGER owner_continuity_record_insert BEFORE INSERT ON owner_continuity BEGIN SELECT RAISE(ABORT,'${M.record}') WHERE EXISTS(SELECT 1 FROM owner_continuity); END` },
  { name: "owner_continuity_record_update", sql: `CREATE TRIGGER owner_continuity_record_update BEFORE UPDATE ON owner_continuity BEGIN SELECT RAISE(ABORT,'${M.record}'); END` },
  { name: "owner_continuity_record_delete", sql: `CREATE TRIGGER owner_continuity_record_delete BEFORE DELETE ON owner_continuity BEGIN SELECT RAISE(ABORT,'${M.record}'); END` },
  { name: "owner_continuity_member_insert", sql: `CREATE TRIGGER owner_continuity_member_insert BEFORE INSERT ON owner_continuity_members BEGIN SELECT RAISE(ABORT,'${M.members}') WHERE EXISTS(SELECT 1 FROM owner_continuity) OR EXISTS(SELECT 1 FROM owner_continuity_members WHERE principal_id=NEW.principal_id OR rowid=NEW.rowid); END` },
  { name: "owner_continuity_member_update", sql: `CREATE TRIGGER owner_continuity_member_update BEFORE UPDATE ON owner_continuity_members BEGIN SELECT RAISE(ABORT,'${M.members}'); END` },
  { name: "owner_continuity_member_delete", sql: `CREATE TRIGGER owner_continuity_member_delete BEFORE DELETE ON owner_continuity_members BEGIN SELECT RAISE(ABORT,'${M.members}'); END` },
  { name: "owner_continuity_principal_insert", sql: `CREATE TRIGGER owner_continuity_principal_insert BEFORE INSERT ON remote_principals BEGIN SELECT RAISE(ABORT,'${M.owner}') WHERE NEW.kind='owner'; SELECT RAISE(ABORT,'${M.converted}') WHERE ${convertedAt("p.id=NEW.id OR p.rowid=NEW.rowid")}; END` },
  { name: "owner_continuity_principal_update", sql: `CREATE TRIGGER owner_continuity_principal_update BEFORE UPDATE ON remote_principals BEGIN SELECT RAISE(ABORT,'${M.owner}') WHERE NEW.kind='owner' AND OLD.kind IS NOT 'owner'; SELECT RAISE(ABORT,'${M.converted}') WHERE (EXISTS(SELECT 1 FROM owner_continuity_members WHERE principal_id=OLD.id) AND (NEW.id IS NOT OLD.id OR NEW.kind IS NOT 'human')) OR ${convertedAt("(p.id=NEW.id OR p.rowid=NEW.rowid) AND p.rowid<>OLD.rowid")}; END` },
  { name: "owner_continuity_principal_delete", sql: `CREATE TRIGGER owner_continuity_principal_delete BEFORE DELETE ON remote_principals WHEN EXISTS(SELECT 1 FROM owner_continuity_members WHERE principal_id=OLD.id) BEGIN SELECT RAISE(ABORT,'${M.converted}'); END` },
  { name: "owner_continuity_credential_insert", sql: `CREATE TRIGGER owner_continuity_credential_insert BEFORE INSERT ON principal_credentials WHEN NEW.kind='owner_session' BEGIN SELECT RAISE(ABORT,'${M.session}'); END` },
  { name: "owner_continuity_credential_update", sql: `CREATE TRIGGER owner_continuity_credential_update BEFORE UPDATE ON principal_credentials WHEN NEW.kind='owner_session' AND (OLD.kind IS NOT 'owner_session' OR NEW.status IS NOT 'revoked' OR NEW.revoked_at IS NULL) BEGIN SELECT RAISE(ABORT,'${M.session}'); END` },
]);

/** The fresh installation's record, inserted by the step itself before the tables' triggers exist. */
export const OWNER_CONTINUITY_FRESH_INSERT = `INSERT INTO owner_continuity(singleton,format,origin,owners,identity,plan_hash,recorded_at) VALUES(1,${OWNER_CONTINUITY_FORMAT},'fresh',0,NULL,NULL,strftime('%Y-%m-%dT%H:%M:%fZ','now'))`;

/**
 * `sql` is the complete text the step executes, in order, and the checksum
 * covers it. It is never executed as one script: the fresh record is inserted
 * on a fresh installation only.
 */
export const ownerContinuityMigration = {
  version: OWNER_CONTINUITY_VERSION, name: "owner-account-continuity",
  sql: [recordTable, membersTable, OWNER_CONTINUITY_FRESH_INSERT, ...ownerContinuityFenceTriggers.map(trigger => trigger.sql), ...ownerContinuityTriggers.map(trigger => trigger.sql)]
    .map(statement => `${statement};`).join("\n"),
};
export const ownerContinuityChecksum = createHash("sha256")
  .update(`${ownerContinuityMigration.version}\0${ownerContinuityMigration.name}\0${ownerContinuityMigration.sql}`).digest("hex");

/**
 * Applies step 57 inside the ordered schema transaction. `fresh` is true only
 * when that transaction began on an empty database. Safe in ordinary startup,
 * where the schema runs before the fence registers its epoch function: the
 * fresh record is written before any trigger on the tables exists, and no
 * other row is written (only `schema_migrations`, which is not fenced).
 */
export function applyOwnerContinuityMigration(database: Database.Database, fresh: boolean): void {
  // A direct call checks the step against the supported version, as initializeSchema's target does.
  schemaTarget(OWNER_CONTINUITY_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=57").get()) return;
  if (!database.inTransaction) throw new Error("Migration 57 requires the ordered schema transaction.");
  const present = database.prepare("SELECT 1 FROM sqlite_master WHERE name=?");
  if ([...ownerContinuityFenceTriggers, ...ownerContinuityTriggers].some(trigger => present.get(trigger.name))) throw new Error("Migration 57 found its own trigger before the step.");
  database.exec(recordTable);
  database.exec(membersTable);
  if (fresh) database.exec(OWNER_CONTINUITY_FRESH_INSERT);
  for (const trigger of [...ownerContinuityFenceTriggers, ...ownerContinuityTriggers]) database.exec(trigger.sql);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(57,?,?,?)")
    .run(new Date().toISOString(), ownerContinuityMigration.name, ownerContinuityChecksum);
}

// ---------------------------------------------------------------------------
// The owner identity: one value, two readers

/**
 * The fence's owner identity of an ordered list of owner IDs: null for none,
 * the ID for one, the digest of the list for more. The value and its digest
 * are those every witness format (1, 2 and the ordinary 3) has recorded since
 * schema 49; a list longer than {@link OWNER_CONTINUITY_LIMIT} has none.
 */
export function ownerIdentityOf(ids: readonly string[]): string | null {
  if (ids.length > OWNER_CONTINUITY_LIMIT) throw new OwnerContinuityError("owner_count");
  return ids.length > 1 ? hash(ids) : ids[0] ?? null;
}

/**
 * Why the owner identity cannot be read, as a bounded category (never a stored
 * value): `owner_id`, an owner principal's ID is not text of 1 to 640 bytes
 * that reads back exactly as 1 to 160 UTF-16 units; `owner_count`, more than
 * {@link OWNER_CONTINUITY_LIMIT} owners; `record`, from step 57, the
 * continuity record, its members (their IDs included) or the marker beside
 * them do not match the database.
 */
export type OwnerContinuityReason = "owner_id" | "owner_count" | "record";
/** The continuity of the owner identity cannot be established from the database: the caller fails closed. The message carries no stored value. */
export class OwnerContinuityError extends Error {
  readonly code = "owner_continuity_unavailable";
  constructor(readonly reason: OwnerContinuityReason = "record") {
    super("owner_continuity_unavailable: The recorded owner identity does not match the database; nothing is inferred from it.");
    this.name = "OwnerContinuityError";
  }
}

/**
 * The most bytes of one stored owner ID, or of the recorded identity, that
 * reaches JavaScript: the byte bound of step 57's ID columns. SQLite checks it
 * with `octet_length`, which reads only the record header, before any value
 * is read whole.
 */
const OWNER_ID_BYTES = 640;
/**
 * The most UTF-16 units of an owner ID the fence's identity accepts: the
 * witness's `ownerSchema` (1 to 160), the bound every witness format has held
 * one owner's ID to. Every ID within it also fits step 57's ID columns.
 */
const OWNER_ID_UNITS = 160;
/** SQL: `column` is text of 1 to {@link OWNER_ID_BYTES} bytes, decided from the record header alone. */
const boundedText = (column: string) => `typeof(${column})='text' AND octet_length(${column}) BETWEEN 1 AND ${OWNER_ID_BYTES}`;
/** SQL: the stored bytes of `column` when it is {@link boundedText}, otherwise NULL, so no other value is read. */
const boundedBytes = (column: string) => `CASE WHEN ${boundedText(column)} THEN CAST(${column} AS BLOB) END`;
/**
 * An owner ID (or the recorded identity) from its stored bytes, only when they
 * are exactly the UTF-8 encoding of a string of 1 to {@link OWNER_ID_UNITS}
 * UTF-16 units: a value SQLite reads as text but that is not valid UTF-8 would
 * otherwise come back with U+FFFD in place of its invalid bytes, the spelling
 * of another ID. Anything else throws {@link OwnerContinuityError}: the
 * identity is never truncated, replaced or inferred.
 */
function storedId(bytes: unknown, reason: OwnerContinuityReason): string {
  if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > OWNER_ID_BYTES) throw new OwnerContinuityError(reason);
  const text = bytes.toString("utf8");
  if (text.length > OWNER_ID_UNITS || !Buffer.from(text, "utf8").equals(bytes)) throw new OwnerContinuityError(reason);
  return text;
}

/**
 * The historical reader: every principal of kind `owner`, in SQLite's
 * `ORDER BY id` order, as the fence has read them since schema 49. Used below
 * step 57 and, from 57, while the old rows await the explicit upgrade (no
 * record yet). No principals table (below step 14): no owner.
 *
 * Bounded: an owner ID that is not text of 1 to {@link OWNER_ID_BYTES} bytes
 * is refused from the record header (`typeof`, `octet_length`) before any ID
 * is read or sorted, and the ordered read hands JavaScript only such bytes.
 * Each is then decoded exactly ({@link storedId}). Within those bounds the
 * value is the historical one: the same IDs in the same order, so the same
 * single ID or digest. Every owner a released build created has a UUID as its
 * ID, inside them. An ID outside them (not text, empty, longer, not valid
 * UTF-8), like more than {@link OWNER_CONTINUITY_LIMIT} owners, throws
 * {@link OwnerContinuityError}: the fence then trusts nothing. Other IDs the
 * account operations cannot use are the upgrade's to report
 * (`upgrade_account_id_unsupported`), with the fence trusted.
 */
export function legacyOwnerIdentity(database: Database.Database): string | null {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_principals'").get()) return null;
  if (database.prepare(`SELECT 1 FROM remote_principals WHERE kind='owner' AND NOT (${boundedText("id")}) LIMIT 1`).get()) throw new OwnerContinuityError("owner_id");
  const rows = database.prepare(`SELECT ${boundedBytes("id")} FROM remote_principals WHERE kind='owner' ORDER BY id LIMIT ${OWNER_CONTINUITY_LIMIT + 1}`).pluck().all();
  if (rows.length > OWNER_CONTINUITY_LIMIT) throw new OwnerContinuityError("owner_count");
  return ownerIdentityOf(rows.map(row => storedId(row, "owner_id")));
}

/** The record as the reader compares it: each field only in its stored type and bounds, otherwise null (`identityType` names the identity's storage class). */
interface RecordRow { format: number | null; origin: string | null; owners: number | null; identityType: string; identity: Buffer | null }
/** A member: its ID's bytes within bounds (otherwise null), and whether its principal is a human account. */
interface MemberRow { id: Buffer | null; human: number }
/**
 * The step-57 record and its members as stored, or null below step 57.
 * Refuses a step-57 database without its tables. Bounded as
 * {@link legacyOwnerIdentity}: a member ID outside the bounds is refused from
 * the record header before any is read or sorted, and the record's fields are
 * read only in their stored type and bounds.
 */
function continuityRows(database: Database.Database): { record: RecordRow | null; members: MemberRow[] } | null {
  const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('schema_migrations','owner_continuity','owner_continuity_members')").pluck().all() as string[]);
  const recorded = tables.has("schema_migrations") && Boolean(database.prepare("SELECT 1 FROM schema_migrations WHERE version=?").get(OWNER_CONTINUITY_VERSION));
  if (!recorded) {
    if (tables.has("owner_continuity") || tables.has("owner_continuity_members")) throw new OwnerContinuityError();
    return null;
  }
  if (!tables.has("owner_continuity") || !tables.has("owner_continuity_members")) throw new OwnerContinuityError();
  const records = database.prepare(`SELECT CASE WHEN typeof(format)='integer' AND format=${OWNER_CONTINUITY_FORMAT} THEN format END AS format,
      CASE WHEN typeof(origin)='text' AND origin IN ('fresh','upgrade') THEN origin END AS origin,
      CASE WHEN typeof(owners)='integer' AND owners BETWEEN 0 AND ${OWNER_CONTINUITY_LIMIT} THEN owners END AS owners,
      typeof(identity) AS identityType,${boundedBytes("identity")} AS identity
    FROM owner_continuity LIMIT 2`).all() as RecordRow[];
  if (records.length > 1) throw new OwnerContinuityError();
  if (database.prepare(`SELECT 1 FROM owner_continuity_members WHERE NOT (${boundedText("principal_id")}) LIMIT 1`).get()) throw new OwnerContinuityError();
  const members = database.prepare(`SELECT ${boundedBytes("m.principal_id")} AS id,p.kind IS 'human' AS human FROM owner_continuity_members m LEFT JOIN remote_principals p ON p.id=m.principal_id
    ORDER BY m.principal_id LIMIT ${OWNER_CONTINUITY_LIMIT + 1}`).all() as MemberRow[];
  return { record: records[0] ?? null, members };
}

/**
 * The owner identity the security fence binds, selected by schema and
 * transition:
 *
 * - below step 57, and from 57 while no record exists (the old rows of a
 *   structure-current database whose marker is pending, before the explicit
 *   upgrade converts them): {@link legacyOwnerIdentity}; a member without a
 *   record, or a complete marker without a record, is refused;
 * - from 57 with the record (after the conversion, or on a fresh
 *   installation): the recorded identity, only when the members are exactly
 *   what it records (their count, their identity recomputed in `ORDER BY id`
 *   order, each an existing human account) and no principal of kind `owner`
 *   exists. A converted account's status does not matter: disabling it is an
 *   ordinary write.
 *
 * The two readers give the same value on either side of the converting
 * COMMIT, so every witness, receipt and prepared transaction keeps comparing
 * as it did. Read-only, and bounded as {@link legacyOwnerIdentity}: no
 * owner ID, member ID or recorded identity reaches JavaScript unless it is
 * text of at most 640 bytes, and each is decoded exactly. Any inconsistency,
 * or a value outside those bounds, throws {@link OwnerContinuityError}:
 * nothing is inferred from a record that does not match, and no reader ever
 * returns an unconditional null in its place.
 */
export function readOwnerIdentity(database: Database.Database): string | null {
  const continuity = continuityRows(database);
  if (!continuity) return legacyOwnerIdentity(database);
  const { record, members } = continuity;
  if (!record) {
    if (members.length > 0) throw new OwnerContinuityError();
    if (!database.prepare("SELECT 1 FROM upgrade_marker WHERE singleton=1 AND state='pending'").get()) throw new OwnerContinuityError();
    return legacyOwnerIdentity(database);
  }
  if (record.format !== OWNER_CONTINUITY_FORMAT || (record.origin !== "fresh" && record.origin !== "upgrade") || typeof record.owners !== "number"
    || members.length !== record.owners || (record.origin === "fresh" && members.length !== 0)
    || members.some(member => member.id === null || member.human !== 1)
    || database.prepare("SELECT 1 FROM remote_principals WHERE kind='owner' LIMIT 1").get()) throw new OwnerContinuityError();
  if (record.identityType !== "null" && record.identityType !== "text") throw new OwnerContinuityError();
  const recordedIdentity = record.identityType === "null" ? null : storedId(record.identity, "record");
  // The members are as many as the record's count (at most the limit), so this is never `owner_count`.
  const identity = ownerIdentityOf(members.map(member => storedId(member.id, "record")));
  if (identity !== recordedIdentity) throw new OwnerContinuityError();
  return identity;
}

/**
 * The bounded classification shared by the upgrade's recognition and the
 * fence's maintenance (through `ownerContinuityRefusal` in
 * `security-fence.ts`): the category of the refusal of
 * {@link readOwnerIdentity} on this database, exactly when that reader throws
 * {@link OwnerContinuityError}, otherwise null. Read-only and bounded as the
 * reader; nothing is retried, repaired or written. Every other failure is not
 * this classification: it is not reported as one, and the caller's own
 * handling of the database stands as it was.
 */
export function ownerContinuityFailure(database: Database.Database): OwnerContinuityReason | null {
  try { readOwnerIdentity(database); return null; }
  catch (error) { return error instanceof OwnerContinuityError ? error.reason : null; }
}

/**
 * Validation from step 57 (see `validateDatabase`): the name of the first rule
 * a database breaks, or null.
 *
 * - With a `complete` marker the record exists (a fresh installation's or the
 *   upgrade's): an ordinary opening never admits old owner rows.
 * - With the record (complete, or pending again after a quarantine of a
 *   converted database): no principal of kind `owner`, no owner session that
 *   is not revoked with a time, and the members exactly as the fence's reader
 *   requires them.
 * - Without it (`pending` only): the old rows await the explicit upgrade and
 *   are left as they are; no member exists.
 *
 * The tables' CHECKs and the guards' presence are the schema's and recognition's.
 */
export function ownerContinuityViolation(database: Database.Database, marker: unknown): string | null {
  schemaTarget(OWNER_CONTINUITY_VERSION);
  const record = database.prepare("SELECT 1 FROM owner_continuity LIMIT 1").get();
  if (!record) {
    if (marker !== "pending" || database.prepare("SELECT 1 FROM owner_continuity_members LIMIT 1").get()) return "owner continuity";
    return null;
  }
  if (database.prepare("SELECT 1 FROM principal_credentials WHERE kind='owner_session' AND (status IS NOT 'revoked' OR revoked_at IS NULL) LIMIT 1").get()) return "owner session";
  try { readOwnerIdentity(database); } catch (error) { if (error instanceof OwnerContinuityError) return "owner continuity"; throw error; }
  return null;
}
