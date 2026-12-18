import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { epochFenceTriggers } from "./fence-epoch-migration";

/**
 * Step 58 (D3-1b): a durable revision of every role set, for compare-and-set
 * role administration that an interleaved grant and revoke cannot fool (ABA).
 * It is provisional until the release candidate; a database migrated by an
 * unreleased build is disposable.
 *
 * A role set is the grants of one scope subject in `account_grants`:
 *
 * - `project`: every grant of one Knowledge project (all accounts, all
 *   project roles); `subject_id` is the project ID.
 * - `installation`: the installation grants of one account (the target
 *   human account); `subject_id` is that account's ID.
 *
 * `role_revisions` holds one row per subject whose set has had a grant since
 * the step: its current revision, 32 lower-case hex digits from
 * `randomblob(16)`, opaque and never derived from the set. A subject without
 * a row reads {@link ROLE_REVISION_ABSENT} (`'0'`), which therefore always
 * means an empty set that has had no grant since the step: the step writes a
 * row for every subject that holds a grant when it runs, and a row is never
 * deleted.
 *
 * Every change of a set gives its subject a new random revision, from
 * AFTER INSERT and AFTER DELETE triggers on `account_grants` (grants are
 * immutable: step 52 refuses every UPDATE, so insertion and deletion are the
 * only changes). That covers every writer, whatever it is: the role
 * administration's grant and revoke, the upgrade's authority acts, the
 * quarantine's deletion of every grant and any removal. A grant followed by
 * its revocation leaves a revision the reader has never seen, never the one
 * it read before (with 128 random bits, a repeat is not a practical event).
 *
 * The table is derived bookkeeping, never authority: nothing authorizes from
 * it, no role, account or scope is read from it, and it names no grant. Its
 * rows are written only by the step's own backfill and by the triggers; guard
 * triggers refuse a second row for a subject, any change of a subject, an
 * UPDATE that keeps the revision, and every DELETE. Like the other guards,
 * they hold against application defects, not against a raw rewrite of the
 * file, `DROP TRIGGER` or a restore of an older database.
 *
 * The table is fenced (the step-54 epoch body, as steps 55 and 57 add it): a
 * revision changes only in a transaction whose grant write already advanced
 * the checkpoint, and the trigger's own write calls the same epoch function.
 *
 * From step 58 `validateDatabase` refuses a row outside its shape and a
 * subject that holds a grant without a row (see {@link roleRevisionViolation}).
 */
export const ROLE_REVISION_VERSION = 58;
/** What the role administration reads for a subject without a row: an empty set that has had no grant since step 58. */
export const ROLE_REVISION_ABSENT = "0";
/** A stored revision: 32 lower-case hex digits (128 random bits). */
export const ROLE_REVISION_PATTERN = /^[0-9a-f]{32}$/;
/** The two scope kinds of a role set, as `account_grants.scope_kind` stores them. */
export const ROLE_REVISION_SCOPES = Object.freeze(["project", "installation"] as const);
export type RoleRevisionScope = typeof ROLE_REVISION_SCOPES[number];

/** Fence coverage added by step 58. The frozen schema-49 list is not extended. */
export const ROLE_REVISION_SECURITY_TABLES: readonly string[] = Object.freeze(["role_revisions"]);
/** The fence triggers the step adds, one per event, with the transaction-epoch body of step 54. */
export const roleRevisionFenceTriggers: ReadonlyArray<{ name: string; sql: string }> = epochFenceTriggers(ROLE_REVISION_SECURITY_TABLES);

/** IDs as the contracts bound them (at most 160 characters, no NUL), stored as text: the check `account_grants` applies to its IDs (step 52). */
const idCheck = (column: string) => `typeof(${column})='text' AND length(CAST(${column} AS BLOB)) BETWEEN 1 AND 640 AND instr(CAST(${column} AS BLOB),X'00')=0 AND length(${column})<=160`;
/**
 * A revision: exactly 32 lower-case hex ASCII digits, stored as text. SQLite's
 * text `length` and `GLOB` stop at the first NUL character, so a 32-byte value
 * with a NUL anywhere would pass a byte count and `GLOB` alone. The bytes are
 * therefore counted and searched for NUL as a BLOB, where neither stops; the
 * character count must equal the byte count (ASCII only); and only then does
 * `GLOB`, reading the whole value, limit every character to `0-9a-f`.
 */
const revisionCheck = (column: string) => `typeof(${column})='text' AND length(CAST(${column} AS BLOB))=32 AND instr(CAST(${column} AS BLOB),X'00')=0 AND length(${column})=32 AND NOT ${column} GLOB '*[^0-9a-f]*'`;
/** A new revision: 128 random bits as 32 lower-case hex digits. */
const NEW_REVISION = "lower(hex(randomblob(16)))";
/** The subject of a grant row (`row` is `NEW`, `OLD` or a table alias): its project for a project grant, its account for an installation grant. */
const subjectOf = (row: string) => `CASE ${row}.scope_kind WHEN 'project' THEN ${row}.project_id ELSE ${row}.account_id END`;

/**
 * Keyed by subject, without a rowid, so no statement can address a row other
 * than by its subject (no rowid to name in a replacing insert).
 */
const table = `CREATE TABLE role_revisions (
  scope_kind TEXT NOT NULL CHECK(typeof(scope_kind)='text' AND scope_kind IN ('project','installation')),
  subject_id TEXT NOT NULL CHECK(${idCheck("subject_id")}),
  revision TEXT NOT NULL CHECK(${revisionCheck("revision")}),
  PRIMARY KEY(scope_kind,subject_id)
) WITHOUT ROWID`;
/**
 * The backfill: one new revision for every subject that holds a grant when the
 * step runs, so that an absent row always means an empty set. `GROUP BY`
 * yields one row per subject, so each gets one random value. Runs before any
 * trigger on the table exists.
 */
const backfill = `INSERT INTO role_revisions(scope_kind,subject_id,revision) SELECT scope_kind,${subjectOf("account_grants")},${NEW_REVISION} FROM account_grants GROUP BY 1,2`;

/** The refusals of the guard triggers, as SQLite reports them. */
export const ROLE_REVISION_GUARD_MESSAGES = Object.freeze({
  insert: "a role revision is written once per subject",
  update: "a role revision only advances to a new value of the same subject",
  delete: "role revisions are never deleted",
});
const M = ROLE_REVISION_GUARD_MESSAGES;
/** One new revision for the subject of `row`: the existing row advances, or the first one is written. */
const advance = (row: string) => `UPDATE role_revisions SET revision=${NEW_REVISION} WHERE scope_kind=${row}.scope_kind AND subject_id=${subjectOf(row)};
  INSERT INTO role_revisions(scope_kind,subject_id,revision) SELECT ${row}.scope_kind,${subjectOf(row)},${NEW_REVISION}
    WHERE NOT EXISTS(SELECT 1 FROM role_revisions WHERE scope_kind=${row}.scope_kind AND subject_id=${subjectOf(row)});`;

/**
 * The step's own triggers, in the order it creates them. Each refusal is
 * RAISE(ABORT), which no conflict clause can turn into IGNORE or REPLACE.
 *
 * - `role_revisions_insert`: a second row for a subject is refused before any
 *   conflict resolution, so `INSERT OR REPLACE` cannot rewrite a revision.
 * - `role_revisions_update`: a revision changes only to a different value, of
 *   the same subject.
 * - `role_revisions_delete`: never; a deleted row would read `'0'` again.
 * - `role_revisions_grant_insert`, `role_revisions_grant_delete`: every grant
 *   inserted or deleted advances the revision of its subject. The UPDATE runs
 *   first; the INSERT writes the first row only when none exists, so neither
 *   statement ever meets a conflict, whatever conflict clause the grant's own
 *   statement carries.
 */
export const roleRevisionTriggers: ReadonlyArray<{ name: string; sql: string }> = Object.freeze([
  { name: "role_revisions_insert", sql: `CREATE TRIGGER role_revisions_insert BEFORE INSERT ON role_revisions BEGIN SELECT RAISE(ABORT,'${M.insert}') WHERE EXISTS(SELECT 1 FROM role_revisions WHERE scope_kind=NEW.scope_kind AND subject_id=NEW.subject_id); END` },
  { name: "role_revisions_update", sql: `CREATE TRIGGER role_revisions_update BEFORE UPDATE ON role_revisions BEGIN SELECT RAISE(ABORT,'${M.update}') WHERE NEW.scope_kind IS NOT OLD.scope_kind OR NEW.subject_id IS NOT OLD.subject_id OR NEW.revision IS OLD.revision; END` },
  { name: "role_revisions_delete", sql: `CREATE TRIGGER role_revisions_delete BEFORE DELETE ON role_revisions BEGIN SELECT RAISE(ABORT,'${M.delete}'); END` },
  { name: "role_revisions_grant_insert", sql: `CREATE TRIGGER role_revisions_grant_insert AFTER INSERT ON account_grants BEGIN ${advance("NEW")} END` },
  { name: "role_revisions_grant_delete", sql: `CREATE TRIGGER role_revisions_grant_delete AFTER DELETE ON account_grants BEGIN ${advance("OLD")} END` },
]);

/** Every statement of the step, in the order it runs: the table, its backfill, then the fence triggers and the step's own. */
const statements = [table, backfill, ...roleRevisionFenceTriggers.map(trigger => trigger.sql), ...roleRevisionTriggers.map(trigger => trigger.sql)];
/** `sql` is the complete text the step executes, in order, and the checksum covers it. */
export const roleRevisionMigration = {
  version: ROLE_REVISION_VERSION, name: "role-set-revisions",
  sql: statements.map(statement => `${statement};`).join("\n"),
};
export const roleRevisionChecksum = createHash("sha256")
  .update(`${roleRevisionMigration.version}\0${roleRevisionMigration.name}\0${roleRevisionMigration.sql}`).digest("hex");

/**
 * Applies step 58 inside the ordered schema transaction. Safe in ordinary
 * startup, where the schema runs before the fence registers its epoch
 * function: the backfill writes only into the new table before any trigger on
 * it exists, and the triggers on `account_grants` fire only on a later write
 * of a grant, which needs the epoch function for its own fence trigger anyway.
 */
export function applyRoleRevisionMigration(database: Database.Database): void {
  // A direct call checks the step against the supported version, as initializeSchema's target does.
  schemaTarget(ROLE_REVISION_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=58").get()) return;
  if (!database.inTransaction) throw new Error("Migration 58 requires the ordered schema transaction.");
  const present = database.prepare("SELECT 1 FROM sqlite_master WHERE name=?");
  if ([...roleRevisionFenceTriggers, ...roleRevisionTriggers].some(trigger => present.get(trigger.name))) throw new Error("Migration 58 found its own trigger before the step.");
  for (const statement of statements) database.exec(statement);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(58,?,?,?)")
    .run(new Date().toISOString(), roleRevisionMigration.name, roleRevisionChecksum);
}

/**
 * Validation from step 58 (see `validateDatabase`): the name of the first rule
 * a database breaks, or null.
 *
 * - `role revision shape`: a row whose scope kind, subject ID or revision is
 *   not what the table's CHECKs allow (stored type included, and a NUL
 *   anywhere in a revision that `GLOB` alone would not see).
 * - `role revision missing`: a subject that holds a grant has no row, so its
 *   set would read as `'0'`, the revision of an empty set.
 *
 * A row for a subject without a grant is ordinary: its set was emptied.
 */
export function roleRevisionViolation(database: Database.Database): string | null {
  schemaTarget(ROLE_REVISION_VERSION);
  const not = (check: string) => `NOT ifnull(${check},0)`;
  if (database.prepare(`SELECT 1 FROM role_revisions WHERE ${not("typeof(scope_kind)='text' AND scope_kind IN ('project','installation')")}
      OR ${not(idCheck("subject_id"))} OR ${not(revisionCheck("revision"))} LIMIT 1`).get()) return "role revision shape";
  if (database.prepare(`SELECT 1 FROM account_grants g WHERE NOT EXISTS(SELECT 1 FROM role_revisions r WHERE r.scope_kind=g.scope_kind AND r.subject_id=${subjectOf("g")}) LIMIT 1`).get()) return "role revision missing";
  return null;
}
