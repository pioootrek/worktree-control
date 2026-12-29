// test-tier: heavy (durable SQLite migrations)
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { validateDatabase } from "./database-validation";
import { exact } from "./fixtures/exact-rows";
import { establishFixtureSecurity, resumeFixtureSecurity, upgradeFixture } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { rewindKnowledgeImportOrigins, rewindRemoteRegistrations } from "./fixtures/schema-rewind";
import {
  applyKnowledgeImportOriginMigration, KNOWLEDGE_IMPORT_ORIGIN_VERSION, knowledgeImportOriginChecksum, knowledgeImportOriginMigration, knowledgeImportOriginViolation,
} from "./knowledge-import-origin-migration";
import { schemaTarget, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { SECURITY_COVERAGE, schemaTriggersAt, STEP_TRIGGERS } from "./security-coverage";
import { SqliteStateStore } from "./sqlite-state-store";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";

/**
 * Step 64 (F-ID2): the empty table of import origins on a fresh database and
 * on a schema-63 one, its recognition, what validation refuses in it, and its
 * place in fence establishment, the explicit upgrade, the backup and the
 * restore. Who reads the origins is tested with the readers.
 */
const roots: string[] = [], databases: Database.Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "import-origin-migration-")); roots.push(root); return root; };
const RECOGNITION = /Unsupported or unrecognized database schema/;
const AT = "2026-12-29T10:00:00.000Z", COMMIT = "c".repeat(40), OLD = "old project";
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };

function memory(target?: number): Database.Database {
  const database = unmanagedFixtureDatabase(":memory:");
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
}
const project = (database: Database.Database, id: string) => database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'P','active',1,?,?)").run(id, AT, AT);
const origin = (database: Database.Database, projectId: unknown, sourceId: unknown, derivation: unknown) =>
  database.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES(?,?,?)").run(projectId, sourceId, derivation);
const origins = (database: Database.Database) => database.prepare("SELECT * FROM knowledge_import_origins ORDER BY project_id,source_id").all();
const objects = (database: Database.Database) => database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all() as Array<{ name: string }>;
const tableSql = (database: Database.Database) => database.prepare("SELECT sql FROM sqlite_master WHERE name='knowledge_import_origins'").pluck().get();

/** Imports of a schema-63 database: a published batch with a source row, a published one without any, and a failed and a staging one. */
function populate(database: Database.Database): void {
  project(database, "project-a");
  const batch = database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,status,cursor,total_items,created_at,updated_at,published_at,authentication_method)
    VALUES(?,?,?,?,'origin',?,'project-a','P','installation',?,?,?,?,?,?,'none')`);
  for (const [source, status, cursor, total] of [["hub", "published", 1, 1], ["empty", "published", 0, 0], ["broken", "failed", 0, 1], ["waiting", "staging", 0, 1]] as const) {
    batch.run(`batch-${source}`, `plan-${source}`, `hash-${source}`, source, COMMIT, status, cursor, total, AT, AT, status === "published" ? AT : null);
  }
  database.exec(`INSERT INTO knowledge_import_staging(batch_id,ordinal,mapping_json) VALUES('batch-waiting',0,'{}');
    INSERT INTO knowledge_import_sources(rowid,id,project_id,batch_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,original_payload_json,created_at,target_revision)
      VALUES(17,'source-1','project-a','batch-hub','hub','origin','${COMMIT}','docs/one.json',NULL,'${"d".repeat(64)}',1,'task','task-1','{}','${AT}',1);`);
}

describe("schema step 64: knowledge import origins", () => {
  it("is the supported version with its name, checksum and structural step, and adds no trigger and no fence coverage", () => {
    expect([KNOWLEDGE_IMPORT_ORIGIN_VERSION, SUPPORTED_SCHEMA_VERSION, schemaTarget(), upgradeTarget()]).toEqual([64, 64, 64, 64]);
    expect(knowledgeImportOriginMigration.name).toBe("knowledge-import-origins");
    expect(knowledgeImportOriginChecksum).toBe(createHash("sha256").update(`64\0knowledge-import-origins\0${knowledgeImportOriginMigration.sql}`).digest("hex"));
    expect(structuralSteps(63, 64)).toEqual([{ version: 64, name: "knowledge-import-origins", checksum: knowledgeImportOriginChecksum }]);
    // Metadata, not authority: nothing covers the table, and every trigger is step 63's.
    expect(schemaTriggersAt(64)).toEqual(schemaTriggersAt(63));
    expect([...SECURITY_COVERAGE, ...STEP_TRIGGERS].map(step => step.version)).not.toContain(64);
  });

  it("creates the empty table on a fresh database, recognised at 64 and refused at ceiling 63", () => {
    const database = memory();
    expect(inspectSchema(database)).toEqual({ version: 64, fresh: false });
    expect(() => inspectSchema(database, 63)).toThrow(RECOGNITION);
    expect(`${String(tableSql(database))};`).toBe(knowledgeImportOriginMigration.sql);
    expect(database.prepare("SELECT name,type,\"notnull\",dflt_value,pk FROM pragma_table_info('knowledge_import_origins')").all()).toEqual([
      { name: "project_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 1 },
      { name: "source_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 2 },
      { name: "derivation_project_id", type: "TEXT", notnull: 1, dflt_value: null, pk: 0 }]);
    expect(database.prepare("SELECT \"from\",\"table\",\"to\",on_delete FROM pragma_foreign_key_list('knowledge_import_origins')").all())
      .toEqual([{ from: "project_id", table: "knowledge_projects", to: "id", on_delete: "NO ACTION" }]);
    expect(database.prepare("SELECT rowid,* FROM knowledge_import_origins").all()).toEqual([]);
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=64").get()).toEqual({ name: "knowledge-import-origins", checksum: knowledgeImportOriginChecksum });
    expect(() => validateDatabase(database, 64)).not.toThrow();
  });

  it("changes nothing of a schema-63 database with imports but the new step, derives no origin, and does nothing when run again", () => {
    const database = memory(63);
    populate(database);
    const before = exact(database), structure = objects(database);
    initializeSchema(database, false, inspectSchema);
    expect(inspectSchema(database)).toEqual({ version: 64, fresh: false });
    const { schema_migrations: steps, ...rows } = exact(database), { schema_migrations: oldSteps, ...oldRows } = before;
    expect(rows).toEqual({ ...oldRows, knowledge_import_origins: {} });
    expect(Object.keys(steps)).toEqual([...Object.keys(oldSteps), "64"]);
    expect(steps).toMatchObject(oldSteps);
    const known = new Set(structure.map(object => object.name));
    expect(objects(database).filter(object => known.has(object.name))).toEqual(structure);
    expect(objects(database).filter(object => !known.has(object.name)).map(object => object.name)).toEqual(["sqlite_autoindex_knowledge_import_origins_1", "knowledge_import_origins"]);
    expect(tableSql(database)).toBe(tableSql(memory()));

    const once = exact(database), after = objects(database);
    initializeSchema(database, false, inspectSchema);
    expect([exact(database), objects(database)]).toEqual([once, after]);
  });

  it("leaves everything as it was when a later check or an act fails, and applies once, only inside the ordered schema transaction", () => {
    const database = memory(63);
    populate(database);
    const before = exact(database), structure = objects(database);
    expect(() => initializeSchema(database, false, () => { throw new Error("interrupted 64"); })).toThrow("interrupted 64");
    expect([exact(database), objects(database)]).toEqual([before, structure]);
    expect(() => initializeSchema(database, false, inspectSchema, { acts: current => { origin(current, "project-a", "hub", OLD); throw new Error("act failed"); } })).toThrow("act failed");
    expect([exact(database), objects(database)]).toEqual([before, structure]);
    // An origin an act wrote is validated before the commit, with its foreign key.
    expect(() => initializeSchema(database, false, inspectSchema, { acts: current => { origin(current, "project-a", "hub", "project-b"); } })).toThrow("(knowledge import origin)");
    expect(() => initializeSchema(database, false, inspectSchema, { acts: current => { origin(current, "missing", "hub", OLD); } })).toThrow(/foreign key check failed/);
    expect([exact(database), objects(database)]).toEqual([before, structure]);
    expect(() => applyKnowledgeImportOriginMigration(database)).toThrow("Migration 64 requires the ordered schema transaction.");
    expect([exact(database), objects(database)]).toEqual([before, structure]);
    database.transaction(() => { applyKnowledgeImportOriginMigration(database); applyKnowledgeImportOriginMigration(database); }).immediate();
    expect(inspectSchema(database).version).toBe(64);
  });

  it("stays out of every explicit lower target, which refuses a schema-64 database", () => {
    for (const target of [49, 62, 63]) {
      const database = memory(target);
      expect(tableSql(database), String(target)).toBeUndefined();
      expect(inspectSchema(database)).toEqual({ version: target, fresh: false });
      initializeSchema(database, false, current => { inspectSchema(current, target); }, { target });
      expect(inspectSchema(database).version).toBe(target);
    }
    const current = memory(), before = exact(current);
    expect(() => initializeSchema(current, false, database => { inspectSchema(database, 63); }, { target: 63 })).toThrow(RECOGNITION);
    expect(exact(current)).toEqual(before);
  });

  it.each([24, 26, 37, 38, 39, 40, 41, 42])("brings the released schema-%i fixture to 64 with the same empty table", version => {
    const database = unmanagedFixtureDatabase(":memory:");
    databases.push(database);
    database.exec(readFileSync(new URL(`./fixtures/schema-v${version}.sql`, import.meta.url), "utf8"));
    initializeSchema(database, false, inspectSchema);
    expect(inspectSchema(database)).toEqual({ version: 64, fresh: false });
    expect(tableSql(database)).toBe(tableSql(memory()));
    expect(origins(database)).toEqual([]);
  });

  const RECREATED = (change: (sql: string) => string) => `DROP TABLE knowledge_import_origins; ${change(knowledgeImportOriginMigration.sql)}`;
  it.each([
    ["a wrong name", "UPDATE schema_migrations SET name='other' WHERE version=64"],
    ["a wrong checksum", "UPDATE schema_migrations SET checksum='wrong' WHERE version=64"],
    ["no provenance", "UPDATE schema_migrations SET name=NULL,checksum=NULL WHERE version=64"],
    ["no record of the step", "DELETE FROM schema_migrations WHERE version=64"],
    ["no table", "DROP TABLE knowledge_import_origins"],
    ["an added column", "ALTER TABLE knowledge_import_origins ADD COLUMN note TEXT"],
    ["an added index", "CREATE INDEX extra ON knowledge_import_origins(derivation_project_id)"],
    ["an added trigger", "CREATE TRIGGER extra AFTER INSERT ON knowledge_import_origins BEGIN SELECT 1; END"],
    ["no primary key", RECREATED(sql => sql.replace(",\n  PRIMARY KEY(project_id, source_id)", ""))],
    ["another key order", RECREATED(sql => sql.replace("(project_id, source_id)", "(source_id, project_id)"))],
    ["no foreign key", RECREATED(sql => sql.replace(" REFERENCES knowledge_projects(id)", ""))],
    ["a cascading foreign key", RECREATED(sql => sql.replace("knowledge_projects(id)", "knowledge_projects(id) ON DELETE CASCADE"))],
    ["a nullable column", RECREATED(sql => sql.replace("derivation_project_id TEXT NOT NULL", "derivation_project_id TEXT"))],
    ["a collation that folds case", RECREATED(sql => sql.replace("source_id TEXT NOT NULL", "source_id TEXT NOT NULL COLLATE NOCASE"))],
    ["a table without rowids", RECREATED(sql => sql.replace(/\);$/, ") WITHOUT ROWID;"))],
  ])("refuses a schema-64 database with %s", (_label, sql) => {
    const database = memory(), text = tableSql(database);
    database.exec(sql);
    // Every case changes the record, the table's text or its objects.
    if (sql.startsWith("DROP TABLE knowledge_import_origins; ")) expect(tableSql(database)).not.toBe(text);
    expect(() => inspectSchema(database)).toThrow(RECOGNITION);
  });

  it("refuses the table before its step", () => {
    const database = memory(63);
    database.exec(knowledgeImportOriginMigration.sql);
    expect(refusal(() => inspectSchema(database))).toMatch(/knowledge_import_origins precedes its migration/);
  });

  it("keeps one origin for each exact project and source, and only for a project that exists", () => {
    const database = memory();
    project(database, "project-a");
    project(database, "project-b");
    // Twins that differ in case, in their form or only after a U+0000 are different sources.
    const sources = ["hub", "Hub", "hub\0", "hub\0a", "hub\0b", "\u00e9", "e\u0301"];
    for (const source of sources) origin(database, "project-a", source, OLD);
    origin(database, "project-b", "hub", "other old");
    for (const source of sources) expect(refusal(() => origin(database, "project-a", source, OLD)), JSON.stringify(source)).toMatch(/UNIQUE constraint failed/);
    expect(refusal(() => origin(database, "missing", "hub", OLD))).toMatch(/FOREIGN KEY constraint failed/);
    for (const values of [[null, "x", OLD], ["project-a", null, OLD], ["project-a", "x", null]]) expect(refusal(() => origin(database, values[0], values[1], values[2]))).toMatch(/NOT NULL constraint failed/);
    expect(database.prepare("SELECT source_id FROM knowledge_import_origins WHERE project_id='project-a' ORDER BY rowid").pluck().all()).toEqual(sources);
    expect(() => validateDatabase(database, 64)).not.toThrow();
  });

  it("accepts every ID a release could have written", () => {
    const longest = "\u{1f600}".repeat(80), wide = "\uffff".repeat(160);
    expect([longest.length, wide.length]).toEqual([160, 160]);
    for (const [source, derivation] of [["s", "x y"], ["s".repeat(160), "x".repeat(159) + "/"], [longest, longest], [wide, wide], ["a\0b", "valid\0suffix"], ["\0", "\0"], ["valid", "-leading"], ["s p", "\u0105"]]) {
      const database = memory();
      project(database, "project-a");
      origin(database, "project-a", source, derivation);
      expect(knowledgeImportOriginViolation(database), JSON.stringify([source, derivation])).toBeNull();
      expect(origins(database)).toEqual([{ project_id: "project-a", source_id: source, derivation_project_id: derivation }]);
    }
  });

  it("accepts IDs the released project transfer stored untrimmed, and keeps their bytes", () => {
    const database = memory();
    project(database, "project-a");
    // Each is one source of its own: nothing is trimmed, folded or cut.
    const sources = ["hub", " hub", "hub ", "hub\n", "\thub", "\ufeffhub", "\u00a0hub", "hub\0", "hub\0 ", " ", "\t\r\n", " ".repeat(160), "\ufeff", "\0"];
    // An ID that only its whitespace or U+FEFF keeps out of the current grammar is an old ID.
    for (const derivation of [" old", "project-a ", "project-a\n", "\ufeffproject-a", "project-a\0", " ", " ".repeat(160), "\ufeff"]) {
      database.exec("DELETE FROM knowledge_import_origins");
      for (const source of sources) origin(database, "project-a", source, derivation);
      expect(knowledgeImportOriginViolation(database), JSON.stringify(derivation)).toBeNull();
      expect(() => validateDatabase(database, 64), JSON.stringify(derivation)).not.toThrow();
      const bytes = (value: string) => Buffer.from(value, "utf8").toString("hex").toUpperCase();
      expect(database.prepare("SELECT hex(source_id),hex(derivation_project_id) FROM knowledge_import_origins ORDER BY rowid").raw().all(), JSON.stringify(derivation))
        .toEqual(sources.map(source => [bytes(source), bytes(derivation)]));
    }
  });

  it("refuses an ID no release could have written, an old ID inside the current grammar and two old IDs of one project", () => {
    const bad: Array<[string, unknown]> = [["empty", ""], ["161 characters", `${"x".repeat(160)}/`], ["161 spaces", " ".repeat(161)],
      ["161 units in pairs", `${"\u{1f600}".repeat(80)}x`], ["a BLOB", Buffer.from("a b")]];
    for (const column of ["source", "derivation"] as const) {
      const check = (label: string, insert: (database: Database.Database) => void) => {
        const database = memory();
        project(database, "project-a");
        insert(database);
        expect(knowledgeImportOriginViolation(database), `${column}: ${label}`).toBe("knowledge import origin");
        // The refusal names the rule, never a stored value.
        expect(refusal(() => validateDatabase(database, 64)), `${column}: ${label}`).toBe("SQLite application invariant failed (knowledge import origin); startup stopped.");
      };
      for (const [label, value] of bad) check(label, database => { origin(database, "project-a", column === "source" ? value : "hub", column === "derivation" ? value : OLD); });
      for (const [label, hex] of [["an invalid byte", "61FF62"], ["a stored surrogate", "61EDA08062"], ["a cut character", "61C3"]]) {
        check(label, database => { database.exec(`INSERT INTO knowledge_import_origins VALUES('project-a',${column === "source" ? `CAST(X'${hex}' AS TEXT),'${OLD}'` : `'hub',CAST(X'${hex}' AS TEXT)`})`); });
      }
      if (column === "derivation") for (const id of ["project-a", "Valid.id_1:2", "x".repeat(160)]) check(`grammatical ${id.slice(0, 12)}`, database => { origin(database, "project-a", "hub", id); });
    }

    const database = memory();
    project(database, "project-a");
    project(database, "project-b");
    origin(database, "project-a", "one", `${OLD}\0a`);
    origin(database, "project-b", "one", `${OLD}\0b`);
    expect(knowledgeImportOriginViolation(database)).toBeNull();
    // The two differ only after the U+0000.
    origin(database, "project-a", "two", `${OLD}\0b`);
    expect(refusal(() => validateDatabase(database, 64))).toBe("SQLite application invariant failed (knowledge import origin derivation); startup stopped.");
  });

  it("is rewound by the synthetic fixture to the exact schema 63 and below, and not with an origin in it", () => {
    const database = memory(63);
    populate(database);
    const before = exact(database), structure = objects(database);
    initializeSchema(database, false, inspectSchema);
    rewindKnowledgeImportOrigins(database);
    rewindKnowledgeImportOrigins(database);
    expect(inspectSchema(database)).toEqual({ version: 63, fresh: false });
    expect([exact(database), objects(database)]).toEqual([before, structure]);
    // The rewinds of the steps below remove it first.
    const deeper = memory();
    rewindRemoteRegistrations(deeper);
    expect(inspectSchema(deeper)).toEqual({ version: 62, fresh: false });
    expect(tableSql(deeper)).toBeUndefined();

    const held = memory();
    project(held, "project-a");
    origin(held, "project-a", "hub", OLD);
    const kept = exact(held);
    expect(() => rewindRemoteRegistrations(held)).toThrow("cannot be rewound below step 64");
    expect(exact(held)).toEqual(kept);
  });
});

describe("schema step 64 on durable installations", () => {
  it("is created empty when the fence is established on a pre-fence database at the supported schema, and stays empty through the explicit upgrade", async () => {
    const path = join(temporary(), "state.sqlite3"), old = unmanagedFixtureDatabase(path);
    try {
      old.exec(readFileSync(new URL("./fixtures/schema-v42.sql", import.meta.url), "utf8"));
      project(old, "project-a");
    } finally { old.close(); }
    establishFixtureSecurity(path, SUPPORTED_SCHEMA_VERSION);
    const established = unmanagedFixtureDatabase(path, { readonly: true });
    try {
      expect(inspectSchema(established)).toEqual({ version: 64, fresh: false });
      expect(established.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending");
      expect(origins(established)).toEqual([]);
    } finally { established.close(); }
    expect(await upgradeFixture(path)).toMatch(/^[0-9a-f]{64}$/);
    const store = new SqliteStateStore(path);
    try {
      expect(store.schemaVersion()).toBe(64);
      expect(origins(ownedFixtureDatabase(store))).toEqual([]);
    } finally { store.close(); }
  }, 30_000);

  it("sends a released schema-49 installation to the explicit upgrade, which creates the table empty", async () => {
    const path = join(temporary(), "state.sqlite3");
    openStoreAt49(path).close();
    expect(() => new SqliteStateStore(path)).toThrow(expect.objectContaining({ code: "upgrade_required" }));
    expect(await upgradeFixture(path)).toMatch(/^[0-9a-f]{64}$/);
    const store = new SqliteStateStore(path);
    try {
      expect(store.schemaVersion()).toBe(64);
      expect(origins(ownedFixtureDatabase(store))).toEqual([]);
    } finally { store.close(); }
  }, 30_000);

  it("keeps origins through a reopen, a backup, a restore and its quarantine", async () => {
    const root = temporary(), path = join(root, "state.sqlite3"), backup = join(root, "backup"), target = join(root, "restored", "state.sqlite3");
    const first = new SqliteStateStore(path);
    try {
      first.saveKnowledgeProject({ id: "project-a", name: "P", status: "active", revision: 1, createdAt: AT, updatedAt: AT }, "fixture");
      const database = ownedFixtureDatabase(first);
      origin(database, "project-a", "hub", OLD);
      origin(database, "project-a", "hub\0b", OLD);
    } finally { first.close(); }
    const stored = [{ project_id: "project-a", source_id: "hub", derivation_project_id: OLD }, { project_id: "project-a", source_id: "hub\0b", derivation_project_id: OLD }];

    const store = new SqliteStateStore(path);
    try {
      expect(origins(ownedFixtureDatabase(store))).toEqual(stored);
      const manifest = await createControllerBackup(store, backup, { applicationVersion: "test", attachmentDirectory: join(root, "attachments") });
      expect(manifest.database.schemaVersion).toBe(64);
    } finally { store.close(); }

    restoreControllerBackup(backup, target);
    await resumeFixtureSecurity(target);
    const restored = new SqliteStateStore(target);
    try {
      expect(restored.schemaVersion()).toBe(64);
      expect(origins(ownedFixtureDatabase(restored))).toEqual(stored);
    } finally { restored.close(); }
  }, 30_000);
});
