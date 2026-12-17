import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { SECURITY_TABLES } from "./security-fence-migration";
import { UPGRADE_MARKER_SECURITY_TABLES } from "./upgrade-marker-migration";
import { PROJECT_MAPPING_SECURITY_TABLES } from "./mapping-structure-migration";
import { ACCOUNT_GRANTS_SECURITY_TABLES } from "./account-grants-migration";

/**
 * Step 54: one epoch per explicit outer transaction. It is provisional until
 * the release candidate; a database migrated by an unreleased build is
 * disposable.
 *
 * The step replaces, by name, every fence trigger that steps 49 to 52 created.
 * Each old body announced the write through `worktree_security_pending()` and
 * then wrote a new random epoch for every row. The new body asks the owner of
 * the open transaction for its epoch instead:
 * `worktree_security_epoch(epoch)` receives the checkpoint's current epoch and
 * returns the transaction's fresh E1, which every fenced row of that
 * transaction writes. The function is registered only by an explicit
 * transaction owner (the ordinary `SecurityFence` or the maintenance and
 * upgrade adapter); without one the statement fails with "no such function",
 * and the owner itself refuses a write outside its own explicit transaction.
 * The `CHECK` of `security_checkpoint.epoch` still refuses anything but 64
 * lower-case hex digits.
 *
 * Historical definitions are not edited: the frozen schema-49 list and the
 * additions of 50 to 52 stay what they were at their versions, and recognition
 * selects exactly one definition per name (`security-coverage.ts`). The step
 * changes no other trigger and writes no row but its `schema_migrations` entry.
 */
export const FENCE_EPOCH_VERSION = 54;
/** The epoch function the step-54 triggers call. */
export const FENCE_EPOCH_FUNCTION = "worktree_security_epoch";

/** Every table whose fence trigger the step replaces: the fence coverage of 49 to 52, in that order. */
export const FENCE_EPOCH_TABLES: readonly string[] = Object.freeze([
  ...SECURITY_TABLES, ...UPGRADE_MARKER_SECURITY_TABLES, ...PROJECT_MAPPING_SECURITY_TABLES, ...ACCOUNT_GRANTS_SECURITY_TABLES,
]);

/**
 * The transaction-epoch fence triggers of `tables`, one per table and event
 * (INSERT, UPDATE, DELETE), in that order. Step 54 uses it for its
 * replacements and step 55 for its additions; the text is part of each step's
 * checksum, so it never changes.
 */
export function epochFenceTriggers(tables: readonly string[]): ReadonlyArray<{ name: string; sql: string }> {
  return Object.freeze(tables.flatMap(table => ["INSERT", "UPDATE", "DELETE"].map(event => ({
    name: `security_${table}_${event.toLowerCase()}`,
    sql: `CREATE TRIGGER security_${table}_${event.toLowerCase()} BEFORE ${event} ON ${table} BEGIN UPDATE security_checkpoint SET epoch=${FENCE_EPOCH_FUNCTION}(epoch) WHERE singleton=1; END`,
  }))));
}

/** The effective fence triggers from step 54 on, one per table and event, in the historical order. */
export const fenceEpochTriggers: ReadonlyArray<{ name: string; sql: string }> = epochFenceTriggers(FENCE_EPOCH_TABLES);

/** Every statement of the step, in the order it runs: each old trigger is dropped (it must exist) and its replacement created. */
const statements = fenceEpochTriggers.flatMap(trigger => [`DROP TRIGGER ${trigger.name}`, trigger.sql]);
/** `sql` is the complete text the step executes, in order, and the checksum covers it. */
export const fenceEpochMigration = {
  version: FENCE_EPOCH_VERSION, name: "security-fence-transaction-epoch",
  sql: statements.map(statement => `${statement};`).join("\n"),
};
export const fenceEpochChecksum = createHash("sha256")
  .update(`${fenceEpochMigration.version}\0${fenceEpochMigration.name}\0${fenceEpochMigration.sql}`).digest("hex");

/**
 * DDL only: safe in ordinary startup, before the fence registers its function,
 * and inside the maintenance and upgrade transactions, whose acts run after it.
 */
export function applyFenceEpochMigration(database: Database.Database): void {
  // A direct call checks the step against the supported version, as initializeSchema's target does.
  schemaTarget(FENCE_EPOCH_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=54").get()) return;
  for (const statement of statements) database.exec(statement);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(54,?,?,?)")
    .run(new Date().toISOString(), fenceEpochMigration.name, fenceEpochChecksum);
}
