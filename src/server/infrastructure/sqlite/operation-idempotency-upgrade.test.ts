// test-tier: heavy (durable SQLite migrations)
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createControllerBackup } from "../../controller-backup";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { SqliteStateStore } from "./sqlite-state-store";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { establishSqliteSecurityFence, maintainSqliteSecurityFence } from "./security-maintenance";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup } from "./upgrade-maintenance";
import { upgradePlanPath } from "./upgrade-plan";
import type { UpgradeError } from "./upgrade-contract";
import { createFencedAt49, createFencedDatabase, openStoreAt } from "./fixtures/released-schema";
import { addRegistration } from "../../../../tests/support/stored-state";

/**
 * D1b decision 1: the upgrade source matrix, at the supported target 64 since
 * D3-7. The released 49 and a pending 64 are the supported sources; a database
 * at an intermediate schema (50 to 63, built only by unreleased integration
 * builds) is refused by its opening, whatever its marker or fence, before any
 * fence state, proposal, plan file or backup. The upgrade's own rules for such
 * a source (a completed one refused, a pending marker's proposal kept, an
 * untrusted fence's next step) are exercised at the explicit lower target 63.
 */
const CYCLE = 30_000;
/** The highest explicit target below the supported one: every intermediate source has its own rules there. */
const LOWER = 63;
const INTERMEDIATE = [50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63];
/** The versions after `source` up to `target`. */
const stepsTo = (source: number, target: number) => Array.from({ length: target - source }, (_, index) => source + index + 1);
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const installation = (): AppPaths => { const root = mkdtempSync(join(tmpdir(), "idempotency-upgrade-")); roots.push(root); return resolveAppPaths(join(root, "data")); };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const backups = (paths: AppPaths, calls: { count: number }, schemaCeiling?: number): UpgradeBackup => async source => {
  calls.count++;
  const destination = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory, schemaCeiling }) };
};
/** The database and its WAL; a missing and an empty WAL are the same state (a read-only open may create an empty one). */
const bytes = (paths: AppPaths) => [paths.databasePath, `${paths.databasePath}-wal`].map(file => existsSync(file) && statSync(file).size > 0 ? readFileSync(file).toString("base64") : "empty");
const failure = async (operation: () => unknown): Promise<UpgradeError> => {
  try { await operation(); } catch (error) { return error as UpgradeError; }
  throw new Error("expected a refusal");
};
const raw = <T,>(paths: AppPaths, read: (database: Database.Database) => T): T => {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
const version = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get());
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const markerState = (paths: AppPaths) => raw(paths, database => database.prepare("SELECT state FROM upgrade_marker").pluck().get());
/** What a refusal leaves: the database and its WAL, the witness, the plan file and what lies beside the data directory (backups), other than the state directory that holds the controller lock. */
const evidence = (paths: AppPaths) => ({ database: bytes(paths), witness: existsSync(witnessFile(paths)) ? readFileSync(witnessFile(paths), "utf8") : "missing",
  plan: existsSync(upgradePlanPath(canonical(paths))), beside: readdirSync(join(paths.dataDirectory, "..")).filter(name => name !== "state").sort() });
/** Every command and the ordinary opening at the supported target refuse the intermediate database in the same words, before any effect. */
async function refusedAsIntermediate(paths: AppPaths, name: string): Promise<void> {
  const calls = { count: 0 }, expect64 = "0".repeat(64), before = evidence(paths);
  const refused: Array<[string, () => unknown]> = [
    ["upgrade inspect", () => inspectSqliteUpgrade(paths)],
    ["upgrade apply", () => applySqliteUpgrade(paths, { expect: expect64 }, backups(paths, calls))],
    ["fence inspect", () => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF)],
    ["fence establish", () => maintainSqliteSecurityFence(paths, { action: "establish", expect: expect64 }, HANDOFF)],
    ["fence establish with a backup", () => establishSqliteSecurityFence(paths, { action: "establish", expect: expect64 }, HANDOFF, backups(paths, calls))],
    ["fence resume", () => maintainSqliteSecurityFence(paths, { action: "resume", expect: expect64, mode: "token" }, HANDOFF)],
    ["the store", () => new SqliteStateStore(paths.databasePath)],
  ];
  for (const [entry, operation] of refused) {
    const error = await failure(operation);
    expect(error, `${name}: ${entry}`).toMatchObject({ name: "UpgradeError", code: "upgrade_intermediate_schema", nextStep: "none", state: "upgrade_needed", committed: false });
    expect(error.message, `${name}: ${entry}`).toMatch(/unreleased intermediate schema/);
  }
  expect(calls.count, name).toBe(0);
  expect(evidence(paths), name).toEqual(before);
  expect(before.plan, name).toBe(false);
}
/** `auth fence resume` at `target` of a trusted database, after removing its witness (it becomes untrusted). */
function resumeAt(paths: AppPaths, target: number) {
  rmSync(witnessFile(paths));
  const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF, target);
  return maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" }, HANDOFF, target);
}

describe("the upgrade to 64", () => {
  it("takes the released 49 through inspect and apply to 64 once, with the bound backup, marker and plan hash, and reports a repeated apply as applied", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    const inspection = inspectSqliteUpgrade(paths);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, target: 64, marker: "absent" });
    expect(inspection.plan!.steps.map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64]);
    const result = await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls));
    expect(result).toMatchObject({ state: "current", alreadyApplied: false, planHash: inspection.planHash, schemaVersion: 64, planRemoved: true });
    expect(calls.count).toBe(1);
    expect(raw(paths, database => database.prepare("SELECT state,plan_hash FROM upgrade_marker").get())).toEqual({ state: "complete", plan_hash: inspection.planHash });
    expect(raw(paths, database => database.prepare("SELECT count(*) FROM operation_idempotency").pluck().get())).toBe(0);
    const again = await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls));
    expect(again).toMatchObject({ state: "current", alreadyApplied: true, backup: null });
    expect(calls.count).toBe(1);
    expect(raw(paths, database => database.prepare("SELECT count(*) FROM controller_audit_events WHERE event_type='authentication.upgrade_applied'").pluck().get())).toBe(1);
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it.each(INTERMEDIATE)("refuses a database at %i, completed, pending or untrusted, before any fence state, proposal, plan file, backup or ordinary admission", async source => {
    const paths = installation(), calls = { count: 0 };
    createFencedDatabase(paths.databasePath, source);
    expect(markerState(paths)).toBe("complete");
    await refusedAsIntermediate(paths, "complete");
    expect(version(paths)).toBe(source);
    // An explicit target at the source's own level is not an intermediate upgrade.
    expect(inspectSqliteUpgrade(paths, source)).toMatchObject({ state: "current" });
    // At an explicit lower target above the source the opening recognises it, and the upgrade itself refuses the completed source.
    if (source < LOWER) {
      const before = evidence(paths);
      for (const operation of [() => inspectSqliteUpgrade(paths, LOWER), () => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, calls, LOWER), LOWER)]) {
        expect(await failure(operation)).toMatchObject({ name: "UpgradeError", code: "upgrade_intermediate_schema", nextStep: "none", state: "upgrade_needed", committed: false });
      }
      expect(calls.count).toBe(0);
      expect(evidence(paths)).toEqual(before);
      expect(before.plan).toBe(false);
    }
    // Neither a pending marker nor an untrusted fence changes the verdict at the supported target.
    expect(resumeAt(paths, source)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: source });
    expect(markerState(paths)).toBe("pending");
    await refusedAsIntermediate(paths, "pending");
    rmSync(witnessFile(paths));
    await refusedAsIntermediate(paths, "untrusted");
    expect(version(paths)).toBe(source);
  }, CYCLE);

  it("takes a pending 64, reached by resume from the released 49, through inspect and apply without a structural step", async () => {
    const paths = installation(), calls = { count: 0 };
    createFencedAt49(paths.databasePath);
    expect(resumeAt(paths, 64)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: 64 });
    expect(markerState(paths)).toBe("pending");
    expect(() => new SqliteStateStore(paths.databasePath)).toThrowError(expect.objectContaining({ code: "upgrade_required" }));
    const inspection = inspectSqliteUpgrade(paths);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 64, target: 64, marker: "pending" });
    expect(inspection.plan!.steps).toEqual([]);
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls))).toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: 64 });
    expect(calls.count).toBe(1);
    expect(markerState(paths)).toBe("complete");
    // The ordinary store opens the result, and a fenced write commits under one transaction epoch.
    const store = new SqliteStateStore(paths.databasePath);
    try { addRegistration(store, { name: "After", repositoryPath: join(paths.dataDirectory, "..", "repo"), port: 3456, executable: "pnpm", args: ["dev"] }); } finally { store.close(); }
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);
});

describe("the upgrade of an intermediate source at the explicit lower target 63", () => {
  it.each([52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62])("keeps the proposal of a pending %i (no unexpected grants) and applies it to 63", async source => {
    const paths = installation(), calls = { count: 0 };
    createFencedDatabase(paths.databasePath, source);
    expect(resumeAt(paths, source)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: source });
    const inspection = inspectSqliteUpgrade(paths, LOWER);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: source, target: LOWER, marker: "pending" });
    expect(inspection.plan!.steps.map(step => step.version)).toEqual(stepsTo(source, LOWER));
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls, LOWER), LOWER)).toMatchObject({ state: "current", schemaVersion: LOWER });
    expect(calls.count).toBe(1);
    expect(version(paths)).toBe(LOWER);
    // An ordinary store at that target opens the result, and a fenced write commits under one transaction epoch.
    const store = openStoreAt(paths.databasePath, LOWER);
    try { addRegistration(store, { name: "After", repositoryPath: join(paths.dataDirectory, "..", "repo"), port: 3456, executable: "pnpm", args: ["dev"] }); } finally { store.close(); }
    openStoreAt(paths.databasePath, LOWER).close();
  }, CYCLE);

  it("keeps the unexpected-grants refusal of a pending 52", async () => {
    const paths = installation();
    createFencedDatabase(paths.databasePath, 52);
    resumeAt(paths, 52);
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try {
      database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('owner-1','owner','active')").run();
      database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('owner-1','admin','installation',NULL,'2026-11-20T00:00:00.000Z')").run();
      SecurityFence.attach(canonical(paths), database, true);
    } finally { database.close(); }
    const refused = await failure(() => inspectSqliteUpgrade(paths, LOWER));
    expect(refused).toMatchObject({ code: "upgrade_authority_unexpected", nextStep: "upgrade inspect" });
    expect(existsSync(upgradePlanPath(canonical(paths)))).toBe(false);
  }, CYCLE);

  it("keeps the next step of an untrusted 52 whose marker still says complete", async () => {
    const paths = installation();
    createFencedDatabase(paths.databasePath, 52);
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try { database.prepare("UPDATE security_checkpoint SET epoch=lower(hex(randomblob(32)))").run(); } finally { database.close(); }
    expect(markerState(paths)).toBe("complete");
    expect(inspectSqliteUpgrade(paths, LOWER)).toMatchObject({ state: "fenced", nextStep: "auth fence resume", schemaVersion: 52, marker: "complete" });
    const applied = await failure(() => applySqliteUpgrade(paths, { expect: "0".repeat(64) }, backups(paths, { count: 0 }, LOWER), LOWER));
    expect(applied).toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence resume", state: "fenced" });
  }, CYCLE);
});
