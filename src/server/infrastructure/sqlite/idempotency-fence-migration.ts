import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { epochFenceTriggers } from "./fence-epoch-migration";

/**
 * Step 55: the security fence covers the operations runner's idempotency
 * records (`operation_idempotency`, step 53). It is provisional until the
 * release candidate; a database migrated by an unreleased build is disposable.
 *
 * The step adds one fence trigger per event (INSERT, UPDATE, DELETE) on the
 * table, with the transaction-epoch body of step 54: every row the
 * idempotency store reserves, advances, releases, sweeps or repairs writes the
 * E1 of the owned outer transaction (`worktree_security_epoch(epoch)`), so the
 * witness binds the retained outcomes as it binds every other fenced row. An
 * acknowledged record can then no longer be rolled back by putting an earlier
 * image of the same file in place: its checkpoint is behind the witness. A
 * write without a transaction owner fails ("no such function", or the owner's
 * own refusal outside its explicit transaction).
 *
 * No historical definition changes: the step adds names no earlier step
 * created, and the coverage of 49 to 54 stays what it was at those versions
 * (`security-coverage.ts`). The step writes no row but its `schema_migrations`
 * entry. The quarantine and the upgrade still invalidate the table
 * (`invalidateOperationIdempotency`); those writes run inside the maintenance
 * transaction, whose epoch adapter answers the triggers.
 */
export const IDEMPOTENCY_FENCE_VERSION = 55;

/** The tables whose fence triggers the step adds. */
export const IDEMPOTENCY_FENCE_TABLES: readonly string[] = Object.freeze(["operation_idempotency"]);

/** The fence triggers the step adds, one per event, in the order of step 54's template. */
export const idempotencyFenceTriggers: ReadonlyArray<{ name: string; sql: string }> = epochFenceTriggers(IDEMPOTENCY_FENCE_TABLES);

/** Every statement of the step, in the order it runs. */
const statements = idempotencyFenceTriggers.map(trigger => trigger.sql);
/** `sql` is the complete text the step executes, in order, and the checksum covers it. */
export const idempotencyFenceMigration = {
  version: IDEMPOTENCY_FENCE_VERSION, name: "security-fence-operation-idempotency",
  sql: statements.map(statement => `${statement};`).join("\n"),
};
export const idempotencyFenceChecksum = createHash("sha256")
  .update(`${idempotencyFenceMigration.version}\0${idempotencyFenceMigration.name}\0${idempotencyFenceMigration.sql}`).digest("hex");

/**
 * DDL only: safe in ordinary startup, before the fence registers its function,
 * and inside the maintenance and upgrade transactions, whose acts (including
 * the idempotency invalidation) run after it.
 */
export function applyIdempotencyFenceMigration(database: Database.Database): void {
  // A direct call checks the step against the supported version, as initializeSchema's target does.
  schemaTarget(IDEMPOTENCY_FENCE_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=55").get()) return;
  for (const statement of statements) database.exec(statement);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(55,?,?,?)")
    .run(new Date().toISOString(), idempotencyFenceMigration.name, idempotencyFenceChecksum);
}
