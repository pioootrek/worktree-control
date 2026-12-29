// test-tier: heavy (durable SQLite migrations)
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { validateDatabase } from "./database-validation";
import { exact } from "./fixtures/exact-rows";
import { legacyRemote } from "./fixtures/legacy-remote";
import { resumeFixtureSecurity, upgradeFixture } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { rewindRemoteRegistrations } from "./fixtures/schema-rewind";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { OPERATOR_AUTHORITY_COLUMNS, OPERATOR_GUARD_MESSAGES, OPERATOR_SUBMITTER_GUARDS } from "./operator-principal-migration";
import {
  applyRemoteRegistrationMigration, REMOTE_COLUMNS_BEFORE, REMOTE_HISTORY_INDEXES, REMOTE_REBUILT_TABLES, REMOTE_REGISTRATION_SECURITY_TABLES, REMOTE_REGISTRATION_VERSION,
  REMOTE_TABLE_DEFINITIONS, remoteRegistrationChecksum, remoteRegistrationFenceTriggers, remoteRegistrationMigration,
} from "./remote-registration-migration";
import { inspectSchema } from "./schema-inspection";
import { SECURITY_COVERAGE, schemaTriggersAt } from "./security-coverage";
import { quarantineAuthority } from "./security-maintenance";
import { SqliteStateStore } from "./sqlite-state-store";
import { structuralSteps } from "./upgrade-plan";
import { addRegistration } from "../../../../tests/support/stored-state";

/**
 * Step 63 (D3-12): remote requests under the project's own ID and registered
 * workers. What the step keeps of a populated schema-62 database and of the
 * released fixtures, what it refuses, its constraints and guards, recognition,
 * the quarantine, and the explicit upgrade of an installation with old remote
 * work. The store's reads and writes are tested in remote-verification-queries.test.ts.
 */
const roots: string[] = [], databases: Database.Database[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
const RECOGNITION = /Unsupported or unrecognized database schema/;
const AT = "2026-12-20T10:00:00.000Z", LATER = "2026-12-21T10:00:00.000Z";
const RECEIPT = "00000000-0000-4000-8000-000000000000";
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "remote-registration-")); roots.push(root); return root; };
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const run = (database: Database.Database, sql: string, ...values: unknown[]) => refusal(() => database.prepare(sql).run(...values));

/** A database at step 63, or at an earlier target; later steps have their own tests. */
function memory(target = 63): Database.Database {
  const database = unmanagedFixtureDatabase(":memory:");
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
}
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as Array<{ name: string; sql: string }>).map(row => [row.name, row.sql]));
const expectedTriggers = (version: number) => new Map(schemaTriggersAt(version).map(({ name, sql }) => [name, sql]));
const indexes = (database: Database.Database, tables: readonly string[] = REMOTE_REBUILT_TABLES) => database.prepare(`SELECT name,tbl_name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL
  AND tbl_name IN (${tables.map(() => "?").join(",")}) ORDER BY name`).all(...tables);
/** The rebuilt tables and the one that only gets an index. */
const INDEXED_TABLES = [...REMOTE_REBUILT_TABLES, "remote_project_identities"];
const definition = (database: Database.Database, table: string) => {
  const sql = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").pluck().get(table) as string;
  return sql.slice(sql.indexOf("("));
};
const objects = (database: Database.Database) => database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all();

/**
 * Remote work of an old release: two workers (one revoked), an identity the
 * upgrade mapped to a project and one it did not, their grants, a request and
 * an attempt in every phase, a report, a cancellation and a worker's receipt.
 * The rowids have gaps, so a copy that renumbered them would show.
 */
function populate(database: Database.Database): void {
  const remote = legacyRemote(database);
  database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active'),('agent-2','agent','active'),('wp-a','worker','active'),('wp-b','worker','revoked');
    INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}'),('project-b','B','active',1,'${AT}','${AT}');
    INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
      VALUES('reg-a','App','/synthetic/app',4100,'node','node','[]','/',45000,'${AT}','${AT}');`);
  remote.identity("remote-mapped", "Mapped");
  remote.identity("remote-unmapped", "Unmapped");
  database.exec(`UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1;
    UPDATE remote_project_identities SET parent_project_id='project-a',mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id='remote-mapped'`);
  remote.worker("worker-b", "wp-b", "B", "revoked");
  remote.worker("worker-a", "wp-a", "A");
  database.exec(`UPDATE remote_workers SET rowid=41,last_contact_at='${AT}' WHERE id='worker-a'`);
  remote.principalGrant("agent-1", "remote-mapped", ["submit", "read"]);
  remote.workerGrant("worker-a", "remote-mapped", "reg-a", ["node:test"], AT);
  for (const phase of ["pending", "assigned", "completed", "cancelled"]) {
    remote.request({ id: `r-${phase}`, identity: phase === "pending" ? "remote-unmapped" : "remote-mapped", workerId: "worker-a", requestedBy: phase === "completed" ? "agent-2" : "agent-1", at: AT, phase });
  }
  database.exec("UPDATE remote_verification_requests SET rowid=77 WHERE id='r-assigned'");
  for (const [index, phase] of ["assigned", "preparing", "running", "succeeded", "failed", "cancel_requested", "cancelled", "uncertain"].entries()) {
    remote.request({ id: `r-attempt-${phase}`, identity: "remote-mapped", workerId: "worker-a", requestedBy: "agent-1", at: AT, phase: "assigned" });
    remote.attempt({ id: `a-${phase}`, requestId: `r-attempt-${phase}`, workerId: "worker-a", phase, at: AT, version: index + 1 });
  }
  database.exec(`UPDATE remote_verification_attempts SET rowid=900,local_run_id='run',executed_commit_sha='${"d".repeat(40)}',failure_kind='execution',error_code='tests_failed' WHERE id='a-failed';
    INSERT INTO remote_verification_cancellations VALUES('r-attempt-cancel_requested','${AT}');
    INSERT INTO remote_verification_reports VALUES('a-running',1,'{"sequence":1}');
    INSERT INTO remote_worker_receipts VALUES('a-running','{"assignment":{}}');`);
}
/** The rows as step 63 stores them: every old value under its rowid, the identity of a request in its own column. */
function expectedRows(before: ReturnType<typeof exact>): ReturnType<typeof exact> {
  const rows = structuredClone(before);
  for (const row of Object.values(rows.remote_workers)) Object.assign(row, { account_id: "null", generation: "integer:0", registered_at: "null", registered_by: "null" });
  for (const row of Object.values(rows.remote_verification_requests)) Object.assign(row, { identity_project_id: row.project_id, project_id: "null" });
  for (const row of Object.values(rows.remote_verification_attempts)) row.worker_generation = "null";
  return { ...rows, remote_worker_projects: {} };
}
const withoutSteps = (rows: ReturnType<typeof exact>) => Object.fromEntries(Object.entries(rows).filter(([table]) => table !== "schema_migrations"));

describe("schema step 63: worker registrations and requests for projects", () => {
  it("is an explicit target below the supported 64, with its name, checksum, structural step and fence coverage", () => {
    expect([REMOTE_REGISTRATION_VERSION, SUPPORTED_SCHEMA_VERSION]).toEqual([63, 64]);
    expect(remoteRegistrationMigration.name).toBe("remote-worker-registrations");
    expect(remoteRegistrationChecksum).toBe(createHash("sha256").update(`63\0remote-worker-registrations\0${remoteRegistrationMigration.sql}`).digest("hex"));
    expect(structuralSteps(62, 63)).toEqual([{ version: 63, name: "remote-worker-registrations", checksum: remoteRegistrationChecksum }]);
    expect(SECURITY_COVERAGE.at(-1)).toEqual({ version: 63, tables: REMOTE_REGISTRATION_SECURITY_TABLES, triggers: remoteRegistrationFenceTriggers });
    for (const table of REMOTE_REBUILT_TABLES) expect(remoteRegistrationMigration.sql).toContain(REMOTE_TABLE_DEFINITIONS[table]);
  });

  it("creates the structure on a fresh database, recognised at 63 and refused at ceiling 62", () => {
    const database = memory();
    expect(inspectSchema(database)).toEqual({ version: 63, fresh: false });
    expect(() => inspectSchema(database, 62)).toThrow(RECOGNITION);
    for (const table of REMOTE_REBUILT_TABLES) expect(definition(database, table), table).toBe(REMOTE_TABLE_DEFINITIONS[table]);
    expect(triggers(database)).toEqual(expectedTriggers(63));
    for (const guard of OPERATOR_SUBMITTER_GUARDS) { expect(expectedTriggers(62).has(guard)).toBe(true); expect(expectedTriggers(63).has(guard)).toBe(false); }
    expect(() => validateDatabase(database, 63)).not.toThrow();
  });

  it("keeps every row, rowid, index, trigger and reference of a populated schema-62 database, and does nothing when run again", () => {
    const database = memory(62);
    populate(database);
    expect(() => validateDatabase(database, 62)).not.toThrow();
    const before = exact(database), indexesBefore = indexes(database, INDEXED_TABLES), triggersBefore = triggers(database);
    const others = () => database.prepare(`SELECT type,name,tbl_name,sql FROM sqlite_master WHERE type='table' AND name NOT IN ('remote_worker_projects',${REMOTE_REBUILT_TABLES.map(table => `'${table}'`).join(",")}) ORDER BY name`).all();
    const othersBefore = others();

    initializeSchema(database, false, inspectSchema, { target: 63 });

    const after = exact(database);
    expect(withoutSteps(after)).toEqual(withoutSteps(expectedRows(before)));
    // The gaps in the rowids are where they were.
    expect(Object.keys(after.remote_workers)).toEqual(Object.keys(before.remote_workers));
    expect(Object.keys(after.remote_workers)).toContain("41");
    expect(Object.keys(after.remote_verification_requests)).toContain("77");
    expect(Object.keys(after.remote_verification_attempts)).toContain("900");
    const isNew = ({ name }: { name: string }) => Object.hasOwn(REMOTE_HISTORY_INDEXES, name), indexesAfter = indexes(database, INDEXED_TABLES) as Array<{ name: string; sql: string }>;
    expect(indexesAfter.filter(index => !isNew(index))).toEqual(indexesBefore);
    expect(indexesBefore.length).toBeGreaterThan(0);
    expect(Object.fromEntries(indexesAfter.filter(isNew).map(({ name, sql }) => [name, sql])))
      .toEqual(Object.fromEntries(Object.entries(REMOTE_HISTORY_INDEXES).map(([name, columns]) => [name, `CREATE INDEX ${name} ON ${columns}`])));
    expect(others()).toEqual(othersBefore);
    expect(triggers(database)).toEqual(expectedTriggers(63));
    for (const [name, sql] of triggersBefore) if (!OPERATOR_SUBMITTER_GUARDS.includes(name)) expect(triggers(database).get(name), name).toBe(sql);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(database.prepare("SELECT \"from\",\"table\" FROM pragma_foreign_key_list('remote_verification_requests') ORDER BY \"from\"").all()).toEqual([
      { from: "identity_project_id", table: "remote_project_identities" }, { from: "project_id", table: "knowledge_projects" },
      { from: "requested_by", table: "remote_principals" }, { from: "worker_id", table: "remote_workers" }]);
    expect(() => validateDatabase(database, 63)).not.toThrow();

    const once = exact(database), structure = objects(database);
    initializeSchema(database, false, inspectSchema, { target: 63 });
    expect([exact(database), objects(database)]).toEqual([once, structure]);
  });

  it("leaves everything as it was when it is interrupted, and runs only in the ordered schema transaction", () => {
    const database = memory(62);
    populate(database);
    const before = exact(database), structure = objects(database);
    expect(() => initializeSchema(database, false, () => { throw new Error("interrupted 63"); }, { target: 63 })).toThrow("interrupted 63");
    expect([exact(database), objects(database)]).toEqual([before, structure]);
    const ordered = "Migration 63 requires the ordered schema transaction with FK enforcement disabled.";
    database.pragma("foreign_keys=OFF");
    expect(refusal(() => applyRemoteRegistrationMigration(database))).toBe(ordered);
    database.pragma("foreign_keys=ON");
    expect(refusal(() => database.transaction(() => applyRemoteRegistrationMigration(database)).immediate())).toBe(ordered);
    expect([exact(database), objects(database)]).toEqual([before, structure]);
  });

  it.each(REMOTE_REBUILT_TABLES)("refuses to rebuild %s with a column it does not know, and changes nothing", table => {
    const database = memory(62);
    populate(database);
    database.exec(`ALTER TABLE ${table} ADD COLUMN note TEXT`);
    const before = exact(database), structure = objects(database);
    database.pragma("foreign_keys=OFF");
    expect(refusal(() => database.transaction(() => applyRemoteRegistrationMigration(database)).immediate())).toBe(`Unexpected ${table} columns; refusing to rebuild it.`);
    expect([exact(database), objects(database)]).toEqual([before, structure]);
    // Recognition refuses the same database before any step runs.
    expect(() => inspectSchema(database)).toThrow(RECOGNITION);
  });

  it.each([24, 26, 37, 38, 39, 40, 41, 42])("brings the released schema-%i fixture to 63 with its rows and references", version => {
    const database = unmanagedFixtureDatabase(":memory:");
    databases.push(database);
    database.exec(readFileSync(new URL(`./fixtures/schema-v${version}.sql`, import.meta.url), "utf8"));
    database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('agent-old','agent','active'),('wp-old','worker','active');
      INSERT INTO remote_project_identities(id,name,source_remote,status) VALUES('remote-old','Old','origin','active');
      INSERT INTO remote_workers(id,principal_id,name,status) VALUES('worker-old','wp-old','Old','active');
      INSERT INTO remote_verification_requests(rowid,id,project_id,worker_id,requested_by,commit_sha,preset_id,idempotency_key,phase,created_at,updated_at)
        VALUES(5,'request-old','remote-old','worker-old','agent-old','${"a".repeat(40)}','node:test','key-old','assigned','${AT}','${AT}');
      INSERT INTO remote_verification_attempts(rowid,id,request_id,worker_id,sequence,phase,version,accepted_at,last_reported_at) VALUES(9,'attempt-old','request-old','worker-old',1,'running',3,'${AT}','${AT}');`);
    initializeSchema(database, false, inspectSchema, { target: 63 });
    expect(inspectSchema(database)).toEqual({ version: 63, fresh: false });
    expect(database.prepare("SELECT rowid,id,project_id,identity_project_id,requested_by,idempotency_key,phase FROM remote_verification_requests").all())
      .toEqual([{ rowid: 5, id: "request-old", project_id: null, identity_project_id: "remote-old", requested_by: "agent-old", idempotency_key: "key-old", phase: "assigned" }]);
    expect(database.prepare("SELECT rowid,id,phase,version,worker_generation FROM remote_verification_attempts").all()).toEqual([{ rowid: 9, id: "attempt-old", phase: "running", version: 3, worker_generation: null }]);
    expect(database.prepare("SELECT id,principal_id,status,generation,registered_at FROM remote_workers").all()).toEqual([{ id: "worker-old", principal_id: "wp-old", status: "active", generation: 0, registered_at: null }]);
    for (const table of REMOTE_REBUILT_TABLES) expect(definition(database, table), table).toBe(REMOTE_TABLE_DEFINITIONS[table]);
    expect(indexes(database, INDEXED_TABLES)).toEqual(indexes(memory(), INDEXED_TABLES));
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(triggers(database)).toEqual(expectedTriggers(63));
  });

  it("stores only a registration or a worker of an old release, and a request with exactly one project", () => {
    const database = memory();
    populateAt63(database);
    const worker = (values: string) => run(database, `INSERT INTO remote_workers(id,name,status,principal_id,account_id,generation,registered_at,registered_by) VALUES('w','W','active',${values})`);
    const CHECK = /CHECK constraint failed/;
    for (const [label, values] of [
      ["generation 0 with a registration time", `'wp-free',NULL,0,'${AT}',NULL`], ["generation 0 with an author", "'wp-free',NULL,0,NULL,'agent-1'"],
      ["generation 0 without a principal", "NULL,NULL,0,NULL,NULL"], ["generation 0 with an account", "'wp-free','agent-1',0,NULL,NULL"],
      ["a registration without a time", "NULL,'agent-1',1,NULL,'installation'"], ["a registration without an author", `NULL,'agent-1',1,'${AT}',NULL`],
      ["a registration with an old principal", `'wp-free','agent-1',1,'${AT}','installation'`], ["the local operator as executor", `NULL,'operator',1,'${AT}','installation'`],
      ["the installation as an account", `NULL,'installation',1,'${AT}','installation'`], ["a negative generation", `NULL,NULL,-1,'${AT}','installation'`],
      ["a fractional generation", `NULL,NULL,1.5,'${AT}','installation'`],
    ] as const) expect(worker(values), label).toMatch(CHECK);
    expect(worker(`NULL,NULL,1,'${AT}','operator'`)).toBe("accepted");
    const request = (project: string, identity: string, id: string) => run(database, `INSERT INTO remote_verification_requests(id,project_id,identity_project_id,worker_id,requested_by,commit_sha,preset_id,phase,created_at,updated_at)
      VALUES('${id}',${project},${identity},'w','agent-1','${"a".repeat(40)}','node:test','pending','${AT}','${AT}')`);
    expect(request("NULL", "NULL", "neither")).toMatch(CHECK);
    expect(request("'project-a'", "'remote-a'", "both")).toMatch(CHECK);
    expect(request("'remote-a'", "NULL", "an identity as the project")).toMatch(/FOREIGN KEY/);
    expect(request("'project-a'", "NULL", "one")).toBe("accepted");
    expect(request("'project-a'", "NULL", "two")).toBe("accepted");
    const project = (presets: string) => run(database, `INSERT INTO remote_worker_projects VALUES('w','project-a',${presets})`);
    for (const presets of ["'{}'", "'not json'", "7", "NULL"]) expect(project(presets), presets).toMatch(/constraint failed/);
    expect(project("'[\"node:test\"]'")).toBe("accepted");
    expect(run(database, `INSERT INTO remote_verification_attempts(id,request_id,worker_id,sequence,phase,version,accepted_at,last_reported_at,worker_generation) VALUES('a','one','w',1,'assigned',1,'${AT}','${AT}',0)`)).toMatch(CHECK);
  });

  it("lets the local operator submit and keeps every other guard of the reserved author", () => {
    const database = memory();
    populateAt63(database);
    database.exec(`INSERT INTO remote_workers(id,name,status,generation,registered_at,registered_by) VALUES('w','W','active',1,'${AT}','operator');
      INSERT INTO remote_verification_requests(id,project_id,worker_id,requested_by,commit_sha,preset_id,phase,created_at,updated_at)
        VALUES('by-operator','project-a','w','operator','${"a".repeat(40)}','node:test','pending','${AT}','${AT}');`);
    expect(() => validateDatabase(database, 63)).not.toThrow();
    database.pragma("foreign_keys=OFF");
    // The retired claim tables refuse every insert, before the guard gets a say.
    const retired = ["reservations", "human_runtime_leases"];
    for (const [table, columns] of OPERATOR_AUTHORITY_COLUMNS) {
      if (table === "remote_verification_requests") continue;
      if (retired.includes(table)) { expect(triggers(database).has(`reserved_operator_${table}_insert`), table).toBe(true); continue; }
      for (const column of columns) expect(run(database, `INSERT INTO ${table}(${column}) VALUES('operator')`), `${table}.${column}`).toBe(OPERATOR_GUARD_MESSAGES.authority);
    }
  });

  it("fences every write to a worker's projects", () => {
    const database = memory();
    populateAt63(database);
    database.exec(`INSERT INTO remote_workers(id,name,status,generation,registered_at,registered_by) VALUES('w','W','active',1,'${AT}','installation')`);
    const epoch = () => database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
    for (const sql of ["INSERT INTO remote_worker_projects VALUES('w','project-a','[\"node:test\"]')", "UPDATE remote_worker_projects SET preset_ids_json='[]'", "DELETE FROM remote_worker_projects"]) {
      const before = epoch();
      database.exec(sql);
      expect(epoch(), sql).not.toBe(before);
    }
  });

  it.each([
    ["a wrong name", "UPDATE schema_migrations SET name='other' WHERE version=63"],
    ["a wrong checksum", "UPDATE schema_migrations SET checksum='wrong' WHERE version=63"],
    ["no record of the step", "DELETE FROM schema_migrations WHERE version=63"],
    ["a missing fence trigger", "DROP TRIGGER security_remote_worker_projects_insert"],
    ["a missing trigger of a rebuilt table", "DROP TRIGGER security_remote_workers_update"],
    ["no index by project", "DROP INDEX remote_worker_projects_project"],
    ["an added column in a rebuilt table", "ALTER TABLE remote_workers ADD COLUMN note TEXT"],
    ["an added column in the new table", "ALTER TABLE remote_worker_projects ADD COLUMN note TEXT"],
    ["a retired guard that is back", "CREATE TRIGGER reserved_operator_remote_verification_requests_insert BEFORE INSERT ON remote_verification_requests BEGIN SELECT 1; END"],
  ])("refuses a schema-63 database with %s", (_label, sql) => {
    const database = memory();
    database.exec(sql);
    expect(() => inspectSchema(database)).toThrow(RECOGNITION);
  });

  it.each(Object.entries(REMOTE_HISTORY_INDEXES))("requires the exact index %s from 63 on, and refuses it before", (name, columns) => {
    const database = memory(), refused = `(remote history index ${name})`;
    const exactIndex = `CREATE INDEX ${name} ON ${columns}`, table = columns.slice(0, columns.indexOf("("));
    database.exec(`DROP INDEX ${name}`);
    expect(refusal(() => inspectSchema(database)), "missing").toContain(refused);
    for (const wrong of [`CREATE INDEX ${name} ON ${table}(id)`, exactIndex.replace("CREATE INDEX", "CREATE UNIQUE INDEX"),
      `${exactIndex} WHERE id <> ''`]) {
      database.exec(wrong);
      expect(refusal(() => inspectSchema(database)), wrong).toContain(refused);
      database.exec(`DROP INDEX ${name}`);
    }
    database.exec(exactIndex);
    expect(inspectSchema(database)).toEqual({ version: 63, fresh: false });

    const older = memory(62);
    expect(inspectSchema(older)).toEqual({ version: 62, fresh: false });
    older.exec(`CREATE INDEX ${name} ON ${table}(id)`);
    expect(refusal(() => inspectSchema(older)), "before its step").toContain(refused);
  });

  it("adds five indexes for the request list, and none on the attempts", () => {
    expect(Object.keys(REMOTE_HISTORY_INDEXES)).toHaveLength(5);
    expect(indexes(memory(), ["remote_verification_attempts"])).toEqual(indexes(memory(62), ["remote_verification_attempts"]));
  });

  it("is rewound by the synthetic fixture to the exact schema 62, and not with a registration in it", () => {
    const database = memory(62), reference = memory(62);
    populate(database);
    const before = exact(database);
    initializeSchema(database, false, inspectSchema, { target: 63 });
    rewindRemoteRegistrations(database);
    rewindRemoteRegistrations(database);
    expect(inspectSchema(database)).toEqual({ version: 62, fresh: false });
    expect(exact(database)).toEqual(before);
    expect(triggers(database)).toEqual(triggers(reference));
    expect(indexes(database, INDEXED_TABLES)).toEqual(indexes(reference, INDEXED_TABLES));
    for (const table of REMOTE_REBUILT_TABLES) {
      expect(definition(database, table), table).toBe(definition(reference, table));
      expect(database.prepare(`SELECT name FROM pragma_table_info('${table}')`).pluck().all().sort()).toEqual([...REMOTE_COLUMNS_BEFORE[table]].sort());
    }
    const registered = memory();
    registered.exec(`INSERT INTO remote_workers(id,name,status,generation,registered_at,registered_by) VALUES('w','W','active',1,'${AT}','installation')`);
    expect(() => rewindRemoteRegistrations(registered)).toThrow("cannot be rewound below step 63");
  });
});

/** What rows of this release refer to. */
function populateAt63(database: Database.Database): void {
  database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active'),('wp-free','worker','active');
    INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
    INSERT INTO remote_project_identities(id,name,source_remote,status) VALUES('remote-a','A','origin','active');`);
}

describe("schema step 63 in the quarantine of auth fence resume", () => {
  const quarantine = (database: Database.Database, target = 63, acts?: () => void) =>
    initializeSchema(database, false, current => { inspectSchema(current, target); }, { target, acts: current => { quarantineAuthority(current, RECEIPT, "token", target); acts?.(); } });
  const registered = () => {
    const database = memory();
    populateAt63(database);
    database.exec(`INSERT INTO remote_workers(id,name,status,account_id,generation,registered_at,registered_by) VALUES('active','A','active','agent-1',3,'${AT}','installation'),('revoked','R','revoked',NULL,1,'${AT}','operator');
      INSERT INTO remote_workers(id,name,status,principal_id) VALUES('old','O','active','wp-free');
      INSERT INTO remote_worker_projects VALUES('active','project-a','["node:test"]');
      INSERT INTO remote_verification_requests(id,project_id,worker_id,requested_by,commit_sha,preset_id,phase,created_at,updated_at)
        VALUES('pending','project-a','active','agent-1','${"a".repeat(40)}','node:test','pending','${AT}','${AT}'),('assigned','project-a','active','operator','${"a".repeat(40)}','node:test','assigned','${AT}','${AT}');
      INSERT INTO remote_verification_attempts(id,request_id,worker_id,sequence,phase,version,accepted_at,last_reported_at,worker_generation) VALUES('attempt','assigned','active',1,'running',2,'${AT}','${AT}',3);`);
    return database;
  };
  const workers = (database: Database.Database) => database.prepare("SELECT id,status,generation,account_id FROM remote_workers ORDER BY id").all();

  it("revokes every worker and advances each registration, beside the remote work it cancels, or rolls all of it back", () => {
    const database = registered(), before = exact(database);
    expect(() => quarantine(database, 63, () => { throw new Error("fixture quarantine fault"); })).toThrow("fixture quarantine fault");
    expect(exact(database)).toEqual(before);
    quarantine(database);
    expect(workers(database)).toEqual([{ id: "active", status: "revoked", generation: 4, account_id: "agent-1" }, { id: "old", status: "revoked", generation: 0, account_id: null },
      { id: "revoked", status: "revoked", generation: 2, account_id: null }]);
    expect(database.prepare("SELECT id,phase FROM remote_verification_requests ORDER BY id").all()).toEqual([{ id: "assigned", phase: "cancelled" }, { id: "pending", phase: "cancelled" }]);
    expect(database.prepare("SELECT phase,version,worker_generation FROM remote_verification_attempts").all()).toEqual([{ phase: "cancel_requested", version: 3, worker_generation: 3 }]);
    expect(database.prepare("SELECT count(*) FROM remote_worker_projects").pluck().get()).toBe(1);
    expect(() => validateDatabase(database, 63)).not.toThrow();
  });

  it("migrates from 62 and quarantines in one transaction, and leaves the workers alone at 62", () => {
    const from62 = memory(62);
    populate(from62);
    quarantine(from62);
    expect(inspectSchema(from62).version).toBe(63);
    expect(workers(from62)).toEqual(["worker-a", "worker-b"].map(id => ({ id, status: "revoked", generation: 0, account_id: null })));
    const at62 = memory(62);
    populate(at62);
    quarantine(at62, 62);
    expect(at62.prepare("SELECT id,status FROM remote_workers ORDER BY id").all()).toEqual([{ id: "worker-a", status: "active" }, { id: "worker-b", status: "revoked" }]);
  });

  it("refuses before any change when a generation cannot advance", () => {
    const database = registered();
    database.prepare("UPDATE remote_workers SET generation=? WHERE id='active'").run(Number.MAX_SAFE_INTEGER);
    const before = exact(database);
    expect(() => quarantine(database)).toThrow(expect.objectContaining({ code: "security_fence_recovery_required" }));
    expect(exact(database)).toEqual(before);
  });
});

describe("schema step 63 on durable installations", () => {
  /** A schema-49 installation with an old worker, its grants and requests in two identities. */
  function installation(): { path: string; registration: string } {
    const path = join(temporary(), "state.sqlite3");
    const store = openStoreAt49(path);
    let registration: string;
    try { registration = addRegistration(store, { name: "App", repositoryPath: "/synthetic/app", port: 3700, executable: "node", args: [] }).id; } finally { store.close(); }
    return { path, registration };
  }

  it("takes a released schema-49 installation through the explicit upgrade: the worker must be registered, its request names the mapped project", async () => {
    const { path, registration } = installation();
    const old = openStoreAt49(path);
    try {
      old.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "fixture");
      old.savePrincipal({ id: "wp-a", kind: "worker", status: "active" }, "fixture");
      const remote = legacyRemote((old as unknown as { database: Database.Database }).database);
      remote.identity("remote-a", "Remote A");
      remote.worker("worker-a", "wp-a", "Worker A");
      remote.workerGrant("worker-a", "remote-a", registration, ["node:test"]);
      remote.request({ id: "done", identity: "remote-a", workerId: "worker-a", requestedBy: "agent-1", at: AT, phase: "completed" });
      remote.request({ id: "waiting", identity: "remote-a", workerId: "worker-a", requestedBy: "agent-1", at: AT });
    } finally { old.close(); }

    expect(() => new SqliteStateStore(path)).toThrow(expect.objectContaining({ code: "upgrade_required" }));
    expect(await upgradeFixture(path)).toMatch(/^[0-9a-f]{64}$/);

    const store = new SqliteStateStore(path);
    try {
      expect(store.schemaVersion()).toBe(64);
      expect(store.getRemoteWorker("worker-a")).toEqual({ id: "worker-a", name: "Worker A", status: "revoked", accountId: null, generation: 0, registeredAt: null, registeredBy: null, lastContactAt: null });
      const mapped = (store as unknown as { database: Database.Database }).database.prepare("SELECT parent_project_id FROM remote_project_identities WHERE id='remote-a'").pluck().get();
      expect(mapped).toEqual(expect.any(String));
      expect(store.getRemoteVerificationRequest("done")).toMatchObject({ projectId: mapped, phase: "completed", requestedBy: "agent-1" });
      expect(store.getRemoteVerificationRequest("waiting")).toMatchObject({ projectId: mapped, phase: "cancelled" });
      // The same ID may be registered.
      const project = { workerId: "worker-a", projectId: mapped as string, presetIds: ["node:test"] };
      store.saveRemoteWorkerRegistration({ id: "worker-a", name: "Worker A", status: "active", accountId: null, generation: 1, registeredAt: LATER, registeredBy: "installation", lastContactAt: null }, project, "installation");
      expect(store.getRemoteWorker("worker-a")).toMatchObject({ status: "active", generation: 1 });
    } finally { store.close(); }

    // A restore of that state upgrades again with the re-registered worker in it: its principal is gone, its old binding is still counted as a worker's.
    unowned(path);
    await resumeFixtureSecurity(path);
    const restored = new SqliteStateStore(path);
    try {
      expect(restored.getRemoteWorker("worker-a")).toMatchObject({ status: "revoked", generation: 2 });
      expect(restored.listRemoteWorkerProjects({ workerId: "worker-a" })).toHaveLength(1);
    } finally { restored.close(); }
  }, 60_000);

  /** Authority written outside its owner, as a restored file has it: the fence then needs `auth fence resume`. */
  const unowned = (path: string) => {
    const database = unmanagedFixtureDatabase(path);
    try { database.exec("UPDATE controller_settings SET updated_at=updated_at WHERE key='authentication'"); } finally { database.close(); }
  };
});
