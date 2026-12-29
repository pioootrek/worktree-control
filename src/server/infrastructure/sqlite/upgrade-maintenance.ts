import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import type { AppPaths } from "../../paths";
import { maintenanceBackupCategory } from "../../maintenance-backup-failure";
import { SecurityFence, securityFenceBinding } from "./security-fence";
import { ReopenedDatabaseChangedError } from "./owned-database";
import { assertDurability, configureDurability, validateDatabase } from "./database-validation";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { bindMaintenanceBackup, type BoundBackup, type MaintenanceBackup, type MaintenanceBackupSource } from "./backup-binding";
import { rehearsalReport, rehearseMaintenance } from "./maintenance-rehearsal";
import { rehearsalGuidance } from "./maintenance-scratch";
import {
  canonicalJson, describeUpgradeActs, executeUpgradeActs, normaliseUpgradeDecisions, proposeUpgrade, readUpgradePlan, removeUpgradePlan, structuralSteps,
  UPGRADE_PLAN_FORMAT, UPGRADE_PLAN_KIND, UPGRADE_PLAN_LIMITS, UpgradeError, upgradePlanPath, upgradeTarget, validateUpgradeProposal, writeUpgradePlan,
  type UpgradeAct, type UpgradePlan,
} from "./upgrade-plan";
import { boundedFindings, PROJECT_IDS_NEXT_STEP, type UpgradeFinding, type UpgradeFindings } from "./upgrade-contract";
import {
  acquireMaintenanceOwnership, maintenanceCommandSchema, maintenancePageSchema, recognizeTrusted, recognizeUpgrade, refuseIntermediate, releaseMaintenanceOwnership, securityCheckpoint,
  sourceImage, witnessUnchanged, type UpgradeStatus,
} from "./maintenance-ownership";
import { inspectProjectIds, refuseNonConformingProjectIds, scanProjectIds, type ProjectIdReport } from "./upgrade-project-ids";
import { PROJECT_CREATION_PROJECT_LIMIT } from "./project-creation-queries";
import { invalidateOperationIdempotency, OPERATION_IDEMPOTENCY_VERSION } from "./operation-idempotency-migration";
import { OPERATOR_PRINCIPAL_VERSION } from "./operator-principal-migration";
import { refuseOperatorCollision } from "./operator-upgrade-acts";
import { OWNER_CONTINUITY_VERSION } from "./owner-continuity-migration";
import { refuseUnsupportedAccountIds } from "./account-upgrade-acts";
import { refuseCompletedLegacyPolicy } from "./authentication-policy-record";
import { requireRepairEvidence } from "./project-id-repair-upgrade-acts";
export type { UpgradeStatus } from "./maintenance-ownership";

/**
 * The explicit offline upgrade: `upgrade inspect` writes the plan the operator
 * reads, `upgrade apply --expect <plan hash>` executes exactly that plan, and
 * `project-ids inspect` lists the project IDs that stop both. Only
 * the composition in `src/server/bootstrap/upgrade-maintenance.ts` calls it,
 * for those CLI commands. The repair of such IDs is
 * `project-id-repair-maintenance.ts`; both use `maintenance-ownership.ts`.
 * The protocol, its states and its failure table are
 * in `docs/architecture.md`. Every entry point refuses as unsupported before
 * any lock or file unless the schema target is at least 50 and at most the
 * supported version.
 *
 * All three commands take ownership inspection-only: an unfinished restore is
 * refused, never recovered, and no file mode is normalised. `apply` switches to
 * writing only after its pending witness, through
 * `OwnedSqliteDatabase.enableVerifiedWrites`.
 */

export interface UpgradeInspection extends UpgradeStatus {
  /**
   * Present only in `upgrade_needed` when every Knowledge project ID conforms: the plan written, its hash, the
   * decisions as normalised and stored in it, the operator's lines for its
   * acts and review, and the review itself (by domain).
   */
  plan?: UpgradePlan;
  planHash?: string;
  decisions?: Record<string, unknown>;
  acts?: string[];
  review?: Record<string, unknown>;
  /**
   * Present in `upgrade_needed` and `current` only: the Knowledge project IDs
   * outside the contract grammar, outside the plan and its hash (see
   * `upgrade-project-ids.ts`). In `upgrade_needed` any such ID stops the
   * proposal: there is no plan, and `nextStep` is `project-ids inspect`.
   */
  projectIds?: ProjectIdReport;
}
/** Which page of `project-ids inspect`: the first without both fields, otherwise `nextOffset` and `preflight` of an earlier page. */
export interface ProjectIdInspectionRequest { offset?: number; expect?: string }
/** One page of the Knowledge project IDs outside the contract grammar. */
export interface ProjectIdInspection {
  /** Only a trusted database is read. */
  state: "current" | "upgrade_needed";
  schemaVersion: number;
  target: number;
  /** As {@link UpgradeStatus.preflight}; pages with the same value describe the same bytes. */
  preflight: string;
  /** Every Knowledge project, active and archived, whatever its ID. */
  totalProjects: number;
  /** Whether there are more projects than the project listing returns; information only, nothing is refused for it here. */
  listingLimitExceeded: boolean;
  /** How many IDs outside the grammar come before this page. */
  offset: number;
  /** The `offset` of the next page; null on the last one. */
  nextOffset: number | null;
  /** This page's entries under the complete count; see {@link ProjectIdReport} and, for when an ID is safe to copy, its entries. */
  projectIds: ProjectIdReport;
}
/** The upgrade's names for the shared maintenance backup (see `backup-binding.ts`). */
export type UpgradeBackupSource = MaintenanceBackupSource;
/**
 * Writes the pre-upgrade backup (the composition passes `createControllerBackup`
 * with its destination) and returns its root and manifest. The upgrade accepts
 * the tree only as a copy of this source made in this run (see
 * `takeBoundBackup`) and validates it itself at the target ceiling before
 * changing anything.
 */
export type UpgradeBackup = MaintenanceBackup;
export interface UpgradeApplyResult {
  state: "current";
  /** True when the database already recorded this plan: nothing changed in this run. */
  alreadyApplied: boolean;
  planHash: string;
  /** This run's upgrade receipt; null when already applied. */
  receipt: string | null;
  /** The validated pre-upgrade backup; null when already applied. */
  backup: string | null;
  /** Whether no plan file remains; false only when removing the executed plan failed (or, when already applied, a plan file is left). */
  planRemoved: boolean;
  schemaVersion: number;
}

/**
 * The act list of the existing plan file when it was written for this same
 * database state and these decisions (equal binding, installation, base,
 * source, target, steps and decisions), so its generated project IDs are
 * reused and a repeated inspect gives the same hash; otherwise null. A missing,
 * unreadable or foreign plan is simply not reused (writing then decides
 * whether the directory is usable).
 */
function reusableActs(path: string, header: Omit<UpgradePlan, "acts" | "review">): readonly UpgradeAct[] | null {
  try {
    const { plan } = readUpgradePlan(path);
    const { acts: _acts, review: _review, ...previous } = plan;
    void _acts; void _review;
    return canonicalJson(previous) === canonicalJson(header) ? plan.acts : null;
  } catch { return null; }
}

/**
 * Offline. Reads the database and the witness, writes neither. Recognises the
 * state; only in `upgrade_needed` it writes the plan (replacing any earlier
 * one) and returns it with its hash, its normalised decisions, the operator's
 * lines and the review. In every other state it writes nothing and reports the
 * operator's next step. In `upgrade_needed` and `current` it also reports the
 * Knowledge project IDs outside the contract grammar; in `upgrade_needed` one
 * such ID means no proposal and no plan, and an earlier plan file stays as it
 * was (`upgrade apply` refuses on its own before reading it). A `current`
 * database whose project IDs were repaired must still hold the verified
 * evidence and every import origin (`upgrade_project_repair_evidence`). SQLite's read-only open may still create an empty WAL
 * and its shared-memory file beside a database that has none.
 *
 * `decisions` are the operator's (see `mapping-upgrade-acts.ts` and, for the
 * confirmed conversion of a legacy authentication mode, `authentication-upgrade-acts.ts`); their shape is
 * checked before any lock or file, and at a target without act domains (50) any
 * decision is refused. A refusal of the decisions, a stop of the proposal or a
 * plan beyond its limits writes no plan and leaves an existing plan file as it
 * was; the error names the offending rows (bounded).
 */
export function inspectSqliteUpgrade(paths: AppPaths, target?: number, decisions?: unknown): UpgradeInspection {
  const version = upgradeTarget(target);
  const normalised = normaliseUpgradeDecisions(decisions, version);
  const { lock, owner } = acquireMaintenanceOwnership(paths, version);
  try {
    const path = owner.canonicalPath, source = owner.inspection.version;
    const status = recognizeUpgrade(path, owner.database, source, version);
    if (status.state === "current") {
      refuseCompletedLegacyPolicy(owner.database, version);
      requireRepairEvidence(owner.database, "current");
      return { ...status, projectIds: inspectProjectIds(owner.database) };
    }
    // Step 56: a principal holding the reserved operator ID is reported here, before any
    // plan, backup or witness, also when the database first needs the fence's establishment
    // or resume, which would refuse it: the next step is its migration, not those commands.
    if (version >= OPERATOR_PRINCIPAL_VERSION && (status.state === "pre_fence" || status.state === "fenced")) refuseOperatorCollision(owner.database, status.state);
    if (status.state !== "upgrade_needed") return status;
    refuseIntermediate(status);
    // Step 56: a principal holding the reserved operator ID stops the plan before anything is proposed or written.
    if (version >= OPERATOR_PRINCIPAL_VERSION) refuseOperatorCollision(owner.database, status.state);
    // Step 57: an account ID the account operations cannot use (an owner's included, which becomes a human account) stops the plan the same way.
    if (version >= OWNER_CONTINUITY_VERSION) refuseUnsupportedAccountIds(owner.database, status.state);
    // After the refusals above and before anything is proposed, reused or written.
    const projectIds = inspectProjectIds(owner.database);
    if (projectIds.count > 0) return { ...status, nextStep: PROJECT_IDS_NEXT_STEP, projectIds };
    const header = {
      kind: UPGRADE_PLAN_KIND, format: UPGRADE_PLAN_FORMAT, binding: securityFenceBinding(path), installation: securityCheckpoint(owner.database).installation,
      base: status.preflight, source, target: version, steps: structuralSteps(source, version), decisions: normalised,
    } as const;
    const proposal = proposeUpgrade(owner.database, { schemaVersion: source, source, target: version }, normalised, reusableActs(path, header), true);
    const plan: UpgradePlan = { ...header, acts: proposal.acts, review: proposal.review };
    // Refused, never truncated: the envelope adds the hash and a few bytes to the canonical payload.
    if (Buffer.byteLength(canonicalJson(plan), "utf8") + 256 > UPGRADE_PLAN_LIMITS.bytes) {
      throw new UpgradeError("upgrade_plan_bounds", "upgrade inspect", false, undefined, { findings: [{ table: "plan", id: "bytes", problem: `the plan exceeds ${UPGRADE_PLAN_LIMITS.bytes} bytes` }], count: 1, truncated: false });
    }
    const planHash = writeUpgradePlan(path, plan);
    return { ...status, plan, planHash, decisions: normalised, acts: describeUpgradeActs(plan), review: proposal.review, projectIds };
  } finally { releaseMaintenanceOwnership(lock, owner); }
}

/**
 * Offline and read-only: one page of the Knowledge project IDs outside the
 * contract grammar, under the same ownership as {@link inspectSqliteUpgrade}.
 * It neither reads nor writes a plan. It reads a trusted database only
 * (`upgrade_needed` or, for information, `current`), refuses a database
 * completed at an unsupported schema as the upgrade does, and gives no
 * verdict on the upgrade's other preconditions.
 *
 * A continuation names the preflight of the page before it and is refused when
 * the database, its WAL or the witness changed since; the same comparison
 * after the scan keeps one page from mixing two states. The request is checked
 * before any lock or file; an offset with no entry left is refused.
 */
export function inspectSqliteProjectIds(paths: AppPaths, request: ProjectIdInspectionRequest, target?: number): ProjectIdInspection {
  const version = upgradeTarget(target);
  const parsed = maintenancePageSchema.safeParse(request);
  if (!parsed.success) throw new UpgradeError("upgrade_invalid_input", PROJECT_IDS_NEXT_STEP);
  const { offset = 0, expect } = parsed.data;
  const { lock, owner } = acquireMaintenanceOwnership(paths, version);
  try {
    const path = owner.canonicalPath, source = owner.inspection.version;
    const { state, preflight } = recognizeTrusted(path, owner.database, source, version);
    if (expect !== undefined && expect !== preflight) throw new UpgradeError("upgrade_base_changed", PROJECT_IDS_NEXT_STEP, false, state);
    const { totalProjects, projectIds } = scanProjectIds(owner.database, offset);
    if (recognizeUpgrade(path, owner.database, source, version).preflight !== preflight) throw new UpgradeError("upgrade_base_changed", PROJECT_IDS_NEXT_STEP);
    if (offset > 0 && offset >= projectIds.count) throw new UpgradeError("upgrade_invalid_input", PROJECT_IDS_NEXT_STEP, false, state);
    const end = offset + projectIds.projects.length;
    return { state, schemaVersion: source, target: version, preflight, totalProjects, listingLimitExceeded: totalProjects > PROJECT_CREATION_PROJECT_LIMIT,
      offset, nextOffset: end < projectIds.count ? end : null, projectIds };
  } finally { releaseMaintenanceOwnership(lock, owner); }
}

/**
 * The schema transaction's acts: every project ID checked and the whole plan
 * validated again at the target (after the structural steps, before the first
 * act), the plan's data acts, the project IDs once more, then the marker, then
 * this run's commit evidence.
 */
function upgradeActs(database: Database.Database, plan: UpgradePlan, receipt: string, planHash: string): void {
  const now = new Date().toISOString();
  refuseNonConformingProjectIds(database);
  validateUpgradeProposal(database, plan, plan.target);
  executeUpgradeActs(database, plan, { source: plan.source, target: plan.target, planHash, receipt, at: now });
  // Step 53: no retained outcome survives an upgrade as replayable. From the
  // released 49 the table is new and empty; from a pending marker it holds what
  // the quarantine already invalidated.
  if (plan.target >= OPERATION_IDEMPOTENCY_VERSION) invalidateOperationIdempotency(database, Date.parse(now));
  // The acts create projects too: no database is marked complete with an ID outside the grammar.
  refuseNonConformingProjectIds(database);
  if (database.prepare("UPDATE upgrade_marker SET state='complete',changed_at=?,plan_hash=? WHERE singleton=1").run(now, planHash).changes !== 1) throw new Error("Upgrade marker update failed.");
  // The last act and this run's durable commit evidence (see upgradeCommitted).
  database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('authentication.upgrade_applied','local-cli',?,?)")
    .run(JSON.stringify({ receipt, plan: planHash, source: plan.source, target: plan.target }), now);
}
/** The one schema transaction of this plan: the steps, then {@link upgradeActs}. The rehearsal and the live run both execute exactly this. */
function upgradeTransaction(database: Database.Database, fresh: boolean, plan: UpgradePlan, receipt: string, planHash: string): void {
  initializeSchema(database, fresh, current => inspectSchema(current, plan.target), { target: plan.target, acts: current => upgradeActs(current, plan, receipt, planHash) });
}
/**
 * The refusal of a rehearsal that stopped, before anything was published or
 * written: its category, the kept backup's name and, when an `UpgradeError`
 * stopped it, that refusal with its rows (see {@link refusalCause}).
 */
function rehearsalRefusal(error: unknown, backup: BoundBackup): UpgradeError {
  const report = rehearsalReport(error, backup), cause = refusalCause((error as { cause?: unknown }).cause);
  const findings: UpgradeFinding[] = [{ table: "rehearsal", id: report.category, problem: report.guidance }];
  if (report.scratchRemains && report.category !== "cleanup") findings.push({ table: "rehearsal", id: "cleanup", problem: rehearsalGuidance("cleanup") });
  if (report.backup) findings.push({ table: "backup", id: report.backup, problem: "the validated backup of this run, which was kept" });
  return new UpgradeError("upgrade_rehearsal_failed", "upgrade inspect", false, "upgrade_needed", boundedFindings([...findings, ...cause?.findings ?? []], findings.length + (cause?.count ?? 0)));
}
/**
 * The refusal behind an uncertain outcome, as its first finding and then its
 * own. Only an `UpgradeError` is named: any other error's text may carry a
 * path or a library message.
 */
function refusalCause(error: unknown): UpgradeFindings | undefined {
  if (!(error instanceof UpgradeError)) return undefined;
  const cause = { table: "upgrade", id: error.code, problem: "the refusal that stopped the upgrade" };
  return boundedFindings([cause, ...error.details?.findings ?? []], 1 + (error.details?.count ?? 0));
}
/** True only when this run's upgrade committed: its audit event carries the receipt.
 * Only text values are parsed, as in the quarantine's lookup. */
function upgradeCommitted(database: Database.Database, receipt: string): boolean {
  return Boolean(database.prepare(`SELECT 1 FROM controller_audit_events WHERE event_type='authentication.upgrade_applied'
    AND CASE WHEN typeof(details_json)<>'text' THEN NULL
      WHEN json_valid(details_json) THEN json_extract(details_json,'$.receipt') END=? LIMIT 1`).get(receipt));
}

/**
 * Offline. Executes exactly the plan named by `expect`, in the protocol's order:
 * both locks; state `upgrade_needed` (or "already applied" for the plan the
 * `complete` marker records, only when the database is at the target and the
 * evidence of a project ID repair, if there was one, verifies with its origins);
 * owner continuity; every Knowledge project ID inside the contract grammar
 * (`upgrade_project_ids_invalid`); the plan, its hash, binding,
 * base and steps; the whole plan recomputed read-only at the source
 * (`upgrade_plan_unproposed` on a difference); this run's validated backup;
 * the whole transaction rehearsed on a private copy of it
 * (`upgrade_rehearsal_failed`); the base again; the pending witness with the upgrade receipt; the reopened
 * database proven to be the inspected one; one schema transaction (steps, the
 * plan recomputed at the target, acts, marker, audit event);
 * validation and the confirmed witness; the plan removed.
 *
 * The target and the command are checked synchronously, before any lock or file.
 */
export function applySqliteUpgrade(paths: AppPaths, command: { expect: string }, backup: UpgradeBackup, target?: number): Promise<UpgradeApplyResult> {
  const version = upgradeTarget(target);
  const parsed = maintenanceCommandSchema.safeParse(command);
  if (!parsed.success || typeof backup !== "function") throw new UpgradeError("upgrade_invalid_input", "upgrade inspect");
  return applyUpgrade(paths, parsed.data.expect, backup, version);
}

async function applyUpgrade(paths: AppPaths, expect: string, backup: UpgradeBackup, version: number): Promise<UpgradeApplyResult> {
  const { lock, owner } = acquireMaintenanceOwnership(paths, version);
  // `attempted`: from the attempt to publish the pending witness on, a failure is
  // examined before it is reported. `verified`: the connection reopened for
  // writing is the inspected database, so commit evidence may be read from it.
  // `backupFailed`: the refusal of the backup outlives a failed release.
  let attempted = false, verified = false, committed = false, backupFailed = false, receipt: string | undefined;
  const source = owner.inspection.version, path = owner.canonicalPath;
  try {
    const status = recognizeUpgrade(path, owner.database, source, version);
    if (status.state === "current") {
      refuseCompletedLegacyPolicy(owner.database, version);
      // How a success the operator did not see is reported. Nothing changes.
      if (status.appliedPlan === expect) {
        requireRepairEvidence(owner.database, "current");
        return { state: "current", alreadyApplied: true, planHash: expect, receipt: null, backup: null, planRemoved: !existsSync(upgradePlanPath(path)), schemaVersion: source };
      }
      throw new UpgradeError("upgrade_wrong_state", "none", false, "current");
    }
    if (status.state !== "upgrade_needed") throw new UpgradeError("upgrade_wrong_state", status.nextStep, false, status.state);
    refuseIntermediate(status);
    // Before the plan, the backup or the witness: the same refusal as at inspect, nothing changed.
    if (version >= OPERATOR_PRINCIPAL_VERSION) refuseOperatorCollision(owner.database, status.state);
    if (version >= OWNER_CONTINUITY_VERSION) refuseUnsupportedAccountIds(owner.database, status.state);
    try { SecurityFence.assertOwnerContinuity(path, owner.database); } catch { throw new UpgradeError("upgrade_owner_changed", "auth fence resume", false, "fenced"); }
    // Whatever plan exists, and before it is read: a plan written while every ID conformed must not carry the upgrade past one that does not.
    refuseNonConformingProjectIds(owner.database);
    const { plan, hash } = readUpgradePlan(path);
    if (hash !== expect) throw new UpgradeError("upgrade_plan_mismatch", "upgrade inspect");
    if (plan.binding !== securityFenceBinding(path) || plan.installation !== securityCheckpoint(owner.database).installation) throw new UpgradeError("upgrade_plan_foreign", "upgrade inspect");
    if (plan.base !== status.preflight) throw new UpgradeError("upgrade_base_changed", "upgrade inspect");
    if (plan.source !== source || plan.target !== version || canonicalJson(plan.steps) !== canonicalJson(structuralSteps(source, version))) throw new UpgradeError("upgrade_step_mismatch", "upgrade inspect");
    // Whole-plan validation, read-only at the source: the acts and review are
    // exactly the proposal for this database and the plan's decisions.
    validateUpgradeProposal(owner.database, plan, source);
    let bound: BoundBackup;
    try { bound = await bindMaintenanceBackup(owner, path, source, version, backup); } catch (error) {
      backupFailed = true;
      throw new UpgradeError("upgrade_backup_failed", "upgrade apply", false, undefined, undefined, { category: maintenanceBackupCategory(error), cause: error });
    }
    // The same transaction on a disposable copy of that backup, with a receipt of its own:
    // a failure the database itself causes stops here, before the witness is pending.
    try { rehearseMaintenance(path, bound, version, copy => upgradeTransaction(copy, owner.inspection.fresh, plan, randomUUID(), hash)); }
    catch (error) { throw rehearsalRefusal(error, bound); }
    // The final preflight. The Backup API copy reads through the read-only
    // connection, which writes neither the database nor its WAL, and the
    // rehearsal wrote only its own copy, so the base must still hold exactly.
    // The source image is taken first, so a change after it either moves this preflight or differs from it after the reopen.
    const image = sourceImage(path);
    const after = recognizeUpgrade(path, owner.database, source, version);
    if (after.state !== "upgrade_needed" || after.preflight !== plan.base) throw new UpgradeError("upgrade_base_changed", "upgrade inspect");
    const runReceipt = receipt = randomUUID();
    attempted = true;
    try { SecurityFence.beginUpgrade(path, { receipt: runReceipt, plan: hash, at: new Date().toISOString() }); } catch (error) {
      // Only the observed fence decides: the rename may have succeeded before a
      // directory sync threw.
      if (witnessUnchanged(path, owner.database, source, version, plan.base)) throw new UpgradeError("upgrade_witness_unchanged", "upgrade apply", false, "upgrade_needed");
      throw error;
    }
    let database: Database.Database;
    try {
      // Before durability settings, the observer or any write: the reopened
      // file and its checkpoint, policy and owner are the pending witness's
      // copy of the trusted record, and its bytes are the final preflight's.
      database = owner.enableVerifiedWrites(current => {
        try {
          SecurityFence.registerUpgradeObserver(path, current, runReceipt, version);
          if (sourceImage(path) !== image) throw new Error();
        } catch { throw new ReopenedDatabaseChangedError(); }
      });
    } catch (error) {
      if (error instanceof ReopenedDatabaseChangedError) throw new UpgradeError("upgrade_source_changed", "auth fence resume", false, "fenced");
      throw error;
    }
    verified = true;
    configureDurability(database);
    // Steps, acts, marker and audit event commit together or not at all.
    // The upgrade epoch owner's only transaction: one fresh E1 for every fenced row the acts write.
    SecurityFence.maintenanceTransaction(database, () => upgradeTransaction(database, owner.inspection.fresh, plan, runReceipt, hash));
    committed = true;
    assertDurability(database);
    validateDatabase(database, version);
    SecurityFence.upgradeReceipt(path, database, runReceipt, "pending");
    SecurityFence.upgradeReceipt(path, database, runReceipt, "confirmed");
    return { state: "current", alreadyApplied: false, planHash: hash, receipt: runReceipt, backup: bound.root, planRemoved: removeUpgradePlan(path), schemaVersion: version };
  } catch (error) {
    if (!attempted || (error instanceof UpgradeError && (error.code === "upgrade_witness_unchanged" || error.code === "upgrade_source_changed"))) throw error;
    // The witness may be pending: only `auth fence resume` recovers it. Prove a
    // committed change from durable facts written in the transaction, even if
    // its post-commit work threw: a raised schema version, or this run's audit
    // event (from a step-50 source no version changes). Use only the verified,
    // still-owned connection, outside a transaction.
    if (!committed && verified && owner.database.open && !owner.database.inTransaction) {
      try { committed = (owner.database.prepare("SELECT max(version) AS version FROM schema_migrations").get() as { version: number }).version > source; } catch { /* Keep the original uncertainty. */ }
      if (!committed && receipt) { try { committed = upgradeCommitted(owner.database, receipt); } catch { /* As above. */ } }
    }
    throw new UpgradeError("upgrade_outcome_uncertain", "auth fence resume", committed, "fenced", refusalCause(error));
  } finally {
    if (backupFailed) { try { releaseMaintenanceOwnership(lock, owner); } catch { /* The backup's failure is reported; what could not be released stays held. */ } }
    else releaseMaintenanceOwnership(lock, owner);
  }
}
