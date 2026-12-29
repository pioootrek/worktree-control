import { existsSync, lstatSync } from "node:fs";
import type Database from "better-sqlite3";
import { z } from "zod";
import type { AppPaths } from "../../paths";
import { acquireControllerLock, ControllerAlreadyRunningError, type ControllerLock } from "../../controller-lock";
import { refuseCompletedLegacyPolicy } from "./authentication-policy-record";
import { BACKUP_LIMITS, hashFile } from "./backup-validation";
import { OwnerContinuityInvariantError } from "./database-validation";
import { SECURITY_FENCE_SCHEMA_VERSION } from "./migration-registry";
import { OPERATION_IDEMPOTENCY_VERSION } from "./operation-idempotency-migration";
import { OPERATOR_PRINCIPAL_VERSION, operatorCollision } from "./operator-principal-migration";
import { OwnedSqliteDatabase, UnfinishedRestoreError } from "./owned-database";
import { OWNER_CONTINUITY_VERSION } from "./owner-continuity-migration";
import { ownerContinuityRefusal, SecurityFence } from "./security-fence";
import { OWNER_CONTINUITY_NEXT_STEP, UpgradeError, UpgradeOwnerContinuityOpeningError, type UpgradeNextStep, type UpgradeState } from "./upgrade-contract";
import { readUpgradeMarker, UPGRADE_NEXT_STEP, upgradeState, type UpgradeMarkerState } from "./upgrade-state";

/**
 * What the two explicit offline runs on an inspection-only owner share: the
 * upgrade (`upgrade-maintenance.ts`) and the project ID repair
 * (`project-id-repair-maintenance.ts`). It takes both locks, recognises the
 * state and compares bytes; it proposes, publishes and writes nothing. Only
 * those two modules import it.
 */

/** The input of an `apply`: the hash of the plan the operator approved. */
export const maintenanceCommandSchema = z.object({ expect: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
/** The input of a paged listing: neither field on the first page, both on a later one. */
export const maintenancePageSchema = z.object({ offset: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(), expect: maintenanceCommandSchema.shape.expect.optional() }).strict()
  .refine(request => (request.offset === undefined) === (request.expect === undefined));

export interface UpgradeStatus {
  state: UpgradeState;
  nextStep: UpgradeNextStep;
  /** The database's schema version and the target of this run. */
  schemaVersion: number;
  target: number;
  /** `SecurityFence.preflight` over the database, its WAL and the witness. */
  preflight: string;
  marker: UpgradeMarkerState;
  /** The hash of the plan the `complete` marker records; null on a fresh installation. */
  appliedPlan: string | null;
}
/**
 * The four states, from the fence's own verdict, the marker and the schema
 * version (read-only), as `upgrade-state.ts` defines them: `current` needs a
 * trusted fence, a `complete` marker and the requested target reached (the
 * upgrade's targets are 50 and above). A trusted database below the target is
 * `upgrade_needed` whatever its marker says, so a completed step-50 database
 * still plans and runs the steps up to 51. A database above the target never
 * gets here: the ownership's schema ceiling is the target, and it refuses a
 * newer schema as unrecognised before any state is read.
 */
export function recognizeUpgrade(path: string, database: Database.Database, schemaVersion: number, target: number): UpgradeStatus {
  const fence = SecurityFence.preflight(path, database, schemaVersion);
  const { marker, appliedPlan } = readUpgradeMarker(database, schemaVersion);
  // A confirmed witness with an earlier recovery receipt is trusted like any
  // other: `SecurityFence.preflight` decides trust, and nothing here refines it.
  const state = upgradeState(fence, marker, schemaVersion, target);
  return { state, nextStep: fencedStep(path, database, schemaVersion, target, state), schemaVersion, target, preflight: fence.preflight, marker, appliedPlan };
}
/**
 * The next step of a state. A fenced database whose witness is an exact
 * prepared candidate that the next ordinary start confirms (inspection's
 * `automatic` recovery: no pending restore, handoff or upgrade, the current
 * schema with a complete marker) needs that start, never the quarantine of
 * `auth fence resume`; every other fenced state keeps the explicit recovery.
 *
 * From target 57, a pre-fence or fenced database whose owner identity the
 * versioned owner reader refuses (`ownerContinuityRefusal`) can be neither
 * established nor resumed: its next step is {@link OWNER_CONTINUITY_NEXT_STEP}.
 * A reserved-operator collision keeps its priority (inspect refuses it after
 * recognition, and `auth fence resume` or `establish` refuses it first), as
 * does a collision that cannot be checked. The state itself is the fence's.
 * Both inspections are read-only and bounded, and never throw.
 */
function fencedStep(path: string, database: Database.Database, schemaVersion: number, target: number, state: UpgradeState): UpgradeNextStep {
  if (state === "fenced" && SecurityFence.inspectWitness(path, database, schemaVersion, target).recovery === "automatic") return "start the controller";
  if ((state === "pre_fence" || state === "fenced") && !collisionPossible(database, target) && ownerContinuityRefusal(database, target)) return OWNER_CONTINUITY_NEXT_STEP;
  return UPGRADE_NEXT_STEP[state];
}
/** Whether a reserved-operator collision exists at a target from step 56 on, or cannot be ruled out because the check failed. */
function collisionPossible(database: Database.Database, target: number): boolean {
  if (target < OPERATOR_PRINCIPAL_VERSION) return false;
  try { return operatorCollision(database) !== null; } catch { return true; }
}
/**
 * The supported sources of an upgrade to step 53 or above are the released 49
 * and a database whose marker a quarantine or establishment set to pending. A
 * trusted database completed at an intermediate schema (from 50 to the one
 * below the target: 50 to 52 at target 53, 50 to 53 at target 54, 50 to 54 at
 * target 55, 50 to 55 at target 56, 50 to 56 at target 57, 50 to 57 at target 58, 50 to 58
 * at target 59, 50 to 59 at target 60) was built
 * by an unreleased integration build: it is disposable, and the target-only
 * mapping and authority acts must not run on it a second time. It is refused
 * here, after recognition and before any proposal, plan file or backup. An
 * untrusted fence keeps its own next step, and a pending marker its proposal.
 */
export function refuseIntermediate(status: UpgradeStatus): void {
  if (status.state === "upgrade_needed" && status.marker === "complete" && status.target >= OPERATION_IDEMPOTENCY_VERSION
    && status.schemaVersion > SECURITY_FENCE_SCHEMA_VERSION && status.schemaVersion < status.target) {
    throw new UpgradeError("upgrade_intermediate_schema", "none", false, "upgrade_needed");
  }
}
/**
 * {@link recognizeUpgrade} for what reads the rows of a trusted database only,
 * `upgrade_needed` or `current`. Refuses every other state with its next step,
 * and a database completed at an unsupported schema or policy as the upgrade does.
 */
export function recognizeTrusted(path: string, database: Database.Database, schemaVersion: number, target: number): UpgradeStatus & { state: "current" | "upgrade_needed" } {
  const status = recognizeUpgrade(path, database, schemaVersion, target), { state } = status;
  if (state !== "current" && state !== "upgrade_needed") throw new UpgradeError("upgrade_wrong_state", status.nextStep, false, state);
  if (state === "current") refuseCompletedLegacyPolicy(database, target);
  refuseIntermediate(status);
  return { ...status, state };
}
/** The fence's checkpoint row. */
export function securityCheckpoint(database: Database.Database): { installation: string; epoch: string } {
  return database.prepare("SELECT installation,epoch FROM security_checkpoint WHERE singleton=1").get() as { installation: string; epoch: string };
}
/**
 * Both singleton locks, as the fence maintenance takes them, but inspection-only
 * on the database: nothing is recovered or normalised. An unfinished restore is
 * refused as `fenced`; `auth fence inspect` completes it (its ordinary ownership
 * recovers the restore) and reports the preflight for the resume that follows.
 * From target 57, step 57's `owner continuity` or `owner session` invariant
 * refusing this opening is {@link UpgradeOwnerContinuityOpeningError}; every other failure of the
 * opening, and every later one, is as it was. The caller releases.
 */
export function acquireMaintenanceOwnership(paths: AppPaths, target: number): { lock: ControllerLock; owner: OwnedSqliteDatabase } {
  let lock: ControllerLock;
  try { lock = acquireControllerLock(paths.controllerLockPath); } catch (error) {
    if (error instanceof ControllerAlreadyRunningError) throw new UpgradeError("upgrade_owner_running", "stop the controller");
    throw error;
  }
  try { return { lock, owner: new OwnedSqliteDatabase(paths.databasePath, false, target, { inspectOnly: true }) }; } catch (error) {
    lock.release();
    if (error instanceof ControllerAlreadyRunningError) throw new UpgradeError("upgrade_owner_running", "stop the controller");
    if (error instanceof UnfinishedRestoreError) throw new UpgradeError("upgrade_restore_unfinished", "auth fence inspect", false, "fenced");
    if (target >= OWNER_CONTINUITY_VERSION && error instanceof OwnerContinuityInvariantError) throw new UpgradeOwnerContinuityOpeningError(error);
    throw error;
  }
}
export function releaseMaintenanceOwnership(lock: ControllerLock, owner: OwnedSqliteDatabase): void {
  // Do not release controller ownership if closing SQLite failed.
  owner.close();
  lock.release();
}
/**
 * The bytes of the database and its WAL. A missing and an empty WAL are the same
 * state: SQLite's read-only open creates an empty WAL when none exists. Opening
 * and reading through a writable connection changes neither file (only its
 * close checkpoints), so the value is comparable across the reopen.
 */
export function sourceImage(path: string): string {
  const wal = `${path}-wal`;
  return JSON.stringify([hashFile(path, BACKUP_LIMITS.fileBytes), existsSync(wal) && lstatSync(wal).size > 0 ? hashFile(wal, BACKUP_LIMITS.fileBytes) : "empty"]);
}

/**
 * After a failed publication of the pending witness, under the ownership still
 * held: true only when the fence is still trusted and the preflight (database,
 * WAL and witness bytes) still equals the plan's base. A rename that happened
 * before a failed directory sync leaves a pending witness, so this is false.
 */
export function witnessUnchanged(path: string, database: Database.Database, source: number, target: number, base: string): boolean {
  try {
    const status = recognizeUpgrade(path, database, source, target);
    return status.state === "upgrade_needed" && status.preflight === base;
  } catch { return false; }
}
