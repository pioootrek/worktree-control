import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { epochFenceTriggers } from "./fence-epoch-migration";
import { schemaTarget } from "./migration-registry";
import { CLAIM_ACTIVE_IMMUTABLE_COLUMNS, CLAIM_SLOT_MAX_INSTANT } from "./registration-claim-slot-migration";

export const CLAIM_CUTOVER_VERSION = 61;
export const CLAIM_AUDIT_LIMIT = 256;
export const CLAIM_CLOCK_TABLES = ["registration_claim_observations"] as const;
export const claimClockFenceTriggers = epochFenceTriggers(CLAIM_CLOCK_TABLES);

// Per registration, so reading a sibling cannot advance this claim's clock.
// No observation yet means the last slot write is the lower bound.
const clockCheck = `typeof(observed_at)='integer' AND observed_at BETWEEN 0 AND ${CLAIM_SLOT_MAX_INSTANT}`;
const clock = `CREATE TABLE registration_claim_observations (
  registration_id TEXT PRIMARY KEY REFERENCES registration_claim_slots(registration_id) ON DELETE CASCADE,
  observed_at INTEGER NOT NULL CHECK(${clockCheck})
) WITHOUT ROWID`;
const immutable = CLAIM_ACTIVE_IMMUTABLE_COLUMNS.filter(column => column !== "worktree_path")
  .map(column => `NEW.${column} IS OLD.${column}`).join(" AND ");
const observed = "coalesce((SELECT observed_at FROM registration_claim_observations WHERE registration_id=OLD.registration_id),0)";

// Retain the step-60 guards. The second allowed active-to-active change is a
// switch. Its instant is in the observation row because step 60 ties changed_at
// to renewed_at, and switching must not renew or shorten a claim.
export const switchGuard = {
  name: "registration_claim_slots_update",
  sql: `CREATE TRIGGER registration_claim_slots_update BEFORE UPDATE ON registration_claim_slots BEGIN
  SELECT RAISE(ABORT,'invalid claim slot transition') WHERE NOT ifnull(
    NEW.registration_id IS OLD.registration_id AND NEW.changed_at>=OLD.changed_at AND (
      (OLD.claim_id IS NULL AND NEW.claim_id IS NOT NULL AND NEW.revision=OLD.revision+1
        AND NEW.acquired_at=NEW.changed_at AND NEW.changed_at>=${observed}
        AND NOT EXISTS(SELECT 1 FROM registration_claim_slots WHERE claim_id=NEW.claim_id))
      OR (OLD.claim_id IS NOT NULL AND NEW.claim_id IS NULL AND NEW.revision=OLD.revision+1)
      OR (OLD.claim_id IS NOT NULL AND ${immutable} AND ${observed}<OLD.expires_at AND (
        (NEW.revision=OLD.revision AND NEW.worktree_path IS OLD.worktree_path
          AND NEW.renewed_at>=max(OLD.renewed_at,${observed}) AND NEW.renewed_at<OLD.expires_at AND NEW.expires_at>=OLD.expires_at)
        OR (NEW.revision=OLD.revision+1 AND NEW.renewed_at IS OLD.renewed_at AND NEW.expires_at IS OLD.expires_at)
      ))
    ),0);
END`,
};

function guard(name: string, operation: string, condition: string, message: string) {
  return { name, sql: `CREATE TRIGGER ${name} BEFORE ${operation} WHEN ${condition} BEGIN SELECT RAISE(ABORT,'${message}'); END` };
}
const live = `EXISTS(SELECT 1 FROM registration_claim_slots s LEFT JOIN registration_claim_observations o USING(registration_id)
  WHERE s.registration_id=OLD.id AND s.claim_id IS NOT NULL AND s.expires_at>coalesce(o.observed_at,0))`;
export const claimCutoverTriggers = [
  guard("retired_reservation_insert", "INSERT ON reservations", "1", "legacy reservations retired"),
  guard("retired_reservation_update", "UPDATE ON reservations", "1", "legacy reservations retired"),
  guard("retired_human_lease_insert", "INSERT ON human_runtime_leases", "1", "legacy reservations retired"),
  guard("retired_human_lease_update", "UPDATE ON human_runtime_leases", "1", "legacy reservations retired"),
  guard("claim_clock_insert", "INSERT ON registration_claim_observations",
    "EXISTS(SELECT 1 FROM registration_claim_observations WHERE registration_id=NEW.registration_id)", "duplicate claim clock"),
  guard("claim_clock_update", "UPDATE ON registration_claim_observations",
    "NEW.registration_id IS NOT OLD.registration_id OR NEW.observed_at<OLD.observed_at", "claim clock reversal"),
  guard("claim_clock_delete", "DELETE ON registration_claim_observations",
    "EXISTS(SELECT 1 FROM registration_claim_slots WHERE registration_id=OLD.registration_id)", "claim clock still in use"),
  guard("claimed_registration_move", "UPDATE OF parent_project_id ON projects",
    `NEW.parent_project_id IS NOT OLD.parent_project_id AND ${live}`, "registration claimed"),
  guard("claimed_registration_remove", "DELETE ON projects", live, "registration claimed"),
];

const release = "UPDATE reservations SET released_at=?,released_by='system:claim-cutover' WHERE released_at IS NULL";
/**
 * SQL condition for a reservation that was active when the upgrade was planned. The plan is computed at the source and
 * again after the steps; between them step 61 releases what was active, so the second reading counts the rows that step
 * released. Without this every plan of an installation with an active claim is refused after the first change.
 * The name alone does not tell those rows: an old release stored any owner's name there. The step also gives them the
 * instant it records for itself, which no earlier release has.
 */
export const plannedActiveReservation = ({ source, schemaVersion }: { source: number; schemaVersion: number }) =>
  source < CLAIM_CUTOVER_VERSION && schemaVersion >= CLAIM_CUTOVER_VERSION
    ? `(released_at IS NULL OR (released_by IS 'system:claim-cutover'
      AND released_at IS (SELECT applied_at FROM schema_migrations WHERE version=${CLAIM_CUTOVER_VERSION})))` : "(released_at IS NULL)";
const trim = `DELETE FROM audit_events WHERE id IN (SELECT id FROM (
  SELECT id,row_number() OVER (PARTITION BY project_id ORDER BY id DESC) AS position
  FROM audit_events WHERE event_type GLOB 'claim.*') WHERE position>${CLAIM_AUDIT_LIMIT})`;
export const claimAuditIndex = "CREATE INDEX claim_audit_history ON audit_events(project_id,id DESC) WHERE event_type GLOB 'claim.*'";
const statements = [clock, claimAuditIndex, trim, `DROP TRIGGER ${switchGuard.name}`, switchGuard.sql,
  ...[...claimClockFenceTriggers, ...claimCutoverTriggers].map(trigger => trigger.sql)];
export const claimCutoverMigration = {
  version: CLAIM_CUTOVER_VERSION, name: "claim-cutover", sql: [release, ...statements].map(sql => `${sql};`).join("\n"),
};
export const claimCutoverChecksum = createHash("sha256")
  .update(`61\0${claimCutoverMigration.name}\0${claimCutoverMigration.sql}`).digest("hex");

export function applyClaimCutoverMigration(database: Database.Database): void {
  schemaTarget(CLAIM_CUTOVER_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=61").get()) return;
  if (!database.inTransaction) throw new Error("Migration 61 requires the ordered schema transaction.");
  const now = new Date().toISOString();
  // Fresh databases have no fence epoch function until ownership is established.
  // Existing work is released inside the upgrade owner's fenced transaction.
  if (database.prepare("SELECT 1 FROM reservations WHERE released_at IS NULL LIMIT 1").get()) database.prepare(release).run(now);
  for (const statement of statements) database.exec(statement);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(61,?,?,?)")
    .run(now, claimCutoverMigration.name, claimCutoverChecksum);
}

export function claimCutoverViolation(database: Database.Database): string | null {
  if (database.prepare("SELECT 1 FROM reservations WHERE released_at IS NULL LIMIT 1").get()) return "retired reservation";
  if (database.prepare(`SELECT 1 FROM registration_claim_observations WHERE NOT (${clockCheck}) LIMIT 1`).get()) return "claim observation";
  return null;
}
