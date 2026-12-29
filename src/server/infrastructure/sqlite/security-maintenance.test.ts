// test-tier: heavy (file fixtures and offline maintenance)
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { addRegistration } from "../../../../tests/support/stored-state";
import { createFencedDatabase, openStoreAt, RELEASED_SCHEMA_VERSION } from "./fixtures/released-schema";
import { inspectSqliteProjectIds } from "./index";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { applySqliteUpgrade, inspectSqliteUpgrade } from "./upgrade-maintenance";
import { upgradePlanRoot } from "./upgrade-plan";

/*
 * Knowledge project IDs outside the contract grammar do not stop the fence's
 * establishment or its quarantine: both must still reach a trusted database at
 * the supported schema with the upgrade marker pending, where the IDs can be
 * listed. Only the upgrade refuses them, so no mapping act ever runs on one.
 */
const CYCLE = 30_000;
const AT = "2026-12-01T00:00:00.000Z";
const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const INVALID = [{ id: "has space", status: "active" }, { id: "nul\u0000suffix", status: "archived" }] as const;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const newPaths = (): AppPaths => { const root = mkdtempSync(join(tmpdir(), "fence-project-ids-")); roots.push(root); return resolveAppPaths(join(root, "data"), join(root, "state")); };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const read = <T,>(paths: AppPaths, operation: (database: Database.Database) => T): T => {
  const database = unmanagedFixtureDatabase(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return operation(database); } finally { database.close(); }
};
const projects = (paths: AppPaths) => read(paths, database => database.prepare("SELECT * FROM knowledge_projects ORDER BY rowid").all());
const preflight = (paths: AppPaths) => maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF).preflight;

/** A schema-40 database that never had a fence, brought to the supported schema by the establishment. */
function established() {
  const paths = newPaths(); mkdirSync(paths.dataDirectory, { mode: 0o700 });
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try {
    database.exec(readFileSync(new URL("./fixtures/schema-v40.sql", import.meta.url), "utf8"));
    for (const { id, status } of INVALID) database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'Fixture',?,1,?,?)").run(id, status, AT, AT);
  } finally { database.close(); }
  chmodSync(paths.databasePath, 0o600);
  const before = projects(paths);
  return { paths, before, result: maintainSqliteSecurityFence(paths, { action: "establish", expect: preflight(paths) }, HANDOFF) };
}
/** A schema-49 installation with a registration, whose witness is lost, brought to the supported schema by the quarantine. */
function quarantined() {
  const paths = newPaths();
  createFencedDatabase(paths.databasePath, RELEASED_SCHEMA_VERSION);
  const store = openStoreAt(paths.databasePath, RELEASED_SCHEMA_VERSION);
  try {
    for (const { id, status } of INVALID) store.saveKnowledgeProject({ id, name: "Fixture", status, revision: 1, createdAt: AT, updatedAt: AT }, "fixture");
    addRegistration(store, { name: "app", repositoryPath: "/code/app", port: 4998, executable: "node", args: [] });
  } finally { store.close(); }
  rmSync(witnessFile(paths));
  const before = projects(paths);
  return { paths, before, result: maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight(paths), mode: "token" }, HANDOFF) };
}

describe("fence maintenance of a database with Knowledge project IDs outside the grammar", () => {
  it.each([["establishment", established, false], ["quarantine", quarantined, true]] as const)("%s reaches a trusted pending target where the IDs are listed and the upgrade refuses them", async (_name, build, isQuarantine) => {
    const { paths, before, result } = build();
    expect(result).toMatchObject({ trusted: true, changed: true, quarantined: isQuarantine, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    expect(projects(paths)).toEqual(before);

    const status = inspectSqliteUpgrade(paths);
    expect(status).toMatchObject({ state: "upgrade_needed", nextStep: "project-ids inspect", schemaVersion: SUPPORTED_SCHEMA_VERSION, marker: "pending", projectIds: { count: 2, projects: INVALID } });
    expect(status).not.toHaveProperty("planHash");
    expect(inspectSqliteProjectIds(paths, {})).toMatchObject({ state: "upgrade_needed", schemaVersion: SUPPORTED_SCHEMA_VERSION, target: SUPPORTED_SCHEMA_VERSION,
      preflight: status.preflight, totalProjects: 2, nextOffset: null, projectIds: { count: 2, truncated: false, projects: INVALID } });

    const witness = readFileSync(witnessFile(paths), "utf8");
    let backups = 0;
    await expect(applySqliteUpgrade(paths, { expect: "a".repeat(64) }, async () => { backups++; throw new Error("no backup is expected"); }))
      .rejects.toMatchObject({ code: "upgrade_project_ids_invalid", nextStep: "project-ids inspect", state: "upgrade_needed", committed: false });
    expect(backups).toBe(0);
    expect(existsSync(upgradePlanRoot(canonical(paths)))).toBe(false);
    expect(readFileSync(witnessFile(paths), "utf8")).toBe(witness);
    expect(projects(paths)).toEqual(before);
    // Structure only: the marker is still pending and the append-only journal holds nothing, not even for the registration.
    read(paths, database => {
      expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").all()).toEqual([{ state: "pending", plan_hash: null }]);
      expect(database.prepare("SELECT count(*) FROM project_mapping_journal").pluck().get()).toBe(0);
      expect(database.prepare("SELECT parent_project_id FROM projects").pluck().all()).toEqual(isQuarantine ? [null] : []);
    });
  }, CYCLE);
});
