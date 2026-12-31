// test-tier: heavy (file fixtures and full repair cycles)
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { applyProjectIdRepair, inspectProjectIdImports, inspectProjectIdRepair } from "../../bootstrap/upgrade-maintenance";
import { createControllerBackup } from "../../controller-backup";
import { acquireControllerLock } from "../../controller-lock";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import type { MaintenanceBackup } from "./backup-binding";
import { exact } from "./fixtures/exact-rows";
import { createFencedAt49 } from "./fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { PROJECT_ID_REPAIR_EVENTS, PROJECT_ID_REPAIR_SETTING, readRepairEvidence } from "./project-id-repair-evidence";
import { applySqliteProjectIdRepair, inspectSqliteProjectIdImports, inspectSqliteProjectIdRepair, type ProjectIdRepairSchedules } from "./project-id-repair-maintenance";
import { projectIdRepairPlanPath } from "./project-id-repair-plan";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { UpgradeError } from "./upgrade-contract";
import { applySqliteUpgrade, inspectSqliteUpgrade } from "./upgrade-maintenance";

/*
 * The offline project ID repair through its SQLite entry points, on synthetic
 * installations with explicit private directories, in both supported shapes:
 * the released schema 49, and the supported schema whose marker a resume left
 * pending. What the rewrite, the evidence, the plan file and the listing check
 * on their own is covered beside them; this is the protocol around them.
 */
const CYCLE = 60_000;
const SHAPES = [49, SUPPORTED_SCHEMA_VERSION] as const;
const AT = "2026-12-29T20:00:00.000Z";
const HASH = expect.stringMatching(/^[0-9a-f]{64}$/);
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
/** In byte order of the old ID. `old` is a project of its own, not a prefix of the second one. */
const OLD_ARCHIVED = " padded old ", OLD_IMPORTED = "old\u0000project";
const PAIRS: ReadonlyArray<readonly [string, string]> = [[OLD_IMPORTED, "imported"], [OLD_ARCHIVED, "archived"]];

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const planFile = (paths: AppPaths) => projectIdRepairPlanPath(canonical(paths));
function raw<T>(file: string, read: (database: Database.Database) => T): T {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
}
const rows = (file: string) => raw(file, exact);
const projectIds = (file: string) => raw(file, database => database.prepare("SELECT id FROM knowledge_projects ORDER BY id").pluck().all());
const evidenceOf = (paths: AppPaths) => raw(paths.databasePath, readRepairEvidence);
/** Changes the file outside its owner, then confirms the fence over the result, as an earlier run would have left it. */
function edit(paths: AppPaths, change: (database: Database.Database) => unknown): void {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try { change(database); SecurityFence.attach(canonical(paths), database, true); } finally { database.close(); }
}
/** The quarantine of `auth fence resume`. */
function resume(paths: AppPaths): void {
  const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
  expect(maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "open" }, HANDOFF)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: SUPPORTED_SCHEMA_VERSION });
}
const project = (database: Database.Database, id: string, status = "active") =>
  database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'P',?,1,?,?)").run(id, status, AT, AT);
function batch(database: Database.Database, id: string, target: string, status: "published" | "failed" = "published"): void {
  const commit = createHash("sha1").update(id).digest("hex"), plan = "b".repeat(64);
  database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at,published_at,error)
    VALUES(?,?,?,'hub','synthetic-hub',?,?,'P','installation','none',?,0,0,?,?,?,?)`)
    .run(id, `hub:hub:${commit}:${plan.slice(0, 16)}`, plan, commit, target, status, AT, AT, status === "published" ? AT : null, status === "failed" ? "synthetic failure" : null);
}
function seed(database: Database.Database): void {
  project(database, "old");
  project(database, OLD_IMPORTED);
  project(database, OLD_ARCHIVED, "archived");
  batch(database, "batch-done", OLD_IMPORTED);
  batch(database, "batch-failed", OLD_IMPORTED, "failed");
  batch(database, "batch-other", "old");
}
/** A trusted installation of the shape that needs the repair. */
function installation(shape: number, change: (database: Database.Database) => unknown = seed): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "project-id-repair-")); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  createFencedAt49(paths.databasePath);
  if (shape > 49) { rmSync(witnessFile(paths)); resume(paths); }
  edit(paths, change);
  return paths;
}
function mapping(paths: AppPaths, pairs: ReadonlyArray<readonly [string, string]> = PAIRS): string {
  const file = join(paths.dataDirectory, "..", `mapping-${randomUUID()}.json`);
  writeFileSync(file, JSON.stringify({ format: 1, projects: pairs.map(([from, to]) => ({ from, to })) }), { mode: 0o600 });
  return file;
}
const digest = (file: string) => existsSync(file) && statSync(file).size > 0 ? createHash("sha256").update(readFileSync(file)).digest("hex") : null;
/** What a refused or read-only command leaves as it was. A missing and an empty WAL are the same state. */
const files = (paths: AppPaths) => [paths.databasePath, `${paths.databasePath}-wal`, witnessFile(paths), planFile(paths)].map(digest);
/** The schedule files as one mutable value, so a test can change them between two reads. */
const schedule = { value: "none" };
const schedules: ProjectIdRepairSchedules = () => ({ files: schedule.value });
afterEach(() => { schedule.value = "none"; });
/** A real backup of the run; `before` runs first, `after` once it is written. */
function backups(paths: AppPaths, hooks: { before?: () => void; after?: () => void } = {}): MaintenanceBackup & { calls: number } {
  const backup: MaintenanceBackup & { calls: number } = Object.assign(async (source: Parameters<MaintenanceBackup>[0]) => {
    backup.calls++;
    hooks.before?.();
    const root = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
    const manifest = await createControllerBackup(source, root, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory });
    hooks.after?.();
    return { root, manifest };
  }, { calls: 0 });
  return backup;
}
const inspect = (paths: AppPaths, pairs = PAIRS) => inspectSqliteProjectIdRepair(paths, { mappingFile: mapping(paths, pairs) }, schedules);
const apply = (paths: AppPaths, expect: string, backup: MaintenanceBackup = backups(paths)) => applySqliteProjectIdRepair(paths, { expect }, backup, schedules);
async function refusal(operation: () => unknown) {
  try { await operation(); } catch (error) {
    expect(error).toBeInstanceOf(UpgradeError);
    const { code, nextStep, committed, state, message, details, backupCategory } = error as UpgradeError, text = JSON.stringify({ message, details });
    // Neither a stored ID nor a path is part of a refusal.
    for (const secret of ["padded old", "project-id-repair-"]) expect(text).not.toContain(secret);
    return { code, nextStep, committed, state, backupCategory, findings: (details?.findings ?? []).map(finding => finding.id) };
  }
  throw new Error("expected a refusal");
}
/** What a run that stopped after its pending witness says is proven. */
async function stopped(operation: () => unknown) {
  try { await operation(); } catch (error) {
    const { code, committed, nextStep, details } = error as UpgradeError, problem = (id: string) => details?.findings.find(finding => finding.table === "repair" && finding.id === id)?.problem;
    expect(code).toBe("project_ids_outcome_uncertain");
    return { committed, nextStep, transaction: problem("transaction"), witness: problem("witness") };
  }
  throw new Error("expected an uncertain outcome");
}
/** A refusal that leaves the database, the witness and the plan as they are. */
async function unchanged(paths: AppPaths, operation: () => unknown) {
  const before = files(paths), refused = await refusal(operation);
  expect(files(paths)).toEqual(before);
  return refused;
}

describe.each(SHAPES)("a project ID repair at schema %i", shape => {
  it("writes a plan without touching the database, executes it once and answers a repeated command from the evidence", async () => {
    const paths = installation(shape), before = rows(paths.databasePath), untouched = files(paths);
    const inspection = inspect(paths);
    expect(inspection).toEqual({ state: "upgrade_needed", schemaVersion: shape, preflight: HASH, planHash: HASH, nextStep: "project-ids apply", review: expect.objectContaining({
      mappings: [
        expect.objectContaining({ from: OLD_ARCHIVED, to: "archived", status: "archived", completedImports: 0, unfinishedImports: { staging: 0, failed: 0 } }),
        expect.objectContaining({ from: OLD_IMPORTED, to: "imported", status: "active", completedImports: 1, unfinishedImports: { staging: 0, failed: 1 } }),
      ],
      evidence: { mappings: 2, sources: 1, results: 1, chunks: 1 }, schedules: { files: "none" },
    }) });
    expect(files(paths).slice(0, 3)).toEqual(untouched.slice(0, 3));
    expect(statSync(planFile(paths)).mode & 0o777).toBe(0o600);
    // The same input gives the same plan.
    expect(inspect(paths).planHash).toBe(inspection.planHash);

    const backup = backups(paths), result = await apply(paths, inspection.planHash, backup);
    expect(result).toEqual({ state: "upgrade_needed", schemaVersion: shape, planHash: inspection.planHash, alreadyApplied: false, backup: expect.any(String), planRemoved: true, nextStep: "upgrade inspect" });
    expect(backup.calls).toBe(1);
    expect(projectIds(join(result.backup!, "state.sqlite3"))).toEqual([OLD_ARCHIVED, "old", OLD_IMPORTED]);
    expect(projectIds(paths.databasePath)).toEqual(["archived", "imported", "old"]);
    // The schema, the upgrade marker, the origins and everything else that names no project are as they were.
    const after = rows(paths.databasePath), changed = Object.keys(before).filter(table => JSON.stringify(after[table]) !== JSON.stringify(before[table]));
    expect(changed.filter(table => table !== "sqlite_sequence").sort()).toEqual(["controller_audit_events", "controller_settings", "knowledge_import_batches", "knowledge_projects", "security_checkpoint"]);
    expect(evidenceOf(paths)).toMatchObject({ state: "verified", missingOrigins: 1, receipt: { plan: inspection.planHash, schema: shape, mappings: 2, sources: 1, results: 1 } });

    const settled = files(paths), unused = backups(paths);
    expect(await apply(paths, inspection.planHash, unused)).toEqual({ ...result, alreadyApplied: true, backup: null });
    expect(unused.calls).toBe(0);
    expect(files(paths)).toEqual(settled);
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "upgrade_needed", projectIds: { count: 0 } });
  }, CYCLE);

  it("still answers from the evidence after a quarantine and after the upgrade", async () => {
    const paths = installation(shape), { planHash } = inspect(paths);
    await apply(paths, planHash);
    rmSync(witnessFile(paths));
    resume(paths);
    expect(await apply(paths, planHash)).toMatchObject({ state: "upgrade_needed", schemaVersion: SUPPORTED_SCHEMA_VERSION, alreadyApplied: true, backup: null, nextStep: "upgrade inspect" });

    const upgrade = inspectSqliteUpgrade(paths);
    expect(await applySqliteUpgrade(paths, { expect: upgrade.planHash! }, backups(paths))).toMatchObject({ state: "current", alreadyApplied: false });
    const settled = files(paths);
    expect(await apply(paths, planHash)).toMatchObject({ state: "current", alreadyApplied: true, backup: null, nextStep: "none" });
    expect(inspectSqliteProjectIdImports(paths, {})).toMatchObject({ state: "current", repair: "applied", count: 1 });
    expect(await refusal(() => apply(paths, "0".repeat(64)))).toMatchObject({ code: "project_ids_evidence_refused", nextStep: "none", state: "current", findings: ["repaired"] });
    expect(await refusal(() => inspect(paths))).toMatchObject({ code: "upgrade_wrong_state", nextStep: "none", state: "current" });
    expect(files(paths)).toEqual(settled);

    // The upgrade vouches for the evidence too: a current database that lost an origin or a chunk is not reported as applied.
    expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "current" });
    edit(paths, database => database.exec(`DELETE FROM controller_audit_events WHERE event_type='${PROJECT_ID_REPAIR_EVENTS.chunk}'`));
    expect(await unchanged(paths, () => inspectSqliteUpgrade(paths))).toMatchObject({ code: "upgrade_project_repair_evidence", state: "current" });
    expect(await unchanged(paths, () => applySqliteUpgrade(paths, { expect: upgrade.planHash! }, backups(paths)))).toMatchObject({ code: "upgrade_project_repair_evidence", state: "current" });
    expect(await unchanged(paths, () => apply(paths, planHash))).toMatchObject({ code: "project_ids_evidence_refused", nextStep: "none", findings: ["events_mismatch"] });
    expect(await unchanged(paths, () => inspectSqliteProjectIdImports(paths, {}))).toMatchObject({ code: "project_ids_evidence_refused" });
  }, CYCLE);

  it("writes no plan for a mapping that is not exactly the stored IDs, and keeps an earlier plan", async () => {
    const paths = installation(shape), cases: Array<[ReadonlyArray<readonly [string, string]>, string, string]> = [
      [PAIRS.slice(0, 1), "project_ids_mapping_invalid", "mapping_incomplete"],
      [[...PAIRS, ["not stored", "another"]], "project_ids_mapping_invalid", "mapping_unknown"],
      [[["old", "renamed"]], "project_ids_mapping_invalid", "mapping_from_invalid"],
      [[], "project_ids_mapping_invalid", "mapping_empty"],
      [[PAIRS[0]!, [OLD_ARCHIVED, "old"]], "project_ids_links_refused", "target_in_use"],
    ];
    for (const plan of ["without a plan", "over a plan"]) {
      for (const [pairs, code, finding] of cases) {
        expect(await unchanged(paths, () => inspect(paths, pairs)), `${finding} ${plan}`).toEqual({ code, nextStep: "project-ids inspect", committed: false, state: undefined, backupCategory: undefined, findings: [finding] });
      }
      inspect(paths);
    }
  }, CYCLE);

  it("refuses a plan that is absent, not the approved one or older than the database, before any backup", async () => {
    const paths = installation(shape), backup = backups(paths);
    expect(await unchanged(paths, () => apply(paths, "0".repeat(64), backup))).toMatchObject({ code: "project_ids_plan_invalid", findings: ["plan_missing"] });
    const { planHash } = inspect(paths);
    expect(await unchanged(paths, () => apply(paths, "0".repeat(64), backup))).toMatchObject({ code: "project_ids_plan_changed", nextStep: "project-ids inspect", findings: ["hash"] });
    schedule.value = "changed";
    expect(await unchanged(paths, () => apply(paths, planHash, backup))).toMatchObject({ code: "project_ids_plan_changed", findings: ["review"] });
    schedule.value = "none";
    edit(paths, database => project(database, "added-later"));
    expect(await unchanged(paths, () => apply(paths, planHash, backup))).toMatchObject({ code: "upgrade_base_changed", nextStep: "project-ids inspect" });
    writeFileSync(planFile(paths), "{}", { mode: 0o600 });
    expect(await unchanged(paths, () => apply(paths, planHash, backup))).toMatchObject({ code: "project_ids_plan_invalid", findings: ["plan_invalid"] });
    expect(backup.calls).toBe(0);
  }, CYCLE);

  it("compares the review again after the backup, before the witness is pending", async () => {
    const paths = installation(shape), { planHash } = inspect(paths), begin = vi.spyOn(SecurityFence, "beginUpgrade");
    expect(await unchanged(paths, () => apply(paths, planHash, backups(paths, { after: () => { schedule.value = "changed"; } }))))
      .toMatchObject({ code: "project_ids_plan_changed", committed: false, findings: ["review"] });
    expect(begin).not.toHaveBeenCalled();
    schedule.value = "none";
    expect(await apply(paths, planHash)).toMatchObject({ alreadyApplied: false });
  }, CYCLE);

  it("changes nothing when the backup or the rehearsal fails, and the same plan applies afterwards", async () => {
    const paths = installation(shape), { planHash } = inspect(paths), begin = vi.spyOn(SecurityFence, "beginUpgrade");
    expect(await unchanged(paths, () => apply(paths, planHash, backups(paths, { before: () => { throw new Error("private backup fault"); } }))))
      .toMatchObject({ code: "project_ids_backup_failed", nextStep: "project-ids apply", committed: false, state: "upgrade_needed", backupCategory: expect.any(String) });
    // The first transaction of a run is the rehearsal's.
    vi.spyOn(SecurityFence, "maintenanceTransaction").mockImplementationOnce(() => { throw new Error("private rehearsal fault"); });
    expect(await unchanged(paths, () => apply(paths, planHash))).toMatchObject({ code: "project_ids_rehearsal_failed", nextStep: "project-ids inspect", committed: false, findings: ["transaction"] });
    expect(begin).not.toHaveBeenCalled();
    expect(await apply(paths, planHash)).toMatchObject({ alreadyApplied: false });
  }, CYCLE);

  it("reports a witness that did not change as an ordinary refusal", async () => {
    const paths = installation(shape), { planHash } = inspect(paths);
    vi.spyOn(SecurityFence, "beginUpgrade").mockImplementationOnce(() => { throw new Error("private witness fault"); });
    expect(await unchanged(paths, () => apply(paths, planHash))).toMatchObject({ code: "project_ids_witness_unchanged", nextStep: "project-ids apply", committed: false, state: "upgrade_needed" });
    expect(await apply(paths, planHash)).toMatchObject({ alreadyApplied: false });
  }, CYCLE);

  it("says after a failed transaction that nothing committed, and the resumed database takes a new plan", async () => {
    const paths = installation(shape), { planHash } = inspect(paths), before = projectIds(paths.databasePath), run = SecurityFence.maintenanceTransaction.bind(SecurityFence);
    let transactions = 0;
    vi.spyOn(SecurityFence, "maintenanceTransaction").mockImplementation((database, transaction) => {
      if (++transactions === 1) return run(database, transaction);
      // In the live run the evidence's last write fails, after every ID was rewritten.
      const prepare = database.prepare.bind(database);
      vi.spyOn(database, "prepare").mockImplementation(((sql: string) => {
        if (sql.startsWith("INSERT INTO controller_settings")) throw new Error("private transaction fault");
        return prepare(sql);
      }) as typeof database.prepare);
      return run(database, transaction);
    });
    expect(await stopped(() => apply(paths, planHash))).toEqual({ committed: false, nextStep: "auth fence resume", transaction: "the repair did not commit", witness: "the security witness may be pending" });
    vi.restoreAllMocks();
    expect(transactions).toBe(2);
    expect(projectIds(paths.databasePath)).toEqual(before);
    expect(evidenceOf(paths)).toEqual({ state: "absent" });
    // Until the witness is recovered no command of the repair runs.
    expect(await unchanged(paths, () => apply(paths, planHash))).toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence resume", state: "fenced" });
    resume(paths);
    expect(await apply(paths, inspect(paths).planHash)).toMatchObject({ alreadyApplied: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });
  }, CYCLE);

  it("proves a commit whose witness was not confirmed, and the resumed database answers from the evidence", async () => {
    const paths = installation(shape), { planHash } = inspect(paths);
    vi.spyOn(SecurityFence, "upgradeReceipt").mockImplementationOnce(() => { throw new Error("private receipt fault"); });
    const error = await apply(paths, planHash).catch((failure: unknown) => failure as UpgradeError);
    vi.restoreAllMocks();
    expect(error).toMatchObject({ code: "project_ids_outcome_uncertain", nextStep: "auth fence resume", committed: true, state: "fenced",
      details: { count: 2, findings: [{ id: "transaction", problem: "the repair committed" }, { id: "witness", problem: "the security witness may be pending" }] } });
    expect(projectIds(paths.databasePath)).toEqual(["archived", "imported", "old"]);
    resume(paths);
    const backup = backups(paths);
    // The run did not reach the removal of its plan, and a repeated command leaves the file.
    expect(await apply(paths, planHash, backup)).toMatchObject({ alreadyApplied: true, backup: null, planRemoved: false, nextStep: "upgrade inspect" });
    expect(backup.calls).toBe(0);
  }, CYCLE);

  it("keeps the proof of a returned transaction when the witness and every later read fail", async () => {
    const paths = installation(shape), { planHash } = inspect(paths);
    vi.spyOn(SecurityFence, "upgradeReceipt").mockImplementationOnce((_path, database) => {
      vi.spyOn(database, "prepare").mockImplementation(() => { throw new Error("private read fault"); });
      throw new Error("private receipt fault");
    });
    expect(await stopped(() => apply(paths, planHash))).toEqual({ committed: true, nextStep: "auth fence resume", transaction: "the repair committed", witness: "the security witness may be pending" });
    vi.restoreAllMocks();
    expect(evidenceOf(paths)).toMatchObject({ state: "verified", receipt: { plan: planHash } });
  }, CYCLE);

  it.each([
    // The rollback happened, but nothing can be read to prove it.
    ["when the read after a thrown transaction fails", (database: Database.Database, commit: () => unknown) => {
      const prepare = database.prepare.bind(database);
      let failed = false;
      vi.spyOn(database, "prepare").mockImplementation(((sql: string) => {
        failed ||= sql.startsWith("INSERT INTO controller_settings");
        if (failed) throw new Error("private database fault");
        return prepare(sql);
      }) as typeof database.prepare);
      commit();
    }, false],
    // The commit happened, but the evidence it left is not whole.
    ["when a thrown transaction left partial evidence", (database: Database.Database, commit: () => unknown) => {
      commit();
      database.exec(`DELETE FROM controller_audit_events WHERE event_type='${PROJECT_ID_REPAIR_EVENTS.applied}'`);
      throw new Error("private commit fault");
    }, true],
  ])("claims neither a commit nor a rollback %s", async (_, fault, committed) => {
    const paths = installation(shape), { planHash } = inspect(paths), before = projectIds(paths.databasePath), run = SecurityFence.maintenanceTransaction.bind(SecurityFence);
    let transactions = 0;
    vi.spyOn(SecurityFence, "maintenanceTransaction").mockImplementation((database, transaction) => ++transactions === 1 ? run(database, transaction) : fault(database, () => run(database, transaction)));
    expect(await stopped(() => apply(paths, planHash))).toEqual({ committed: false, nextStep: "auth fence resume", transaction: "it is not proven whether the repair committed", witness: "the security witness may be pending" });
    vi.restoreAllMocks();
    expect(transactions).toBe(2);
    expect(projectIds(paths.databasePath)).toEqual(committed ? ["archived", "imported", "old"] : before);
  }, CYCLE);

  it("asks for the same command, not a quarantine, when the witness is confirmed over the committed repair", async () => {
    const paths = installation(shape), { planHash } = inspect(paths), receipt = SecurityFence.upgradeReceipt.bind(SecurityFence);
    vi.spyOn(SecurityFence, "upgradeReceipt").mockImplementation((...args) => { receipt(...args); if (args[3] === "confirmed") throw new Error("private late fault"); });
    expect(await refusal(() => apply(paths, planHash))).toMatchObject({ code: "project_ids_outcome_uncertain", nextStep: "project-ids apply", committed: true, state: "upgrade_needed" });
    vi.restoreAllMocks();
    expect(await apply(paths, planHash)).toMatchObject({ alreadyApplied: true, backup: null });
  }, CYCLE);

  it("repairs a database once", async () => {
    const paths = installation(shape), { planHash } = inspect(paths);
    await apply(paths, planHash);
    expect(await unchanged(paths, () => apply(paths, "0".repeat(64)))).toMatchObject({ code: "project_ids_evidence_refused", nextStep: "upgrade inspect", findings: ["repaired"] });
    expect(await unchanged(paths, () => inspect(paths))).toMatchObject({ code: "upgrade_wrong_state", nextStep: "upgrade inspect", findings: ["repaired"] });
    // A receipt that does not verify is never taken for a database without a repair.
    edit(paths, database => database.prepare("UPDATE controller_settings SET value_json='{}' WHERE key=?").run(PROJECT_ID_REPAIR_SETTING));
    for (const operation of [() => inspect(paths), () => apply(paths, planHash), () => inspectSqliteProjectIdImports(paths, {})]) {
      expect(await unchanged(paths, operation)).toMatchObject({ code: "project_ids_evidence_refused", nextStep: "none", findings: ["receipt_malformed"] });
    }
  }, CYCLE);

  it("lists the same recorded results before and after the repair, and continues only over the same database", async () => {
    const paths = installation(shape, database => {
      seed(database);
      for (let index = 0; index < 100; index++) batch(database, `batch-${String(index).padStart(3, "0")}`, OLD_IMPORTED);
    });
    const untouched = files(paths), first = inspectSqliteProjectIdImports(paths, {});
    expect(first).toMatchObject({ state: "upgrade_needed", schemaVersion: shape, target: SUPPORTED_SCHEMA_VERSION, preflight: HASH, repair: "none", count: 101, offset: 0, nextOffset: 100, notListed: { unpublished: 1, operator: 0 } });
    const second = inspectSqliteProjectIdImports(paths, { offset: 100, expect: first.preflight });
    expect(second).toMatchObject({ offset: 100, nextOffset: null, imports: [{ id: "batch-done", recordedTargetProjectId: OLD_IMPORTED, targetProjectId: OLD_IMPORTED }] });
    expect(await refusal(() => inspectSqliteProjectIdImports(paths, { offset: 101, expect: first.preflight }))).toMatchObject({ code: "upgrade_invalid_input", nextStep: "project-ids imports", findings: ["offset_out_of_range"] });
    expect(files(paths)).toEqual(untouched);

    await apply(paths, inspect(paths).planHash);
    expect(await refusal(() => inspectSqliteProjectIdImports(paths, { offset: 100, expect: first.preflight }))).toMatchObject({ code: "upgrade_base_changed", nextStep: "project-ids imports" });
    const repaired = inspectSqliteProjectIdImports(paths, {});
    expect(repaired).toMatchObject({ repair: "applied", count: 101, nextOffset: 100, notListed: { unpublished: 1, operator: 0 } });
    expect(repaired.imports).toEqual(first.imports.map(entry => ({ ...entry, targetProjectId: "imported" })));
  }, CYCLE);
});

describe("what the repair's commands refuse before they read the database", () => {
  it("checks the target and the input before any lock or file", async () => {
    const root = mkdtempSync(join(tmpdir(), "project-id-repair-")); roots.push(root);
    const paths = resolveAppPaths(join(root, "data"), join(root, "state")), backup = backups(paths);
    const invalid = { code: "upgrade_invalid_input", committed: false };
    for (const file of ["mapping.json", "", undefined, 7]) expect(await refusal(() => inspectSqliteProjectIdRepair(paths, { mappingFile: file as string }, schedules))).toMatchObject(invalid);
    for (const command of [{ expect: "0" }, { expect: "A".repeat(64) }, { expect: "0".repeat(64), force: true }, {}]) {
      expect(() => applySqliteProjectIdRepair(paths, command as { expect: string }, backup, schedules)).toThrow(UpgradeError);
    }
    for (const page of [{ offset: 1 }, { expect: "0".repeat(64) }, { offset: 0, expect: "0".repeat(64) }, { offset: 1, expect: "0" }]) {
      expect(await refusal(() => inspectSqliteProjectIdImports(paths, page))).toMatchObject({ ...invalid, nextStep: "project-ids imports" });
    }
    const above = SUPPORTED_SCHEMA_VERSION + 1;
    expect(() => inspectSqliteProjectIdRepair(paths, { mappingFile: join(root, "none.json") }, schedules, above)).toThrow("Unsupported schema target.");
    expect(() => applySqliteProjectIdRepair(paths, { expect: "0".repeat(64) }, backup, schedules, above)).toThrow("Unsupported schema target.");
    expect(() => inspectSqliteProjectIdImports(paths, {}, above)).toThrow("Unsupported schema target.");
    // The mapping file is read before the locks as well.
    expect(await refusal(() => inspectSqliteProjectIdRepair(paths, { mappingFile: join(root, "none.json") }, schedules))).toMatchObject({ code: "project_ids_mapping_invalid", findings: ["mapping_unreadable"] });
    expect(existsSync(paths.dataDirectory)).toBe(false);
    expect(backup.calls).toBe(0);
  });

  it("refuses while the controller runs and over an untrusted fence", async () => {
    const paths = installation(49), { planHash } = inspect(paths), backup = backups(paths);
    const operations = [() => inspect(paths), () => apply(paths, planHash, backup), () => inspectSqliteProjectIdImports(paths, {})];
    const lock = acquireControllerLock(paths.controllerLockPath);
    try { for (const operation of operations) expect(await unchanged(paths, operation)).toMatchObject({ code: "upgrade_owner_running", nextStep: "stop the controller" }); } finally { lock.release(); }
    rmSync(witnessFile(paths));
    for (const operation of operations) expect(await unchanged(paths, operation)).toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence resume", state: "fenced" });
    expect(backup.calls).toBe(0);
  }, CYCLE);
});

describe("the composition of the repair", () => {
  it("takes the pre-project-id-repair backup and reads the real schedule files", async () => {
    const paths = installation(49), directory = join(paths.dataDirectory, "..", "operator-backups");
    const { planHash, review } = inspectProjectIdRepair(paths, { mappingFile: mapping(paths) });
    expect(review).toMatchObject({ schedules: { format: 1, affectedProjects: 0, truncated: false } });
    const result = await applyProjectIdRepair(paths, { expect: planHash }, { directory, applicationVersion: "0.0.0-fixture" });
    expect(result).toMatchObject({ alreadyApplied: false, planRemoved: true });
    expect(result.backup!.slice(directory.length + 1)).toMatch(/^pre-project-id-repair-v49-[0-9a-f-]{36}$/);
    expect(inspectProjectIdImports(paths, {})).toMatchObject({ repair: "applied", count: 1 });
  }, CYCLE);

  it("reports refused schedule files by their fixed name and reason, and changes nothing", async () => {
    const paths = installation(49), { planHash } = inspectProjectIdRepair(paths, { mappingFile: mapping(paths) });
    const operations = join(realpathSync(paths.dataDirectory), "state.sqlite3.backup-operations"), directory = join(paths.dataDirectory, "..", "operator-backups");
    if (!existsSync(operations)) mkdirSync(operations, { mode: 0o700 });
    writeFileSync(join(operations, "user-schedules.json"), "{}", { mode: 0o600 });
    for (const operation of [() => inspectProjectIdRepair(paths, { mappingFile: mapping(paths) }), () => applyProjectIdRepair(paths, { expect: planHash }, { directory, applicationVersion: "0.0.0-fixture" })]) {
      expect(await unchanged(paths, operation)).toMatchObject({ code: "project_ids_schedule_refused", nextStep: "project-ids inspect", committed: false, findings: ["schedule_file_invalid"] });
    }
    expect(existsSync(directory)).toBe(false);
  }, CYCLE);
});
