// test-tier: heavy (durable SQLite migrations)
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { emptyTelemetry } from "@/server/modules/verification";
import type { TestRunOrigin } from "@/server/state-store";
import { legacySourceEvidence } from "@/server/test-source-attribution";
import type { TestRun } from "@/shared/contracts";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { resumeFixtureSecurity, upgradeFixture } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { rewindClaimSlots } from "./fixtures/schema-rewind";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { SECURITY_COVERAGE } from "./security-coverage";
import { SqliteStateStore } from "./sqlite-state-store";
import {
  applyTestRunOriginMigration, TEST_RUN_ORIGIN_TABLES, TEST_RUN_ORIGIN_VERSION, testRunOriginChecksum, testRunOriginMigration,
} from "./test-run-origin-migration";
import { structuralSteps } from "./upgrade-plan";
import { addRegistration } from "../../../../tests/support/stored-state";

/**
 * Step 62 (D3-7): the empty origin table and its guards on a fresh database
 * and on a schema-61 one, its recognition, and its place in the explicit
 * upgrade, the backup and the restore. The origins' own rules are tested in
 * test-run-origin.test.ts.
 */
const roots: string[] = [], databases: Database.Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "test-run-origin-migration-")); roots.push(root); return root; };
const RECOGNITION = /Unsupported or unrecognized database schema/;

function memory(target?: number): Database.Database {
  const database = unmanagedFixtureDatabase(":memory:");
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, target === undefined ? {} : { target });
  return database;
}
function run(projectId: string, path: string, overrides: Partial<TestRun> = {}): TestRun {
  return {
    id: randomUUID(), projectId, worktreePath: path, worktreeHead: "abc", worktreeBranch: "main", worktreeDirty: false,
    presetId: "node:test", presetName: "test", adapter: "node", actor: "local-user", phase: "queued", queuePosition: null,
    executable: "pnpm", args: ["test"], cwd: path, queuedAt: new Date().toISOString(), startedAt: null, finishedAt: null, exitCode: null,
    signal: null, error: null, logs: [], environmentMode: "clean", environmentProfile: "unit", inheritedServerProfile: null,
    environmentVariableNames: [], source: legacySourceEvidence(), telemetry: emptyTelemetry("observed"), ...overrides,
  };
}
const finished = (value: TestRun): TestRun => ({ ...value, phase: "passed", exitCode: 0,
  telemetry: { ...emptyTelemetry("observed"), cleanup: "confirmed", finalizedAt: value.queuedAt } });
function origin(saved: TestRun, key: string): TestRunOrigin {
  const principal = { kind: "installation" } as const, credentialId = "anonymous-installation";
  return {
    registrationId: saved.projectId, projectId: null, mappingVersion: 1, reservationId: null, principal, args: [],
    session: { id: randomUUID(), generation: 1, binding: { kind: "credential", credentialId, generation: 0, path: "anonymous_installation" } },
    intent: { principal, credentialId, credentialGeneration: 0, projectId: null, worktree: saved.worktreePath, preset: saved.presetId,
      key, digest: "a".repeat(64), digestVersion: 1 },
  };
}

describe("schema step 62: test run origins", () => {
  it("is an explicit target below the supported 64, with its name, checksum, structural step and fence coverage", () => {
    expect([TEST_RUN_ORIGIN_VERSION, SUPPORTED_SCHEMA_VERSION]).toEqual([62, 64]);
    expect(testRunOriginMigration.name).toBe("test-run-origins");
    expect(testRunOriginChecksum).toBe(createHash("sha256").update(`62\0test-run-origins\0${testRunOriginMigration.sql}`).digest("hex"));
    expect(structuralSteps(61, 62)).toEqual([{ version: 62, name: "test-run-origins", checksum: testRunOriginChecksum }]);
    expect(SECURITY_COVERAGE.find(step => step.version === 62)).toMatchObject({ version: 62, tables: TEST_RUN_ORIGIN_TABLES });
  });

  it("creates an empty origin table on a fresh database, recognised at 62 and refused at ceiling 61", () => {
    const database = memory(62);
    expect(inspectSchema(database)).toEqual({ version: 62, fresh: false });
    expect(database.prepare("SELECT count(*) FROM test_run_origins").pluck().get()).toBe(0);
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=62").get())
      .toEqual({ name: "test-run-origins", checksum: testRunOriginChecksum });
    expect(() => inspectSchema(database, 61)).toThrow(RECOGNITION);
    // The rewind other steps' fixtures use removes the whole step.
    rewindClaimSlots(database);
    expect(inspectSchema(database, 59)).toEqual({ version: 59, fresh: false });
    expect(database.prepare("SELECT count(*) FROM sqlite_master WHERE name LIKE '%test_run_origin%' OR name='test_run_intent_key'").pluck().get()).toBe(0);
  });

  it("applies once, only inside the ordered schema transaction", () => {
    const database = memory(61);
    expect(() => applyTestRunOriginMigration(database)).toThrow("Migration 62 requires the ordered schema transaction.");
    database.transaction(() => { applyTestRunOriginMigration(database); applyTestRunOriginMigration(database); }).immediate();
    expect(inspectSchema(database).version).toBe(62);
  });

  it("changes nothing of a schema-61 database but the new step, and nothing at all when it is interrupted", () => {
    const database = memory(61);
    database.exec(`INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
      VALUES('p','App','/synthetic/app',4100,'node','node','[]','/',45000,'now','now');
      INSERT INTO test_runs(id,project_id,worktree_path,worktree_head,worktree_dirty,preset_id,preset_name,adapter,actor,phase,executable,args_json,cwd,queued_at,logs_json,idempotency_key)
      VALUES('old','p','/synthetic/app','abc',0,'node:test','test','node','agent:mcp:old','queued','pnpm','[]','/synthetic/app','2026-01-01T00:00:00.000Z','[]','old-key')`);
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").pluck().all() as string[];
    const contents = () => Object.fromEntries(tables.map(table => [table, database.prepare(`SELECT * FROM ${table}`).all()]));
    const objects = () => database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all() as { name: string }[];
    const before = contents(), structure = objects();

    expect(() => initializeSchema(database, false, () => { throw new Error("interrupted 62"); }, { target: 62 })).toThrow("interrupted 62");
    expect([contents(), objects()]).toEqual([before, structure]);
    expect(inspectSchema(database).version).toBe(61);

    initializeSchema(database, false, inspectSchema, { target: 62 });
    expect(inspectSchema(database).version).toBe(62);
    const { schema_migrations: steps, ...rows } = contents(), { schema_migrations: oldSteps, ...oldRows } = before;
    expect(rows).toEqual(oldRows);
    expect(steps.slice(0, -1)).toEqual(oldSteps);
    // No origin is reconstructed for a run that already exists.
    expect(database.prepare("SELECT count(*) FROM test_run_origins").pluck().get()).toBe(0);
    const known = new Set(structure.map(object => object.name));
    expect(objects().filter(object => known.has(object.name))).toEqual(structure);
  });

  it.each([
    ["a wrong name", "UPDATE schema_migrations SET name='other' WHERE version=62"],
    ["a wrong checksum", "UPDATE schema_migrations SET checksum='wrong' WHERE version=62"],
    ["no record of the step", "DELETE FROM schema_migrations WHERE version=62"],
    ["a missing guard", "DROP TRIGGER test_run_origin_update"],
    ["a missing trim", "DROP TRIGGER test_run_origin_summary_trim"],
    ["a missing fence trigger", "DROP TRIGGER security_test_run_origins_insert"],
    ["a weakened guard", "DROP TRIGGER test_run_origin_delete; CREATE TRIGGER test_run_origin_delete BEFORE DELETE ON test_run_origins BEGIN SELECT 1; END"],
    ["an added column", "ALTER TABLE test_run_origins ADD COLUMN note TEXT"],
    ["no unique intent index", "DROP INDEX test_run_intent_key"],
  ])("refuses a schema-62 database with %s", (_label, sql) => {
    const database = memory(62);
    database.exec(sql);
    expect(() => inspectSchema(database)).toThrow(RECOGNITION);
  });
});

describe("schema step 62 on durable installations", () => {
  it("sends a released schema-49 installation to the explicit upgrade, keeps its runs without an origin and then records new ones", async () => {
    const root = temporary(), path = join(root, "state.sqlite3");
    const old = openStoreAt49(path);
    const project = addRegistration(old, { name: "App", repositoryPath: root, port: 3700, executable: "node", args: [] });
    const legacy = finished(run(project.id, root)), pending = run(project.id, root);
    try { old.saveTestRun(legacy, "legacy-key"); old.saveTestRun(pending); } finally { old.close(); }

    expect(() => new SqliteStateStore(path)).toThrow(expect.objectContaining({ code: "upgrade_required" }));
    expect(await upgradeFixture(path)).toMatch(/^[0-9a-f]{64}$/);

    const store = new SqliteStateStore(path);
    try {
      expect(store.schemaVersion()).toBe(64);
      expect(store.getTestRun(legacy.id)).toMatchObject({ phase: "passed", exitCode: 0 });
      expect(store.findTestRunByIdempotency("local-user", "legacy-key")?.id).toBe(legacy.id);
      expect(store.getTestRun(pending.id)?.phase).toBe("interrupted");
      for (const { id } of [legacy, pending]) {
        expect(store.testRunRegistrationId(id)).toBe(project.id);
        expect(store.getTestRunOrigin(id)).toBeNull();
      }
      const saved = run(project.id, root), value = origin(saved, "new-key");
      store.saveTestRun(saved, "new-key", undefined, value);
      expect(store.getTestRunOrigin(saved.id)).toEqual(value);
    } finally { store.close(); }
  }, 30_000);

  it("keeps origins through a reopen, a backup and a restore, and still refuses their intent keys and run IDs", async () => {
    const root = temporary(), path = join(root, "state.sqlite3"), backup = join(root, "backup"), target = join(root, "restored", "state.sqlite3");
    const first = new SqliteStateStore(path);
    const project = addRegistration(first, { name: "App", repositoryPath: root, port: 3700, executable: "node", args: [] });
    const saved = run(project.id, root), value = origin(saved, "kept");
    first.saveTestRun(saved, "kept", undefined, value);
    first.saveTestRun(finished(saved));
    first.close();

    const store = new SqliteStateStore(path);
    try {
      expect(store.findTestRunIntents("anonymous-installation", 0, "kept")).toEqual([{ ...value, runId: saved.id }]);
      const manifest = await createControllerBackup(store, backup, { applicationVersion: "test", attachmentDirectory: join(root, "attachments") });
      expect(manifest.database.schemaVersion).toBe(64);
    } finally { store.close(); }

    restoreControllerBackup(backup, target);
    await resumeFixtureSecurity(target);
    const restored = new SqliteStateStore(target);
    try {
      expect(restored.schemaVersion()).toBe(64);
      expect(restored.getTestRun(saved.id)?.phase).toBe("passed");
      expect(restored.findTestRunIntents("anonymous-installation", 0, "kept")).toEqual([{ ...value, runId: saved.id }]);
      const repeated = run(project.id, root);
      expect(() => restored.saveTestRun(repeated, "kept", undefined, origin(repeated, "kept"))).toThrow("invalid test run origin");
      expect(restored.getTestRun(repeated.id)).toBeNull();
    } finally { restored.close(); }
  }, 30_000);
});
