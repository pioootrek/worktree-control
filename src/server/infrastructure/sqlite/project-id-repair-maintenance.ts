import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type Database from "better-sqlite3";
import { maintenanceBackupCategory } from "../../maintenance-backup-failure";
import type { AppPaths } from "../../paths";
import { bindMaintenanceBackup, type BoundBackup, type MaintenanceBackup } from "./backup-binding";
import { assertDurability, configureDurability, validateDatabase } from "./database-validation";
import {
  acquireMaintenanceOwnership, maintenanceCommandSchema, maintenancePageSchema, recognizeTrusted, recognizeUpgrade, releaseMaintenanceOwnership, securityCheckpoint, sourceImage, witnessUnchanged,
} from "./maintenance-ownership";
import { rehearsalReport, rehearseMaintenance } from "./maintenance-rehearsal";
import { rehearsalGuidance } from "./maintenance-scratch";
import { initializeSchema } from "./migrations";
import { ReopenedDatabaseChangedError, type OwnedSqliteDatabase } from "./owned-database";
import {
  inspectRepairEvidenceCapacity, readRepairEvidence, repairCommitted, RepairEvidenceError, repairResults, repairSources, writeRepairEvidence,
  type RepairEvidenceCapacity, type VerifiedRepairEvidence,
} from "./project-id-repair-evidence";
import { listRecordedImports, ProjectIdImportError, type RecordedImportPage } from "./project-id-repair-imports";
import { inspectProjectIdLinks, ProjectIdLinkError, rewriteProjectIdLinks, type ProjectIdLinkReport } from "./project-id-repair-links";
import {
  PROJECT_ID_REPAIR_PLAN_FORMAT, PROJECT_ID_REPAIR_PLAN_KIND, projectIdRepairPlanAbsent, ProjectIdRepairPlanError, projectIdRepairReviewMatches, readProjectIdMappingFile,
  readProjectIdRepairPlan, removeProjectIdRepairPlan, writeProjectIdRepairPlan, type ProjectIdMapping, type ProjectIdRepairPlan,
} from "./project-id-repair-plan";
import { inspectSchema } from "./schema-inspection";
import { SecurityFence, securityFenceBinding } from "./security-fence";
import { boundedFindings, PROJECT_IDS_NEXT_STEP, UpgradeError, type UpgradeErrorCode, type UpgradeFinding, type UpgradeNextStep, type UpgradeState } from "./upgrade-contract";
import { upgradeTarget } from "./upgrade-plan";

/**
 * The offline repair of Knowledge project IDs outside the contract grammar:
 * `project-ids inspect --mapping` writes the plan the operator reads,
 * `project-ids apply --expect <plan hash>` executes exactly that plan, and
 * `project-ids imports` lists what the imports of those projects recorded. Only
 * the composition in `src/server/bootstrap/upgrade-maintenance.ts` calls it,
 * for those CLI commands.
 *
 * The repair keeps the protocol of the upgrade (`upgrade-maintenance.ts`):
 * both locks, an inspection-only owner, a trusted fence, a plan bound to the
 * bytes, this run's own backup, a rehearsal on a private copy, a pending
 * witness, the reopened database proven to be the inspected one, one
 * transaction, the confirmed witness. It differs in three points:
 *
 * - It keeps the schema. The transaction, its fence observer and its
 *   validation all run at the source: the released 49, or the supported
 *   version with a pending upgrade marker. It never writes that marker.
 * - What proves it is the fenced evidence, written last in the transaction
 *   (`project-id-repair-evidence.ts`). A repeated `apply` rests on that alone,
 *   not on the plan file, and writes nothing.
 * - It writes no import origin. That is the upgrade's act.
 */

/**
 * What the export schedule files beside the database say about the mapping, as
 * plain JSON for the plan's review. The composition passes it, because the
 * backups module owns those files. It only reads, and refuses with an
 * {@link UpgradeError}.
 */
export type ProjectIdRepairSchedules = (request: { readonly databasePath: string; readonly mappings: readonly ProjectIdMapping[] }) => object;

/** What the operator approves with {@link planHash}. The plan itself stays in its private file. */
export interface ProjectIdRepairInspection {
  state: "upgrade_needed";
  /** The schema the repair reads and keeps. */
  schemaVersion: number;
  /** `SecurityFence.preflight` over the database, its WAL and the witness: the base of the plan. */
  preflight: string;
  planHash: string;
  /**
   * For each mapping its rows by `table.column`, its completed and other
   * imports and the history that keeps the old ID; then the size of the
   * evidence and the state of the export schedule files.
   */
  review: Readonly<Record<string, unknown>>;
  nextStep: UpgradeNextStep;
}
export interface ProjectIdRepairResult {
  state: "current" | "upgrade_needed";
  /** The same before and after the repair. */
  schemaVersion: number;
  planHash: string;
  /** True when the stored evidence already proved this plan: nothing changed in this run. */
  alreadyApplied: boolean;
  /** This run's validated backup; null when already applied. */
  backup: string | null;
  /** Whether no plan file remains. When already applied, one that is left stays. */
  planRemoved: boolean;
  nextStep: UpgradeNextStep;
}
/** Which page of `project-ids imports`: the first without both fields, otherwise `nextOffset` and `preflight` of an earlier page. */
export interface ProjectIdImportsRequest { offset?: number; expect?: string }
export interface ProjectIdImportsInspection extends RecordedImportPage {
  state: "current" | "upgrade_needed";
  schemaVersion: number;
  target: number;
  preflight: string;
  /** `applied`: the imports the verified evidence recorded. `none`: those of the projects a repair would change. */
  repair: "none" | "applied";
}

const APPLY: UpgradeNextStep = "project-ids apply", IMPORTS: UpgradeNextStep = "project-ids imports";

/** A refusal with one finding: fixed words, a fixed category and at most a position. */
function refusal(code: UpgradeErrorCode, nextStep: UpgradeNextStep, state: UpgradeState | undefined, finding: UpgradeFinding): UpgradeError {
  return new UpgradeError(code, nextStep, false, state, boundedFindings([finding], 1));
}
const evidenceRefusal = (reason: string, nextStep: UpgradeNextStep, state?: UpgradeState) =>
  refusal("project_ids_evidence_refused", nextStep, state, { table: "controller_settings", id: reason, problem: "the evidence of the project ID repair was refused" });
const planChanged = (id: string, problem: string) => refusal("project_ids_plan_changed", PROJECT_IDS_NEXT_STEP, "upgrade_needed", { table: "plan", id, problem });
const baseChanged = (nextStep: UpgradeNextStep, state?: UpgradeState) => new UpgradeError("upgrade_base_changed", nextStep, false, state);
/** One repair is all a database takes: its evidence names every ID that changed. `code` tells a new plan from an apply of another one. */
const alreadyRepaired = (code: "upgrade_wrong_state" | "project_ids_evidence_refused", state: "current" | "upgrade_needed") => refusal(code, state === "current" ? "none" : "upgrade inspect", state,
  { table: "controller_settings", id: "repaired", problem: "the database holds the verified evidence of another project ID repair" });

/**
 * A failure of the repair's own modules in the operator's vocabulary: one code
 * for each module, its category as the finding, and the position it gives. An
 * {@link UpgradeError} stays as it is. Null for any other failure, whose text
 * may carry a path or a stored value.
 */
function knownRefusal(error: unknown): UpgradeError | null {
  if (error instanceof UpgradeError) return error;
  if (error instanceof ProjectIdRepairPlanError) {
    const mapping = error.category.startsWith("mapping_"), at = error.entry === undefined ? "" : ` Entry ${error.entry} of the file, counted from 0.`;
    return refusal(mapping ? "project_ids_mapping_invalid" : "project_ids_plan_invalid", PROJECT_IDS_NEXT_STEP, undefined, { table: mapping ? "mapping" : "plan", id: error.category, problem: `${error.message}${at}` });
  }
  if (error instanceof ProjectIdLinkError) {
    const at = error.mapping === null ? "" : ` for mapping ${error.mapping}, counted from 0 in byte order of the old IDs`;
    // These three name the operator's file: it is not exactly the stored IDs outside the grammar.
    if (error.code === "mapping_invalid" || error.code === "mapping_incomplete" || error.code === "mapping_unknown") {
      return refusal("project_ids_mapping_invalid", PROJECT_IDS_NEXT_STEP, undefined, { table: "mapping", id: error.code, problem: `the mapping does not fit the stored projects${at}` });
    }
    return refusal("project_ids_links_refused", PROJECT_IDS_NEXT_STEP, undefined, { table: error.position ?? "knowledge_projects", id: error.code, problem: `the stored project references were refused${at}` });
  }
  if (error instanceof RepairEvidenceError) return evidenceRefusal(error.reason, PROJECT_IDS_NEXT_STEP);
  if (error instanceof ProjectIdImportError) {
    const input = error.reason === "offset_invalid" || error.reason === "offset_out_of_range";
    return refusal(input ? "upgrade_invalid_input" : "project_ids_imports_refused", IMPORTS, undefined, { table: "knowledge_import_batches", id: error.reason, problem: "the listing of recorded imports was refused" });
  }
  return null;
}
function translated<T>(run: () => T): T {
  try { return run(); } catch (error) { throw knownRefusal(error) ?? error; }
}

/** The verified evidence, or null when the database was never repaired. Evidence that does not verify is never the same as none, and no command resolves it. */
function storedEvidence(database: Database.Database, state: UpgradeState): VerifiedRepairEvidence | null {
  const evidence = readRepairEvidence(database);
  if (evidence.state === "refused") throw evidenceRefusal(evidence.reason, "none", state);
  return evidence.state === "verified" ? evidence : null;
}

/** The part of the review that the rewrite reports again. */
const linkReview = ({ mappings, unresolvedImportBatches }: ProjectIdLinkReport) => ({
  mappings: mappings.map(({ importBatches: { published, ...unfinishedImports }, ...mapping }) => ({ ...mapping, completedImports: published, unfinishedImports })),
  unresolvedImportBatches,
});
/**
 * Everything the plan promises about this database and these mappings, computed
 * anew each time: the links, the room for the evidence and the schedule files.
 */
function repairReview(database: Database.Database, path: string, schema: number, mappings: readonly ProjectIdMapping[], schedules: ProjectIdRepairSchedules) {
  const links = linkReview(inspectProjectIdLinks(database, schema, mappings)), evidence = inspectRepairEvidenceCapacity(database, mappings);
  return { ...links, evidence, schedules: schedules({ databasePath: path, mappings }) };
}

/**
 * Offline. Checks the operator's mapping file against the database and writes
 * the private plan, replacing an earlier one. The database and the witness are
 * only read. The file is read before any lock.
 *
 * A mapping that is not exactly the stored IDs outside the grammar, or that
 * anything refuses, writes no plan and leaves an earlier one as it was.
 */
export function inspectSqliteProjectIdRepair(paths: AppPaths, request: { mappingFile: string }, schedules: ProjectIdRepairSchedules, target?: number): ProjectIdRepairInspection {
  const version = upgradeTarget(target), file: unknown = request?.mappingFile;
  if (typeof file !== "string" || !isAbsolute(file) || typeof schedules !== "function") throw new UpgradeError("upgrade_invalid_input", PROJECT_IDS_NEXT_STEP);
  const mappings = translated(() => readProjectIdMappingFile(file));
  const { lock, owner } = acquireMaintenanceOwnership(paths, version);
  try {
    const { canonicalPath: path, database } = owner, schema = owner.inspection.version;
    const { state, preflight } = recognizeTrusted(path, database, schema, version);
    if (state === "current") throw new UpgradeError("upgrade_wrong_state", "none", false, state);
    if (storedEvidence(database, state)) throw alreadyRepaired("upgrade_wrong_state", state);
    return translated(() => {
      const review = repairReview(database, path, schema, mappings, schedules);
      const plan: ProjectIdRepairPlan = {
        kind: PROJECT_ID_REPAIR_PLAN_KIND, format: PROJECT_ID_REPAIR_PLAN_FORMAT, binding: securityFenceBinding(path), installation: securityCheckpoint(database).installation,
        base: preflight, schema, mappings, review,
      };
      if (recognizeUpgrade(path, database, schema, version).preflight !== preflight) throw baseChanged(PROJECT_IDS_NEXT_STEP, state);
      return { state, schemaVersion: schema, preflight, planHash: writeProjectIdRepairPlan(path, plan), review, nextStep: APPLY };
    });
  } finally { releaseMaintenanceOwnership(lock, owner); }
}

/**
 * Offline and read-only: one page of the recorded results of completed Hub
 * imports. Before a repair they are those of the projects outside the grammar,
 * after it those the evidence recorded, also once the database is upgraded. It
 * runs no import. Pages continue as in `project-ids inspect`.
 */
export function inspectSqliteProjectIdImports(paths: AppPaths, request: ProjectIdImportsRequest, target?: number): ProjectIdImportsInspection {
  const version = upgradeTarget(target), parsed = maintenancePageSchema.safeParse(request);
  if (!parsed.success) throw new UpgradeError("upgrade_invalid_input", IMPORTS);
  const { offset = 0, expect } = parsed.data;
  const { lock, owner } = acquireMaintenanceOwnership(paths, version);
  try {
    const { canonicalPath: path, database } = owner, schemaVersion = owner.inspection.version;
    const { state, preflight } = recognizeTrusted(path, database, schemaVersion, version);
    if (expect !== undefined && expect !== preflight) throw baseChanged(IMPORTS, state);
    const evidence = storedEvidence(database, state);
    const page = translated(() => listRecordedImports(database,
      evidence ? { state: "repaired", sources: repairSources(database, evidence), results: repairResults(database, evidence) } : { state: "unrepaired" }, offset));
    if (recognizeUpgrade(path, database, schemaVersion, version).preflight !== preflight) throw baseChanged(IMPORTS, state);
    return { state, schemaVersion, target: version, preflight, repair: evidence ? "applied" : "none", ...page };
  } finally { releaseMaintenanceOwnership(lock, owner); }
}

/**
 * The acts of the one transaction: the rewrite, which must report what the
 * operator approved, then the evidence as the last write, which must hold as
 * much as the plan says. A throw rolls everything back.
 */
function repairActs(database: Database.Database, plan: ProjectIdRepairPlan, planHash: string, receipt: string): void {
  const approved = (part: Record<string, unknown>) => {
    if (!projectIdRepairReviewMatches(plan, { ...plan.review, ...part })) throw planChanged("review", "the repair would not do what the plan's review says");
  };
  approved(linkReview(rewriteProjectIdLinks(database, plan.schema, plan.mappings)));
  const { mappings, sources, results, events } = writeRepairEvidence(database, { plan: planHash, receipt, at: new Date().toISOString() }, plan.mappings).receipt;
  const evidence: RepairEvidenceCapacity = { mappings, sources, results, chunks: events.last - events.first };
  approved({ evidence });
}
/** The one transaction of this plan, at the source schema, so no step runs. The rehearsal and the live run both execute exactly this. */
function repairTransaction(database: Database.Database, fresh: boolean, plan: ProjectIdRepairPlan, planHash: string, receipt: string): void {
  initializeSchema(database, fresh, current => { inspectSchema(current, plan.schema); }, { target: plan.schema, acts: current => repairActs(current, plan, planHash, receipt) });
}

/** The findings of the refusal behind a stopped run, itself first; none for a failure without a name. */
function causeFindings(error: unknown): { findings: UpgradeFinding[]; count: number } {
  const cause = knownRefusal(error);
  if (!cause) return { findings: [], count: 0 };
  return { findings: [{ table: "project-ids", id: cause.code, problem: "the refusal that stopped the repair" }, ...cause.details?.findings ?? []], count: 1 + (cause.details?.count ?? 0) };
}
/** The refusal of a rehearsal that stopped, before anything was published: its category, the kept backup's name and the refusal behind it. */
function rehearsalRefusal(error: unknown, backup: BoundBackup): UpgradeError {
  const report = rehearsalReport(error, backup), cause = causeFindings((error as { cause?: unknown }).cause);
  const findings: UpgradeFinding[] = [{ table: "rehearsal", id: report.category, problem: report.guidance }];
  if (report.scratchRemains && report.category !== "cleanup") findings.push({ table: "rehearsal", id: "cleanup", problem: rehearsalGuidance("cleanup") });
  if (report.backup) findings.push({ table: "backup", id: report.backup, problem: "the validated backup of this run, which was kept" });
  return new UpgradeError("project_ids_rehearsal_failed", PROJECT_IDS_NEXT_STEP, false, "upgrade_needed", boundedFindings([...findings, ...cause.findings], findings.length + cause.count));
}

/**
 * How far a run came. `attempted`: from the attempt to publish the pending
 * witness on, a failure is examined before it is reported. `committed`: false
 * until the one transaction starts, because nothing else writes a row; null
 * while it runs; true from its return on, which proves the commit whatever
 * fails later.
 */
interface RepairRun { attempted: boolean; committed: boolean | null; receipt: string }

/**
 * Offline. Executes exactly the plan named by `expect`, or confirms from the
 * stored evidence that it was executed. In the protocol's order: both locks; a
 * trusted state; the evidence; owner continuity; the plan, its hash, binding,
 * base and schema; the review recomputed; this run's validated backup; the
 * transaction rehearsed on a private copy of it; the review and the base again;
 * the pending witness; the reopened database proven to be the inspected one;
 * the transaction; validation and the confirmed witness; the plan removed.
 *
 * The target and the command are checked synchronously, before any lock or
 * file. Nothing is tried twice. After the attempt to publish the pending
 * witness every failure says what is proven about the commit and the witness.
 */
export function applySqliteProjectIdRepair(paths: AppPaths, command: { expect: string }, backup: MaintenanceBackup, schedules: ProjectIdRepairSchedules, target?: number): Promise<ProjectIdRepairResult> {
  const version = upgradeTarget(target), parsed = maintenanceCommandSchema.safeParse(command);
  if (!parsed.success || typeof backup !== "function" || typeof schedules !== "function") throw new UpgradeError("upgrade_invalid_input", PROJECT_IDS_NEXT_STEP);
  return applyRepair(paths, parsed.data.expect, backup, schedules, version);
}

/** Holds both locks around {@link executeRepair}. The first failure is the one reported. */
async function applyRepair(paths: AppPaths, expect: string, backup: MaintenanceBackup, schedules: ProjectIdRepairSchedules, version: number): Promise<ProjectIdRepairResult> {
  const { lock, owner } = acquireMaintenanceOwnership(paths, version), run: RepairRun = { attempted: false, committed: false, receipt: randomUUID() };
  let result: ProjectIdRepairResult;
  try { result = await executeRepair(owner, run, expect, backup, schedules, version); } catch (error) {
    // Before the locks are released: the commit can be proven only on the connection still owned.
    const failure = run.attempted ? stoppedRepair(owner, run, version, error) : knownRefusal(error) ?? error;
    try { releaseMaintenanceOwnership(lock, owner); } catch { /* What could not be released stays held. */ }
    throw failure;
  }
  try { releaseMaintenanceOwnership(lock, owner); } catch (error) {
    if (!run.attempted) throw error;
    throw uncertainOutcome(true, true, error);
  }
  return result;
}

async function executeRepair(owner: OwnedSqliteDatabase, run: RepairRun, expect: string, backup: MaintenanceBackup, schedules: ProjectIdRepairSchedules, version: number): Promise<ProjectIdRepairResult> {
  const path = owner.canonicalPath, schema = owner.inspection.version, source = owner.database;
  const { state, preflight } = recognizeTrusted(path, source, schema, version), evidence = storedEvidence(source, state);
  if (evidence) {
    if (evidence.receipt.plan !== expect) throw alreadyRepaired("project_ids_evidence_refused", state);
    if (recognizeUpgrade(path, source, schema, version).preflight !== preflight) throw baseChanged(APPLY, state);
    // How a success the operator did not see is reported, whether or not a plan file is left. Nothing changes.
    return { state, schemaVersion: schema, planHash: expect, alreadyApplied: true, backup: null, planRemoved: projectIdRepairPlanAbsent(path), nextStep: state === "current" ? "none" : "upgrade inspect" };
  }
  if (state === "current") throw new UpgradeError("upgrade_wrong_state", "none", false, state);
  try { SecurityFence.assertOwnerContinuity(path, source); } catch { throw new UpgradeError("upgrade_owner_changed", "auth fence resume", false, "fenced"); }

  const { plan, hash } = readProjectIdRepairPlan(path);
  if (hash !== expect) throw planChanged("hash", "the stored plan is not the one named by --expect");
  if (plan.binding !== securityFenceBinding(path) || plan.installation !== securityCheckpoint(source).installation) {
    throw refusal("project_ids_plan_invalid", PROJECT_IDS_NEXT_STEP, state, { table: "plan", id: "plan_foreign", problem: "the plan belongs to another database" });
  }
  if (plan.base !== preflight) throw baseChanged(PROJECT_IDS_NEXT_STEP, state);
  if (plan.schema !== schema) throw planChanged("schema", "the plan was written for another schema");
  const compareReview = () => {
    if (!projectIdRepairReviewMatches(plan, repairReview(source, path, schema, plan.mappings, schedules))) throw planChanged("review", "the database or an export schedule file is not as the plan's review says");
  };
  compareReview();

  let bound: BoundBackup;
  try { bound = await bindMaintenanceBackup(owner, path, schema, version, backup); } catch (error) {
    throw new UpgradeError("project_ids_backup_failed", APPLY, false, state, undefined, { category: maintenanceBackupCategory(error), cause: error });
  }
  // With a receipt of its own. What the database itself makes fail stops here, before the witness is pending.
  try { rehearseMaintenance(path, bound, schema, copy => repairTransaction(copy, owner.inspection.fresh, plan, hash, randomUUID())); }
  catch (error) { throw rehearsalRefusal(error, bound); }

  // The image is taken first: a change after it either moves the preflight below or differs from it after the reopen.
  const image = sourceImage(path);
  compareReview();
  const after = recognizeUpgrade(path, source, schema, version);
  if (after.state !== "upgrade_needed" || after.preflight !== plan.base) throw baseChanged(PROJECT_IDS_NEXT_STEP);
  run.attempted = true;
  try { SecurityFence.beginUpgrade(path, { receipt: run.receipt, plan: hash, at: new Date().toISOString() }); } catch (error) {
    // Only the observed fence decides: the rename may have succeeded before a directory sync threw.
    if (witnessUnchanged(path, source, schema, version, plan.base)) throw new UpgradeError("project_ids_witness_unchanged", APPLY, false, "upgrade_needed");
    throw error;
  }
  let database: Database.Database;
  try {
    database = owner.enableVerifiedWrites(current => {
      try {
        SecurityFence.registerUpgradeObserver(path, current, run.receipt, schema);
        if (sourceImage(path) !== image) throw new Error();
      } catch { throw new ReopenedDatabaseChangedError(); }
    });
  } catch (error) {
    if (error instanceof ReopenedDatabaseChangedError) throw new UpgradeError("upgrade_source_changed", "auth fence resume", false, "fenced");
    throw error;
  }
  configureDurability(database);
  // The rewrite and its evidence commit together or not at all, with one fresh epoch.
  run.committed = null;
  SecurityFence.maintenanceTransaction(database, () => repairTransaction(database, owner.inspection.fresh, plan, hash, run.receipt));
  run.committed = true;
  assertDurability(database);
  validateDatabase(database, schema);
  SecurityFence.upgradeReceipt(path, database, run.receipt, "pending");
  SecurityFence.upgradeReceipt(path, database, run.receipt, "confirmed");
  return { state: "upgrade_needed", schemaVersion: schema, planHash: hash, alreadyApplied: false, backup: bound.root, planRemoved: removeProjectIdRepairPlan(path, hash), nextStep: "upgrade inspect" };
}

/**
 * What a transaction that threw left, read on the connection still owned: a
 * failed COMMIT may have committed. True with this run's receipt and applied
 * event. False only when there is no trace of a repair: the evidence commits
 * with the rewrite and nobody else can write. Null for everything else, as an
 * open transaction, a failed read and evidence that is partial or malformed.
 */
function provenCommit(database: Database.Database, receipt: string): boolean | null {
  try {
    if (database.inTransaction) return null;
    return repairCommitted(database, receipt) || (readRepairEvidence(database).state === "absent" ? false : null);
  } catch { return null; }
}
/**
 * The report of a run that stopped after the attempt to publish its pending
 * witness. The two refusals that name an intact database stay as they are.
 * Otherwise it says what is proven: the database is asked about the commit
 * only when the transaction itself threw.
 */
function stoppedRepair(owner: OwnedSqliteDatabase, run: RepairRun, version: number, error: unknown): UpgradeError {
  if (error instanceof UpgradeError && (error.code === "project_ids_witness_unchanged" || error.code === "upgrade_source_changed")) return error;
  const committed = run.committed ?? provenCommit(owner.database, run.receipt);
  let confirmed = false;
  // The confirmed witness may be in place although its publication threw.
  if (committed) try { confirmed = recognizeUpgrade(owner.canonicalPath, owner.database, owner.inspection.version, version).state === "upgrade_needed"; } catch { /* It may be pending. */ }
  return uncertainOutcome(committed, confirmed, error);
}
/**
 * With a confirmed witness over the committed repair the next step is the same
 * command, which only reads; a quarantine would revoke every credential for
 * nothing. In every other case only `auth fence resume` recovers the witness,
 * and the same command afterwards tells whether the repair is stored.
 */
function uncertainOutcome(committed: boolean | null, confirmed: boolean, error: unknown): UpgradeError {
  const cause = causeFindings(error), findings: UpgradeFinding[] = [
    { table: "repair", id: "transaction", problem: committed === null ? "it is not proven whether the repair committed" : committed ? "the repair committed" : "the repair did not commit" },
    { table: "repair", id: "witness", problem: confirmed ? "the security witness is confirmed over the repaired database" : "the security witness may be pending" },
  ];
  return new UpgradeError("project_ids_outcome_uncertain", confirmed ? APPLY : "auth fence resume", committed === true, confirmed ? "upgrade_needed" : "fenced",
    boundedFindings([...findings, ...cause.findings], findings.length + cause.count));
}
