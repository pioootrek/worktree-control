import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { OPERATOR_PROVENANCE_METHODS } from "@/shared/contracts/operator-provenance";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { validateDatabase } from "./database-validation";
import { initializeSchema } from "./migrations";
import {
  applyOperatorPrincipalMigration, OPERATOR_IMPORT_METHOD, OPERATOR_PRINCIPAL_INSERT, OPERATOR_PRINCIPAL_VERSION, OPERATOR_REBUILT_TABLES, OPERATOR_TABLE_DEFINITIONS,
  operatorPrincipalChecksum, operatorPrincipalMigration, rebuildOperatorTables,
} from "./operator-principal-migration";
import { inspectSchema } from "./schema-inspection";
import { rewindOperatorPrincipal } from "./fixtures/schema-rewind";

/**
 * Step 56 (D3-2b): the Hub import batches. The step rebuilds
 * `knowledge_import_batches` so that the reserved operator author records
 * `local_lock`, and only it; `local_socket` is no batch method. Every older
 * row (rowid, method and the `legacy_unknown` default included), the columns
 * in their order, the keys, the staging and source references and the index
 * stay as step 55 has them, from a genuine released file too. The reserved
 * row, its guards and the other two rebuilt tables are covered in
 * `operator-principal-migration.test.ts`.
 *
 * Pinned at step 56, as that file is: step 57 retires the owner principals
 * these fixtures use as historical batch authors.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const AT = "2026-12-01T00:00:00.000Z";
const COMMIT = "c".repeat(40);
const BATCHES = "knowledge_import_batches";
const RECOGNITION = /Unsupported or unrecognized database schema/;
const CHECK = /CHECK constraint failed/;
const DEFINITION = OPERATOR_TABLE_DEFINITIONS.knowledge_import_batches;
const PAIRING = "CHECK((authentication_method = 'local_lock') = (actor_principal_id = 'operator'))";
/** The batch columns of step 55, in their order: step 26 appended the method last. */
const COLUMNS = ["id", "plan_id", "plan_hash", "source_id", "source_repository", "source_commit", "target_project_id", "target_project_name", "expected_target_revision",
  "actor_principal_id", "status", "cursor", "total_items", "created_at", "updated_at", "published_at", "error", "authentication_method"];
/** Every method a batch could record before step 56. */
const OLDER_METHODS = ["owner_session", "agent_token", "worker_token", "installation_token", "none", "legacy_unknown"];

const track = (database: Database.Database) => { databases.push(database); return database; };
/** A database at `target` (default: step 56), with stand-ins for the fence's functions. */
const at = (target: number = OPERATOR_PRINCIPAL_VERSION) => {
  const database = track(unmanagedFixtureDatabase(":memory:"));
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
};
/** The genuine released schema file of `version`, unmigrated. */
const genuine = (version: 26 | 42) => {
  const database = track(unmanagedFixtureDatabase(":memory:"));
  database.exec(readFileSync(new URL(`./fixtures/schema-v${version}.sql`, import.meta.url), "utf8"));
  return database;
};
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const run = (database: Database.Database, sql: string, ...parameters: unknown[]) => refusal(() => database.prepare(sql).run(...parameters));
const schema = (database: Database.Database) => database.prepare("SELECT type,name,tbl_name AS tableName,sql FROM sqlite_master ORDER BY type,name").all();
const tableSql = (database: Database.Database, table: string) => database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").pluck().get(table) as string;
const definition = (database: Database.Database, table: string) => tableSql(database, table).slice(tableSql(database, table).indexOf("("));
const marker = (database: Database.Database, state: "pending" | "complete") => database.prepare("UPDATE upgrade_marker SET state=?,plan_hash=NULL WHERE singleton=1").run(state);
/** The rows of the batches and of the two tables that refer to them, with their rowids. */
const contents = (database: Database.Database) => Object.fromEntries([BATCHES, "knowledge_import_staging", "knowledge_import_sources"]
  .map(table => [table, database.prepare(`SELECT rowid AS position,* FROM ${table} ORDER BY rowid`).all()]));
/** The batch table's columns (order, types, defaults, keys), foreign keys, unique and explicit indexes, and the children's foreign keys. */
const structure = (database: Database.Database) => ({
  columns: database.prepare(`PRAGMA table_info(${BATCHES})`).all(),
  foreignKeys: database.prepare(`PRAGMA foreign_key_list(${BATCHES})`).all(),
  indexes: (database.prepare(`PRAGMA index_list(${BATCHES})`).all() as Array<{ name: string; unique: number; origin: string; partial: number }>)
    .map(({ name, unique, origin, partial }) => ({ name, unique, origin, partial, columns: database.prepare(`PRAGMA index_info("${name}")`).all() }))
    .sort((a, b) => a.name < b.name ? -1 : 1),
  stored: database.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name=? ORDER BY name").all(BATCHES),
  children: Object.fromEntries(["knowledge_import_staging", "knowledge_import_sources"].map(table => [table, database.prepare(`PRAGMA foreign_key_list(${table})`).all()])),
});
/** Rows the step must never create: a grant, role, binding or credential of the reserved author. */
const operatorAuthority = (database: Database.Database) => database.prepare(`SELECT
  (SELECT count(*) FROM knowledge_project_grants WHERE principal_id='operator') + (SELECT count(*) FROM knowledge_role_bindings WHERE principal_id='operator')
  + (SELECT count(*) FROM principal_credentials WHERE principal_id='operator')`).pluck().get();

/**
 * Batches of every older kind, written before step 56 as the importer leaves
 * them: published, staged with staging rows, failed, and a batch whose method
 * is the step-26 default; rowids out of order. Import sources refer to two
 * batches and one to none.
 */
function seedBatches(database: Database.Database): void {
  const columns = COLUMNS.join(",");
  database.exec(`INSERT INTO remote_principals(rowid,id,kind,status) VALUES(7,'owner-1','owner','active'),(3,'agent-1','agent','revoked');
    INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
    INSERT INTO ${BATCHES}(rowid,${columns}) VALUES
      (9,'batch-published','plan-1','hash-1','hub','origin','${COMMIT}','project-a','A',NULL,'installation','published',2,2,'${AT}','${AT}','${AT}',NULL,'installation_token'),
      (4,'batch-staged','plan-2','hash-2','hub','origin','${COMMIT}','project-b','B',3,'agent-1','staging',1,3,'${AT}','${AT}',NULL,NULL,'agent_token'),
      (21,'batch-failed','plan-3','hash-3','hub','origin','${COMMIT}','project-c','C',NULL,'owner-1','failed',0,1,'${AT}','${AT}',NULL,'refused','owner_session'),
      (2,'batch-none','plan-4','hash-4','hub','origin','${COMMIT}','project-d','D',NULL,'installation','staging',0,1,'${AT}','${AT}',NULL,NULL,'none');
    INSERT INTO ${BATCHES}(rowid,${COLUMNS.slice(0, -1).join(",")}) VALUES
      (13,'batch-legacy','plan-5','hash-5','hub','origin','${COMMIT}','project-a','A',1,'owner-1','published',1,1,'${AT}','${AT}','${AT}',NULL);
    INSERT INTO knowledge_import_staging(batch_id,ordinal,mapping_json) VALUES('batch-staged',0,'{"item":0}'),('batch-staged',1,'{"item":1}'),('batch-staged',2,'{"item":2}'),('batch-none',0,'{}');
    INSERT INTO knowledge_import_sources(id,project_id,batch_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,original_payload_json,created_at,target_revision) VALUES
      ('source-1','project-a','batch-published','hub','origin','${COMMIT}','docs/one.json','one','${"d".repeat(64)}',1,'task','task-1','{}','${AT}',1),
      ('source-2','project-a','batch-legacy','hub','origin','${COMMIT}','docs/two.json',NULL,'${"e".repeat(64)}',1,'task','task-2',NULL,'${AT}',NULL),
      ('source-3','project-a',NULL,'hub','origin','${COMMIT}','docs/three.json','three','${"f".repeat(64)}',1,NULL,NULL,NULL,'${AT}',NULL);`);
}
/** A batch written directly; `method` undefined leaves the column to its default. */
const insertBatch = (database: Database.Database, id: string, actor: string, method?: string) => method === undefined
  ? run(database, `INSERT INTO ${BATCHES}(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,status,total_items,created_at,updated_at)
      VALUES(?,?,?,'hub','origin',?,?,'T',?,'staging',1,?,?)`, id, `plan-${id}`, `hash-${id}`, COMMIT, `project-${id}`, actor, AT, AT)
  : run(database, `INSERT INTO ${BATCHES}(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,status,total_items,created_at,updated_at,authentication_method)
      VALUES(?,?,?,'hub','origin',?,?,'T',?,'staging',1,?,?,?)`, id, `plan-${id}`, `hash-${id}`, COMMIT, `project-${id}`, actor, AT, AT, method);
/** Rebuilds the step's tables with `definitions` in a schema transaction, foreign keys off (a tamper or the rewind's rebuild). */
const rebuild = (database: Database.Database, definitions: typeof OPERATOR_TABLE_DEFINITIONS, where?: Partial<Record<typeof OPERATOR_REBUILT_TABLES[number], string>>) => {
  database.pragma("foreign_keys=OFF");
  try { database.transaction(() => rebuildOperatorTables(database, definitions, where ? { where } : {})).immediate(); } finally { database.pragma("foreign_keys=ON"); }
};
const step55Definitions = () => {
  const step55 = at(55);
  return Object.fromEntries(OPERATOR_REBUILT_TABLES.map(table => [table, definition(step55, table)])) as typeof OPERATOR_TABLE_DEFINITIONS;
};

describe("schema step 56: the Hub import batches", () => {
  it("rebuilds the batches in the step's text, after the history and before the reserved row, so the provisional checksum covers it", () => {
    expect(OPERATOR_IMPORT_METHOD).toBe("local_lock");
    expect(OPERATOR_PROVENANCE_METHODS).toContain(OPERATOR_IMPORT_METHOD);
    expect(OPERATOR_REBUILT_TABLES.at(-1)).toBe(BATCHES);
    const { sql } = operatorPrincipalMigration;
    const create = `CREATE TABLE ${BATCHES}_s56 ${DEFINITION};`;
    expect(sql).toContain(`${create}
INSERT INTO ${BATCHES}_s56(rowid,${COLUMNS.join(",")}) SELECT rowid,${COLUMNS.join(",")} FROM ${BATCHES};
DROP TABLE ${BATCHES};
ALTER TABLE ${BATCHES}_s56 RENAME TO ${BATCHES};
${OPERATOR_PRINCIPAL_INSERT};`);
    expect(sql.indexOf("ALTER TABLE knowledge_history_s56 RENAME TO knowledge_history;")).toBeLessThan(sql.indexOf(create));
    expect(operatorPrincipalChecksum).toBe(createHash("sha256").update(`56\0reserved-operator-principal\0${sql}`).digest("hex"));
    // The method list keeps every older method, with the offline method before the historical default; local_socket is absent.
    expect(DEFINITION).toContain("authentication_method TEXT NOT NULL DEFAULT 'legacy_unknown' CHECK(authentication_method IN ('owner_session', 'agent_token', 'worker_token', 'installation_token', 'none', 'local_lock', 'legacy_unknown')),\n");
    expect(DEFINITION).toContain(`UNIQUE(source_id, source_commit, plan_hash, target_project_id),\n  ${PAIRING}\n)`);
    expect(DEFINITION).not.toContain("local_socket");
  });

  it("keeps step 55's columns in their order, types, defaults, keys, foreign keys, indexes and references, and writes the exact table", () => {
    const before = at(55), after = at();
    expect((after.prepare(`PRAGMA table_info(${BATCHES})`).all() as Array<{ name: string }>).map(column => column.name)).toEqual(COLUMNS);
    expect(structure(after)).toEqual(structure(before));
    expect(after.prepare(`SELECT dflt_value FROM pragma_table_info('${BATCHES}') WHERE name='authentication_method'`).pluck().get()).toBe("'legacy_unknown'");
    expect(tableSql(after, BATCHES).endsWith(DEFINITION)).toBe(true);
    // The referring tables keep their stored text.
    for (const table of ["knowledge_import_staging", "knowledge_import_sources"]) expect(tableSql(after, table), table).toBe(tableSql(before, table));
    expect(inspectSchema(after)).toEqual({ version: 56, fresh: false });
    expect(inspectSchema(before)).toEqual({ version: 55, fresh: false });
  });

  it.each([26, 42] as const)("migrates a genuine schema-%i file with published, staged, failed and legacy batches: every row, rowid, method and reference kept", version => {
    const database = genuine(version);
    seedBatches(database);
    expect(inspectSchema(database)).toEqual({ version, fresh: false });
    const before = contents(database), shape = structure(database);
    expect((before[BATCHES] as Array<{ id: string; authentication_method: string }>).map(row => [row.id, row.authentication_method])).toEqual([
      ["batch-none", "none"], ["batch-staged", "agent_token"], ["batch-published", "installation_token"], ["batch-legacy", "legacy_unknown"], ["batch-failed", "owner_session"]]);
    initializeSchema(database, false, current => { inspectSchema(current, 56); }, { target: 56 });
    expect(inspectSchema(database)).toEqual({ version: 56, fresh: false });
    expect(contents(database)).toEqual(before);
    expect(structure(database)).toEqual(shape);
    expect(structure(database)).toEqual(structure(at()));
    expect(tableSql(database, BATCHES)).toBe(tableSql(at(), BATCHES));
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // The ordinary migration writes no reserved row and no authority for it; the upgrade stays pending.
    expect(database.prepare("SELECT count(*) FROM remote_principals WHERE id='operator'").pluck().get()).toBe(0);
    expect(operatorAuthority(database)).toBe(0);
    expect(database.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending");
    expect(() => validateDatabase(database, 56)).not.toThrow();
    // The references still hold: a staged batch's rows go with it, a batch named by a source stays.
    database.pragma("foreign_keys=ON");
    expect(run(database, `DELETE FROM ${BATCHES} WHERE id='batch-published'`)).toMatch(/FOREIGN KEY constraint failed/);
    expect(run(database, "INSERT INTO knowledge_import_staging(batch_id,ordinal,mapping_json) VALUES('batch-missing',0,'{}')")).toMatch(/FOREIGN KEY constraint failed/);
    expect(run(database, `DELETE FROM ${BATCHES} WHERE id='batch-staged'`)).toBe("accepted");
    expect(database.prepare("SELECT batch_id,ordinal FROM knowledge_import_staging ORDER BY rowid").all()).toEqual([{ batch_id: "batch-none", ordinal: 0 }]);
  });

  it("round-trips through the synthetic rewind with every batch kept, and is applied once", () => {
    const database = at(55);
    seedBatches(database);
    marker(database, "pending");
    const before = contents(database);
    initializeSchema(database, false, current => { inspectSchema(current, 56); }, { target: 56 });
    rewindOperatorPrincipal(database);
    expect(inspectSchema(database, 55)).toEqual({ version: 55, fresh: false });
    expect(definition(database, BATCHES)).toBe(definition(at(55), BATCHES));
    expect(contents(database)).toEqual(before);
    initializeSchema(database, false, current => { inspectSchema(current, 56); }, { target: 56 });
    expect(contents(database)).toEqual(before);
    expect(tableSql(database, BATCHES)).toBe(tableSql(at(), BATCHES));
    // Once recorded, a direct application changes nothing.
    const recorded = schema(database);
    database.pragma("foreign_keys=OFF");
    try { database.transaction(() => applyOperatorPrincipalMigration(database, false)).immediate(); } finally { database.pragma("foreign_keys=ON"); }
    expect(schema(database)).toEqual(recorded);
    expect(contents(database)).toEqual(before);
  });

  it("pairs local_lock with the reserved author on a batch, refuses local_socket, and keeps every older method for every other author", () => {
    const database = at();
    database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active')");
    expect(insertBatch(database, "by-operator", "operator", OPERATOR_IMPORT_METHOD)).toBe("accepted");
    for (const method of ["local_socket", ...OLDER_METHODS, "provider_session"]) expect(insertBatch(database, `operator-${method}`, "operator", method), method).toMatch(CHECK);
    // The default is legacy_unknown, which the reserved author never records.
    expect(insertBatch(database, "operator-default", "operator")).toMatch(CHECK);
    for (const [actor, method] of [["installation", "local_lock"], ["agent-1", "local_lock"], ["installation", "local_socket"], ["agent-1", "local_socket"], ["agent-1", "provider_session"]]) {
      expect(insertBatch(database, `${actor}-${method}`, actor, method), `${actor} ${method}`).toMatch(CHECK);
    }
    for (const method of OLDER_METHODS) expect(insertBatch(database, `agent-${method}`, "agent-1", method), method).toBe("accepted");
    expect(insertBatch(database, "installation-default", "installation")).toBe("accepted");
    expect(database.prepare(`SELECT authentication_method FROM ${BATCHES} WHERE id='installation-default'`).pluck().get()).toBe("legacy_unknown");
    // Updates are held to the same pairing; the reserved author's batch still moves through its lifecycle.
    for (const sql of [`UPDATE ${BATCHES} SET authentication_method='legacy_unknown' WHERE id='by-operator'`, `UPDATE ${BATCHES} SET actor_principal_id='installation' WHERE id='by-operator'`,
      `UPDATE ${BATCHES} SET authentication_method='local_lock' WHERE id='installation-default'`, `UPDATE ${BATCHES} SET actor_principal_id='operator' WHERE id='agent-none'`]) {
      expect(run(database, sql), sql).toMatch(CHECK);
    }
    database.pragma("foreign_keys=ON");
    expect(run(database, "INSERT INTO knowledge_import_staging(batch_id,ordinal,mapping_json) VALUES('by-operator',0,'{}')")).toBe("accepted");
    expect(run(database, `UPDATE ${BATCHES} SET status='published',cursor=1,published_at=?,updated_at=? WHERE id='by-operator'`, AT, AT)).toBe("accepted");
    expect(insertBatch(database, "by-nobody", "missing", "none")).toMatch(/FOREIGN KEY constraint failed/);
    expect(database.prepare(`SELECT actor_principal_id,authentication_method,status FROM ${BATCHES} WHERE id='by-operator'`).get())
      .toEqual({ actor_principal_id: "operator", authentication_method: "local_lock", status: "published" });
    // A batch is attribution: the reserved author holds no grant, role or credential for it.
    expect(operatorAuthority(database)).toBe(0);
    expect(() => validateDatabase(database, 56)).not.toThrow();
  });

  it("refuses a malformed batch pairing at 56, and the step's batch constraints below it, by recognition", () => {
    const variants: Record<string, string> = {
      "admits local_socket": DEFINITION.replace("'none', 'local_lock'", "'none', 'local_socket', 'local_lock'")
        .replace("(authentication_method = 'local_lock')", "(authentication_method IN ('local_socket', 'local_lock'))"),
      "one-sided pairing": DEFINITION.replace(PAIRING, "CHECK(authentication_method <> 'local_lock' OR actor_principal_id = 'operator')"),
      "no pairing": DEFINITION.replace(`,\n  ${PAIRING}`, ""),
      "step 55's table": step55Definitions().knowledge_import_batches,
    };
    for (const [name, variant] of Object.entries(variants)) {
      expect(variant, name).not.toBe(DEFINITION);
      const database = at();
      rebuild(database, { ...OPERATOR_TABLE_DEFINITIONS, knowledge_import_batches: variant });
      expect(refusal(() => inspectSchema(database)), name).toMatch(/shape of knowledge_import_batches/);
    }
    // The step's own text, rebuilt in place, is recognised: the controls above fail on the batch text alone.
    const control = at();
    rebuild(control, OPERATOR_TABLE_DEFINITIONS);
    expect(inspectSchema(control)).toEqual({ version: 56, fresh: false });
    // Below 56 the offline method and the pairing are the step's: a step-55 database carrying either is not one.
    const step55 = step55Definitions();
    const early: Record<string, string> = {
      "offline method": step55.knowledge_import_batches.replace("'none', 'legacy_unknown'", "'none', 'local_lock', 'legacy_unknown'"),
      "step 56's table": DEFINITION,
    };
    for (const [name, variant] of Object.entries(early)) {
      expect(variant, name).not.toBe(step55.knowledge_import_batches);
      const database = at(55);
      rebuild(database, { ...step55, knowledge_import_batches: variant });
      expect(refusal(() => inspectSchema(database)), name).toMatch(/knowledge_import_batches constraint precedes migration 56/);
      expect(refusal(() => inspectSchema(database, 55)), name).toMatch(RECOGNITION);
    }
    const unchanged = at(55);
    rebuild(unchanged, step55);
    expect(inspectSchema(unchanged)).toEqual({ version: 55, fresh: false });
  });

  it("rolls the whole step back when a later check fails, or when the batches hold an unexpected column", () => {
    const database = at(55);
    seedBatches(database);
    marker(database, "pending");
    const before = { schema: schema(database), contents: contents(database) };
    expect(refusal(() => initializeSchema(database, false, () => { throw new Error("after the rebuild"); }, { target: 56 }))).toBe("after the rebuild");
    expect(inspectSchema(database)).toEqual({ version: 55, fresh: false });
    expect({ schema: schema(database), contents: contents(database) }).toEqual(before);
    // An extra column is refused before the batches are rebuilt; the two tables rebuilt before them return too.
    database.exec(`ALTER TABLE ${BATCHES} ADD COLUMN extra TEXT`);
    const extended = { schema: schema(database), contents: contents(database) };
    database.pragma("foreign_keys=OFF");
    try {
      expect(refusal(() => database.transaction(() => applyOperatorPrincipalMigration(database, false)).immediate())).toBe(`Unexpected ${BATCHES} columns; refusing to rebuild it.`);
    } finally { database.pragma("foreign_keys=ON"); }
    expect({ schema: schema(database), contents: contents(database) }).toEqual(extended);
    expect(database.prepare("SELECT 1 FROM schema_migrations WHERE version=56").get()).toBeUndefined();
  });

  it("refuses to rewind a fixture whose batches the reserved author wrote", () => {
    const database = at();
    expect(insertBatch(database, "by-operator", "operator", OPERATOR_IMPORT_METHOD)).toBe("accepted");
    const before = schema(database);
    expect(() => rewindOperatorPrincipal(database)).toThrow("A fixture with operator import batches cannot be rewound below step 56.");
    expect(schema(database)).toEqual(before);
    expect(inspectSchema(database)).toEqual({ version: 56, fresh: false });
  });
});
