import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND, OPERATOR_PROVENANCE_METHODS } from "@/shared/contracts/operator-provenance";
import type { KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import { ReservedOperatorPrincipalError, type CredentialAuthenticationRecord, type KnowledgeProjectGrant, type Principal } from "@/server/modules/identity";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { validateDatabase } from "./database-validation";
import { HumanAccountQueries } from "./human-account-queries";
import { IdentityQueries } from "./identity-queries";
import { SUPPORTED_SCHEMA_VERSION, schemaTarget } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  applyOperatorPrincipalMigration, OPERATOR_AUTHORITY_COLUMNS, OPERATOR_GUARD_MESSAGES, OPERATOR_PRINCIPAL_INSERT, OPERATOR_PRINCIPAL_VERSION, OPERATOR_REBUILT_TABLES,
  OPERATOR_TABLE_DEFINITIONS, OperatorCollisionError, operatorCollision, operatorPrincipalChecksum, operatorPrincipalMigration, operatorPrincipalTriggers, rebuildOperatorTables,
} from "./operator-principal-migration";
import { RemoteVerificationQueries } from "./remote-verification-queries";
import { inspectSchema } from "./schema-inspection";
import { schemaTriggersAt, securityTriggersAt, SECURITY_COVERAGE, STEP_TRIGGERS } from "./security-coverage";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { rewindOperatorPrincipal } from "./fixtures/schema-rewind";
import { seedLegacyOwner } from "./fixtures/legacy-identity";

/**
 * Step 56 (S2-1): the reserved local operator author. The step's metadata and
 * guards, the fresh initialization, the in-place rebuild of a step-55
 * database (rows, rowids, history IDs and watermark, indexes and triggers
 * kept; no row written), the collision refusal, the guards against every
 * direct writer, validation and recognition, the store writers, and the
 * synthetic rewind. The explicit upgrade, the fence and the quarantine are in
 * `operator-principal-upgrade.test.ts`.
 *
 * Pinned at step 56 (its own target), since step 57 (D3-1a) retired owner
 * principals and owner sessions: these tests seed owners as the history this
 * step rebuilds, which a step-57 database refuses. Step 57 keeps everything
 * pinned here and is covered in `owner-continuity-migration.test.ts`.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const AT = "2026-12-01T00:00:00.000Z";
const RECOGNITION = /Unsupported or unrecognized database schema/;
const OPERATOR_ROW = { id: "operator", kind: "operator", status: "active" };
/** Every installation holds this principal from its historical steps; step 56 leaves it as it is. */
const INSTALLATION_ROW = { id: "installation", kind: "installation", status: "active" };
/** A database at `target` (default: step 56), with stand-ins for the fence's functions so covered rows can be written outside an owner. */
const at = (target: number = OPERATOR_PRINCIPAL_VERSION) => {
  const database = unmanagedFixtureDatabase(":memory:");
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
};
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const schema = (database: Database.Database) => database.prepare("SELECT type,name,tbl_name AS tableName,sql FROM sqlite_master ORDER BY type,name").all();
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>)
  .map(row => [row.name, row.sql]));
const tableSql = (database: Database.Database, table: string) => database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").pluck().get(table) as string;
const principals = (database: Database.Database) => database.prepare("SELECT rowid AS position,id,kind,status FROM remote_principals ORDER BY rowid").all();
const history = (database: Database.Database) => database.prepare("SELECT * FROM knowledge_history ORDER BY id").all();
const watermark = (database: Database.Database) => database.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_history'").pluck().get();
const marker = (database: Database.Database, state: "pending" | "complete") => database.prepare("UPDATE upgrade_marker SET state=?,plan_hash=NULL WHERE singleton=1").run(state);
/** Accounts, a project and history of every older kind (with the installation's own principal), written at step 55: rowids out of order, history IDs with gaps and a watermark above the highest row. */
function seed55(database: Database.Database): void {
  database.exec(`INSERT INTO remote_principals(rowid,id,kind,status) VALUES(7,'owner-1','owner','active'),(3,'agent-1','agent','revoked'),(12,'human-1','human','active');
    INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
    INSERT INTO knowledge_history(id,project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES
      (5,'project-a','project','project-a','created',NULL,'owner-1','owner_session',1,'${AT}'),
      (9,'project-a','project','project-a','updated','{"name":"A"}','installation','installation_token',2,'${AT}'),
      (11,'project-a','project','project-a','updated','{"name":"B"}','installation','none',3,'${AT}'),
      (17,'project-a','project','project-a','updated','{"name":"C"}','human-1','provider_session',4,'${AT}');
    UPDATE sqlite_sequence SET seq=40 WHERE name='knowledge_history';`);
}
/** Runs a statement and returns the error SQLite reports, or "accepted". */
const run = (database: Database.Database, sql: string, ...parameters: unknown[]) => refusal(() => database.prepare(sql).run(...parameters));
/** Applies step 56 directly in the ordered schema transaction (foreign keys off), as initializeSchema does. */
const applyStep = (database: Database.Database, fresh = false) => {
  database.pragma("foreign_keys=OFF");
  try { database.transaction(() => applyOperatorPrincipalMigration(database, fresh)).immediate(); } finally { database.pragma("foreign_keys=ON"); }
};

describe("schema step 56: the reserved operator author", () => {
  it("is step 56, an explicit target and upgrade target below the supported 60, with its name, checksum and structural step", () => {
    // Step 60 is the supported version; it is pinned in registration-claim-slot-migration.test.ts.
    expect(SUPPORTED_SCHEMA_VERSION).toBe(60);
    expect(OPERATOR_PRINCIPAL_VERSION).toBe(56);
    expect(schemaTarget(56)).toBe(56);
    expect(upgradeTarget(56)).toBe(56);
    expect(operatorPrincipalMigration.name).toBe("reserved-operator-principal");
    expect(operatorPrincipalChecksum).toBe(createHash("sha256").update(`56\0reserved-operator-principal\0${operatorPrincipalMigration.sql}`).digest("hex"));
    expect(structuralSteps(55, 56)).toEqual([{ version: 56, name: operatorPrincipalMigration.name, checksum: operatorPrincipalChecksum }]);
    expect(structuralSteps(49, 56).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56]);
    // The one canonical identity: the ID, the kind and the two provenance methods.
    expect([OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND]).toEqual(["operator", "operator"]);
    expect(OPERATOR_PROVENANCE_METHODS).toEqual(["local_socket", "local_lock"]);
    expect(Object.isFrozen(OPERATOR_PROVENANCE_METHODS)).toBe(true);
    // The import batches are covered in operator-import-batch-migration.test.ts.
    expect(OPERATOR_REBUILT_TABLES).toEqual(["remote_principals", "knowledge_history", "knowledge_import_batches"]);
  });

  it("adds only its guards, as a step's other triggers, and leaves the fence coverage and every trigger below 56 as they were", () => {
    expect(STEP_TRIGGERS.find(step => step.version === 56)).toEqual({ version: 56, triggers: operatorPrincipalTriggers });
    expect(SECURITY_COVERAGE.map(step => step.version)).not.toContain(56);
    expect(securityTriggersAt(56)).toEqual(securityTriggersAt(55));
    expect(schemaTriggersAt(56)).toEqual([...schemaTriggersAt(55), ...operatorPrincipalTriggers.map(trigger => ({ ...trigger, step: 56 }))]);
    for (const version of [49, 50, 51, 52, 53, 54, 55]) expect(schemaTriggersAt(version).some(trigger => trigger.name.startsWith("reserved_operator_")), String(version)).toBe(false);
    // Three guards of the reserved row, then an insert and an update guard per authority table.
    expect(operatorPrincipalTriggers.map(trigger => trigger.name)).toEqual(["reserved_operator_principal_insert", "reserved_operator_principal_update", "reserved_operator_principal_delete",
      ...OPERATOR_AUTHORITY_COLUMNS.flatMap(([table]) => [`reserved_operator_${table}_insert`, `reserved_operator_${table}_update`])]);
    for (const [table, columns] of OPERATOR_AUTHORITY_COLUMNS) {
      for (const event of ["INSERT", "UPDATE"]) {
        expect(operatorPrincipalTriggers.find(trigger => trigger.name === `reserved_operator_${table}_${event.toLowerCase()}`)!.sql).toBe(
          `CREATE TRIGGER reserved_operator_${table}_${event.toLowerCase()} BEFORE ${event} ON ${table} WHEN ${columns.map(column => `NEW.${column}='operator'`).join(" OR ")} BEGIN SELECT RAISE(ABORT,'${OPERATOR_GUARD_MESSAGES.authority}'); END`);
      }
    }
    // The step's text: both rebuilds, the fresh initialization and the guards, in order.
    expect(operatorPrincipalMigration.sql.startsWith(`CREATE TABLE remote_principals_s56 ${OPERATOR_TABLE_DEFINITIONS.remote_principals};`)).toBe(true);
    expect(operatorPrincipalMigration.sql).toContain(`${OPERATOR_PRINCIPAL_INSERT};\n${operatorPrincipalTriggers[0].sql};`);
    expect(operatorPrincipalMigration.sql.endsWith(`${operatorPrincipalTriggers.at(-1)!.sql};`)).toBe(true);
  });

  it("initializes a fresh installation with the one reserved row, a complete marker, the exact tables and the effective triggers", () => {
    const database = at();
    expect(inspectSchema(database)).toEqual({ version: 56, fresh: false });
    expect(database.prepare("SELECT id,kind,status FROM remote_principals ORDER BY rowid").all()).toEqual([INSTALLATION_ROW, OPERATOR_ROW]);
    expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").get()).toEqual({ state: "complete", plan_hash: null });
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=56").get()).toEqual({ name: operatorPrincipalMigration.name, checksum: operatorPrincipalChecksum });
    for (const table of OPERATOR_REBUILT_TABLES) expect(tableSql(database, table).endsWith(OPERATOR_TABLE_DEFINITIONS[table]), table).toBe(true);
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(56).map(trigger => [trigger.name, trigger.sql])));
    expect(history(database)).toEqual([]);
    expect(operatorCollision(database)).toBeNull();
    expect(() => validateDatabase(database, 56)).not.toThrow();
    // A step-55 installation has neither the row nor a guard.
    const earlier = at(55);
    expect(earlier.prepare("SELECT id,kind,status FROM remote_principals").all()).toEqual([INSTALLATION_ROW]);
    expect([...triggers(earlier).keys()].some(name => name.startsWith("reserved_operator_"))).toBe(false);
  });

  it("migrates a pending step-55 database in place: every row, rowid, history ID, the watermark, indexes and triggers kept, no row written", () => {
    const database = at(55);
    seed55(database);
    marker(database, "pending");
    const before = { principals: principals(database), history: history(database), watermark: watermark(database), triggers: triggers(database),
      indexes: database.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' ORDER BY name").all() };
    expect(before.watermark).toBe(40);
    initializeSchema(database, false, current => { inspectSchema(current, 56); }, { target: 56 });
    expect(inspectSchema(database)).toEqual({ version: 56, fresh: false });
    expect(principals(database)).toEqual(before.principals);
    expect(history(database)).toEqual(before.history);
    // Old installation / none history keeps its labels; nothing is relabeled as the operator.
    expect(database.prepare("SELECT id,principal_id,authentication_method FROM knowledge_history WHERE id IN (9,11)").all())
      .toEqual([{ id: 9, principal_id: "installation", authentication_method: "installation_token" }, { id: 11, principal_id: "installation", authentication_method: "none" }]);
    expect(watermark(database)).toBe(40);
    expect(database.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' ORDER BY name").all()).toEqual(before.indexes);
    expect(triggers(database)).toEqual(new Map([...before.triggers, ...operatorPrincipalTriggers.map(trigger => [trigger.name, trigger.sql] as const)].sort(([a], [b]) => a < b ? -1 : 1)));
    expect(triggers(database)).toEqual(triggers(at()));
    for (const table of OPERATOR_REBUILT_TABLES) expect(tableSql(database, table), table).toBe(tableSql(at(), table));
    // The ordinary migration writes no reserved row: only the explicit upgrade's act does.
    expect(database.prepare("SELECT count(*) FROM remote_principals WHERE id='operator' OR kind='operator'").pluck().get()).toBe(0);
    expect(database.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending");
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() => validateDatabase(database, 56)).not.toThrow();
    // The next history row continues above the watermark, not above the highest copied row.
    database.prepare("INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES('project-a','project','project-a','updated',NULL,'owner-1','owner_session',5,?)").run(AT);
    expect(database.prepare("SELECT max(id) FROM knowledge_history").pluck().get()).toBe(41);
    // Once applied, the step is a no-op.
    applyStep(database);
    expect(database.prepare("SELECT count(*) FROM schema_migrations WHERE version=56").pluck().get()).toBe(1);
  });

  it("keeps an empty history's absent watermark and a trigger elsewhere that names a rebuilt table, from its stored text", () => {
    const database = at(55);
    marker(database, "pending");
    const external = "CREATE TRIGGER fixture_external AFTER UPDATE ON knowledge_projects BEGIN SELECT RAISE(ABORT,'fixture') WHERE NOT EXISTS(SELECT 1 FROM remote_principals) OR EXISTS(SELECT 1 FROM knowledge_history WHERE id<0); END";
    database.exec(external);
    // A database whose history never had a watermark row (its sequence row removed here) gets none.
    database.exec("DELETE FROM sqlite_sequence WHERE name='knowledge_history'");
    expect(watermark(database)).toBeUndefined();
    applyStep(database);
    expect(triggers(database).get("fixture_external")).toBe(external);
    expect(watermark(database)).toBeUndefined();
    expect(database.prepare("SELECT id,kind,status FROM remote_principals").all()).toEqual([INSTALLATION_ROW]);
    for (const table of OPERATOR_REBUILT_TABLES) expect(tableSql(database, table), table).toBe(tableSql(at(), table));
  });

  it("keeps a deleted watermark above 2^53 exactly, as an INTEGER, and continues the history above it", () => {
    const database = at(55);
    seed55(database);
    marker(database, "pending");
    // The highest row ever issued is deleted: the watermark stays above every remaining row.
    database.exec(`INSERT INTO knowledge_history(id,project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at)
      VALUES(9007199254740993,'project-a','project','project-a','updated',NULL,'owner-1','owner_session',5,'${AT}');
      DELETE FROM knowledge_history WHERE id=9007199254740993;`);
    const exact = () => database.prepare("SELECT typeof(seq) AS type,CAST(seq AS TEXT) AS seq FROM sqlite_sequence WHERE name='knowledge_history'").get();
    expect(exact()).toEqual({ type: "integer", seq: "9007199254740993" });
    const before = history(database);
    applyStep(database);
    expect(exact()).toEqual({ type: "integer", seq: "9007199254740993" });
    expect(history(database)).toEqual(before);
    database.prepare("INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES('project-a','project','project-a','updated',NULL,'owner-1','owner_session',6,?)").run(AT);
    expect(database.prepare("SELECT CAST(max(id) AS TEXT) FROM knowledge_history").pluck().get()).toBe("9007199254740994");
  });

  it("finds no collision in a database recorded below step 14, which has no principals table, and refuses a later one without it", () => {
    const empty = unmanagedFixtureDatabase(":memory:");
    databases.push(empty);
    expect(operatorCollision(empty)).toBeNull();
    const v12 = unmanagedFixtureDatabase(":memory:");
    databases.push(v12);
    v12.exec(readFileSync(new URL("./fixtures/schema-v12.sql", import.meta.url), "utf8"));
    expect(v12.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(12);
    expect(v12.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_principals'").get()).toBeUndefined();
    expect(operatorCollision(v12)).toBeNull();
    // From step 14 on the table belongs to the schema: its absence is corruption, never "no collision".
    const missing = at(55);
    missing.pragma("foreign_keys=OFF");
    missing.exec("DROP TABLE remote_principals");
    expect(() => operatorCollision(missing)).toThrow("The principals table is missing from a schema that has it; the reserved operator ID cannot be checked.");
  });

  it("refuses an ordinary in-place migration of a complete step-55 database, which would admit it without the reserved row, and rolls it back", () => {
    const database = at(55);
    seed55(database);
    const before = { schema: schema(database), principals: principals(database), history: history(database) };
    expect(refusal(() => initializeSchema(database, false, current => { inspectSchema(current, 56); }, { target: 56 }))).toBe("SQLite application invariant failed (operator principal); startup stopped.");
    expect(inspectSchema(database)).toEqual({ version: 55, fresh: false });
    expect({ schema: schema(database), principals: principals(database), history: history(database) }).toEqual(before);
  });

  it.each([["agent", "active"], ["owner", "active"], ["installation", "revoked"], ["human", "active"]])("refuses a %s principal (%s) already holding the reserved ID, before any change", (kind, status) => {
    const database = at(55);
    seed55(database);
    marker(database, "pending");
    database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('operator',?,?)").run(kind, status);
    database.prepare("INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES('project-a','project','project-a','updated',NULL,'operator','none',5,?)").run(AT);
    const before = { schema: schema(database), principals: principals(database), history: history(database), watermark: watermark(database) };
    expect(operatorCollision(database)).toEqual({ kind, status });
    let thrown: unknown;
    try { initializeSchema(database, false, current => { inspectSchema(current, 56); }, { target: 56 }); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(OperatorCollisionError);
    expect(thrown).toMatchObject({ code: "operator_principal_collision", message: expect.stringMatching(/^operator_principal_collision: .*nothing was changed\.$/) });
    expect((thrown as Error).message).not.toContain(kind);
    expect(() => applyStep(database)).toThrowError(OperatorCollisionError);
    expect(inspectSchema(database)).toEqual({ version: 55, fresh: false });
    expect({ schema: schema(database), principals: principals(database), history: history(database), watermark: watermark(database) }).toEqual(before);
  });

  it("keeps the reserved row single, immutable and undeletable against every direct write, whatever the conflict clause", () => {
    const database = at();
    database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active')");
    const position = database.prepare("SELECT rowid FROM remote_principals WHERE id='operator'").pluck().get() as number;
    const before = principals(database);
    const exists = `${OPERATOR_GUARD_MESSAGES.exists}`, immutable = OPERATOR_GUARD_MESSAGES.immutable, deleted = OPERATOR_GUARD_MESSAGES.deleted;
    const cases: Array<[string, string]> = [
      ["INSERT INTO remote_principals(id,kind,status) VALUES('operator','operator','active')", exists],
      ["INSERT OR REPLACE INTO remote_principals(id,kind,status) VALUES('operator','operator','active')", exists],
      ["REPLACE INTO remote_principals(id,kind,status) VALUES('operator','operator','active')", exists],
      ["INSERT OR IGNORE INTO remote_principals(id,kind,status) VALUES('operator','operator','active')", exists],
      ["INSERT INTO remote_principals(id,kind,status) VALUES('operator','operator','active') ON CONFLICT(id) DO UPDATE SET status='revoked'", exists],
      ["INSERT INTO remote_principals(id,kind,status) VALUES('operator','agent','active') ON CONFLICT(id) DO NOTHING", exists],
      [`INSERT OR REPLACE INTO remote_principals(rowid,id,kind,status) VALUES(${position},'agent-2','agent','active')`, exists],
      ["UPDATE remote_principals SET status='revoked' WHERE id='operator'", immutable],
      ["UPDATE remote_principals SET id='operator-2' WHERE id='operator'", immutable],
      ["UPDATE OR REPLACE remote_principals SET id='operator' WHERE id='agent-1'", immutable],
      ["UPDATE remote_principals SET kind='operator' WHERE id='agent-1'", immutable],
      [`UPDATE remote_principals SET rowid=${position + 100} WHERE id='operator'`, immutable],
      ["DELETE FROM remote_principals WHERE id='operator'", deleted],
      ["DELETE FROM remote_principals", deleted],
    ];
    for (const [sql, message] of cases) expect(run(database, sql), sql).toBe(message);
    // The table's CHECKs: kind operator only under the reserved ID, the ID only with kind operator, and only active.
    expect(run(database, "INSERT INTO remote_principals(id,kind,status) VALUES('someone','operator','active')")).toMatch(/CHECK constraint failed/);
    database.exec("DROP TRIGGER reserved_operator_principal_update");
    expect(run(database, "UPDATE remote_principals SET status='revoked' WHERE id='operator'")).toMatch(/CHECK constraint failed/);
    expect(run(database, "UPDATE remote_principals SET kind='agent' WHERE id='operator'")).toMatch(/CHECK constraint failed/);
    expect(principals(database)).toEqual(before);
  });

  it.each(["OFF", "ON"])("keeps the reserved row against another row moved onto its rowid, whatever the conflict clause, recursive_triggers %s", recursive => {
    const database = at();
    database.pragma(`recursive_triggers=${recursive}`);
    database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active'),('agent-2','agent','active')");
    const position = database.prepare("SELECT rowid FROM remote_principals WHERE id='operator'").pluck().get() as number;
    const before = principals(database);
    // A REPLACE deletion of the conflicting row fires no DELETE trigger while recursive_triggers is off:
    // the update guard refuses the move itself, before any conflict resolution, under both settings.
    const refused: string[] = [
      `UPDATE OR REPLACE remote_principals SET rowid=${position} WHERE id='agent-1'`,
      `UPDATE OR REPLACE remote_principals SET rowid=${position},status='revoked' WHERE id='agent-1'`,
      `UPDATE remote_principals SET rowid=${position} WHERE id='agent-1'`,
      `UPDATE OR IGNORE remote_principals SET rowid=${position} WHERE id='agent-1'`,
      `INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active') ON CONFLICT(id) DO UPDATE SET rowid=${position}`,
    ];
    for (const sql of refused) expect(run(database, sql), sql).toBe(OPERATOR_GUARD_MESSAGES.immutable);
    // The insert guard refuses a replacing insert onto its rowid under both settings, as before.
    for (const sql of [`INSERT OR REPLACE INTO remote_principals(rowid,id,kind,status) VALUES(${position},'agent-3','agent','active')`,
      `REPLACE INTO remote_principals(rowid,id,kind,status) VALUES(${position},'agent-3','agent','active')`]) expect(run(database, sql), sql).toBe(OPERATOR_GUARD_MESSAGES.exists);
    expect(principals(database)).toEqual(before);
    // Legal updates of other rows still pass: a status change and a move to a free rowid.
    expect(run(database, "UPDATE remote_principals SET status='revoked' WHERE id='agent-1'")).toBe("accepted");
    expect(run(database, `UPDATE remote_principals SET rowid=${position + 100} WHERE id='agent-2'`)).toBe("accepted");
    expect(database.prepare("SELECT rowid AS position,id,kind,status FROM remote_principals WHERE id='operator'").get()).toEqual({ position, ...OPERATOR_ROW });
    expect(() => validateDatabase(database, 56)).not.toThrow();
  });

  it("refuses the reserved row as the principal of every credential, grant, role, runtime, worker, lease, requester and provider subject", () => {
    const database = at();
    const counts = () => OPERATOR_AUTHORITY_COLUMNS.map(([table]) => database.prepare(`SELECT count(*) FROM ${table}`).pluck().get());
    const before = counts();
    for (const [table, columns] of OPERATOR_AUTHORITY_COLUMNS) {
      for (const column of columns) expect(run(database, `INSERT INTO ${table}(${column}) VALUES('operator')`), `${table}.${column}`).toBe(OPERATOR_GUARD_MESSAGES.authority);
      expect(run(database, `INSERT OR REPLACE INTO ${table}(${columns[0]}) VALUES('operator')`), table).toBe(OPERATOR_GUARD_MESSAGES.authority);
    }
    expect(counts()).toEqual(before);
    // An existing account's rows cannot be moved onto it either.
    database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active');
      INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
      INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
        VALUES('credential-1','agent-1','agent_token','agent','wtc_a','${"a".repeat(64)}','active',NULL,'${AT}',NULL,NULL);
      INSERT INTO knowledge_role_bindings(principal_id,project_id,role,revision,updated_at,revoked_at) VALUES('agent-1','project-a','reader',1,'${AT}',NULL);`);
    expect(run(database, "UPDATE principal_credentials SET principal_id='operator'")).toBe(OPERATOR_GUARD_MESSAGES.authority);
    expect(run(database, "UPDATE knowledge_role_bindings SET principal_id='operator'")).toBe(OPERATOR_GUARD_MESSAGES.authority);
    expect(database.prepare("SELECT principal_id FROM principal_credentials UNION ALL SELECT principal_id FROM knowledge_role_bindings").pluck().all()).toEqual(["agent-1", "agent-1"]);
  });

  it("refuses the reserved author as the requester of a legacy remote verification request, in the writer and in direct writes", () => {
    const database = at();
    database.pragma("foreign_keys=ON");
    const remote = new RemoteVerificationQueries(database);
    remote.saveRemotePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "local-cli");
    remote.saveRemotePrincipal({ id: "worker-principal", kind: "worker", status: "active" }, "local-cli");
    remote.saveRemoteProjectIdentity({ id: "remote-a", name: "A", sourceRemote: "origin", status: "active" }, "local-cli");
    remote.saveRemoteWorker({ id: "worker-1", principalId: "worker-principal", name: "W", status: "active", lastContactAt: null }, "local-cli");
    const request = (requestedBy: string, id: string) => ({ id, projectId: "remote-a", workerId: "worker-1", requestedBy, commitSha: "a".repeat(40), presetId: "node:test",
      idempotencyKey: "key-1", phase: "pending" as const, createdAt: AT, updatedAt: AT });
    const requests = () => database.prepare("SELECT id,requested_by FROM remote_verification_requests ORDER BY id").all();
    let thrown: unknown;
    try { remote.createOrReplayRemoteVerificationRequest(request("operator", "request-0")); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(ReservedOperatorPrincipalError);
    expect(thrown).toMatchObject({ code: "reserved_operator_principal" });
    expect(requests()).toEqual([]);
    // The writer's positive control: an account's request is created once and replayed by its key.
    expect(remote.createOrReplayRemoteVerificationRequest(request("agent-1", "request-1"))).toMatchObject({ id: "request-1", requestedBy: "agent-1" });
    expect(remote.createOrReplayRemoteVerificationRequest(request("agent-1", "request-2"))).toMatchObject({ id: "request-1", requestedBy: "agent-1" });
    // Direct writes past the writer: the schema guard refuses the reserved author as the requester.
    const insert = (requestedBy: string, id: string, clause = "INSERT") => run(database, `${clause} INTO remote_verification_requests(id,project_id,worker_id,requested_by,commit_sha,preset_id,idempotency_key,phase,created_at,updated_at)
      VALUES(?,'remote-a','worker-1',?,?,'node:test',?,'pending',?,?)`, id, requestedBy, "b".repeat(40), `key-${id}`, AT, AT);
    expect(insert("operator", "request-3")).toBe(OPERATOR_GUARD_MESSAGES.authority);
    expect(insert("operator", "request-3", "INSERT OR REPLACE")).toBe(OPERATOR_GUARD_MESSAGES.authority);
    expect(run(database, "UPDATE remote_verification_requests SET requested_by='operator' WHERE id='request-1'")).toBe(OPERATOR_GUARD_MESSAGES.authority);
    expect(insert("agent-1", "request-4")).toBe("accepted");
    expect(requests()).toEqual([{ id: "request-1", requested_by: "agent-1" }, { id: "request-4", requested_by: "agent-1" }]);
    expect(() => validateDatabase(database, 56)).not.toThrow();
    // A requester written past the guard fails validation.
    database.exec("DROP TRIGGER reserved_operator_remote_verification_requests_update; UPDATE remote_verification_requests SET requested_by='operator' WHERE id='request-4'");
    expect(refusal(() => validateDatabase(database, 56))).toBe("SQLite application invariant failed (operator authority); startup stopped.");
  });

  it("keeps the project role named operator legal for real accounts", () => {
    const database = at();
    database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('agent-1','agent','active'),('human-1','human','active');
      INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');`);
    expect(run(database, `INSERT INTO knowledge_role_bindings(principal_id,project_id,role,revision,updated_at,revoked_at) VALUES('agent-1','project-a','operator',1,'${AT}',NULL)`)).toBe("accepted");
    expect(run(database, `INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('human-1','operator','project','project-a','${AT}')`)).toBe("accepted");
    expect(() => validateDatabase(database, 56)).not.toThrow();
  });

  it("pairs the local provenance methods with the reserved author in history, and nothing else", () => {
    const database = at();
    database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('owner-1','owner','active');
      INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');`);
    const write = (principal: string, method: string) => run(database, "INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES('project-a','project','project-a','updated',NULL,?,?,1,?)", principal, method, AT);
    for (const method of OPERATOR_PROVENANCE_METHODS) expect(write("operator", method), method).toBe("accepted");
    for (const method of ["owner_session", "agent_token", "worker_token", "installation_token", "none", "provider_session"]) expect(write("operator", method), method).toMatch(/CHECK constraint failed/);
    for (const [principal, method] of [["owner-1", "local_socket"], ["installation", "local_lock"]]) expect(write(principal, method), `${principal} ${method}`).toMatch(/CHECK constraint failed/);
    expect(write("installation", "none")).toBe("accepted");
    expect(database.prepare("SELECT principal_id,authentication_method FROM knowledge_history ORDER BY id").all()).toEqual([
      { principal_id: "operator", authentication_method: "local_socket" }, { principal_id: "operator", authentication_method: "local_lock" }, { principal_id: "installation", authentication_method: "none" }]);
  });

  it("validates the reserved row against a complete or pending marker, and its absence from authority", () => {
    const invariant = (rule: string) => `SQLite application invariant failed (${rule}); startup stopped.`;
    // Deleted past its guard: refused with a complete marker, admitted while the upgrade is pending.
    const missing = at();
    missing.exec("DROP TRIGGER reserved_operator_principal_delete; DELETE FROM remote_principals WHERE id='operator'");
    expect(refusal(() => validateDatabase(missing, 56))).toBe(invariant("operator principal"));
    marker(missing, "pending");
    expect(() => validateDatabase(missing, 56)).not.toThrow();
    // A credential written past its guard names it.
    const bound = at();
    bound.exec(`DROP TRIGGER reserved_operator_principal_credentials_insert;
      INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
        VALUES('credential-1','operator','agent_token','agent','wtc_a','${"b".repeat(64)}','active',NULL,'${AT}',NULL,NULL)`);
    expect(refusal(() => validateDatabase(bound, 56))).toBe(invariant("operator authority"));
    // Below 56 nothing is required.
    expect(() => validateDatabase(at(55), 55)).not.toThrow();
  });

  it("refuses a missing or altered guard, an altered table, a mis-recorded step and the step's structure below 56", () => {
    const tampered = (change: (database: Database.Database) => void) => { const database = at(); change(database); return refusal(() => inspectSchema(database)); };
    for (const guard of operatorPrincipalTriggers) expect(tampered(database => database.exec(`DROP TRIGGER ${guard.name}`)), guard.name).toMatch(RECOGNITION);
    const [insert] = operatorPrincipalTriggers;
    expect(tampered(database => database.exec(`DROP TRIGGER ${insert.name}; CREATE TRIGGER ${insert.name} BEFORE INSERT ON remote_principals BEGIN SELECT 1; END`))).toMatch(RECOGNITION);
    expect(tampered(database => database.exec("CREATE TRIGGER reserved_operator_extra BEFORE INSERT ON remote_principals BEGIN SELECT 1; END"))).toMatch(RECOGNITION);
    // The tables rebuilt with the step-55 text while the step stays recorded.
    const step55 = at(55), older = Object.fromEntries(OPERATOR_REBUILT_TABLES.map(table => [table, tableSql(step55, table).slice(tableSql(step55, table).indexOf("("))])) as typeof OPERATOR_TABLE_DEFINITIONS;
    expect(tampered(database => {
      database.pragma("foreign_keys=OFF");
      database.transaction(() => rebuildOperatorTables(database, older, { where: { remote_principals: "id<>'operator'" } })).immediate();
    })).toMatch(RECOGNITION);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET checksum=? WHERE version=56").run("0".repeat(64)))).toMatch(/migration checksum or name/);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET name='other' WHERE version=56").run())).toMatch(/migration checksum or name/);
    // A step-55 database carrying the step's constraints, or its guards, is not a step-55 database.
    const early = at(55);
    early.pragma("foreign_keys=OFF");
    early.transaction(() => rebuildOperatorTables(early, OPERATOR_TABLE_DEFINITIONS)).immediate();
    expect(refusal(() => inspectSchema(early))).toMatch(RECOGNITION);
    const guarded = at(55);
    guarded.exec(operatorPrincipalTriggers[2].sql);
    expect(refusal(() => inspectSchema(guarded))).toMatch(RECOGNITION);
    // A step-56 database at ceiling 55 is an unknown newer schema.
    expect(refusal(() => inspectSchema(at(), 55))).toMatch(RECOGNITION);
  });

  it("refuses the reserved author in every account writer before anything is written, and never returns it as an account", () => {
    const database = at();
    database.pragma("foreign_keys=ON");
    const identity = new IdentityQueries(database), humans = new HumanAccountQueries(database), remote = new RemoteVerificationQueries(database);
    const audit = () => database.prepare("SELECT count(*) FROM controller_audit_events").pluck().get();
    const before = { principals: principals(database), audit: audit() };
    expect(identity.getPrincipal("operator")).toBeNull();
    expect(identity.listPrincipals()).toEqual([INSTALLATION_ROW]);
    expect(identity.listPrincipals("owner")).toEqual([]);
    expect(remote.getRemotePrincipal("operator")).toBeNull();
    const credential = { id: "credential-1", principalId: "operator", kind: "agent_token", label: "x", tokenPrefix: "wtc_x", verifierHash: "c".repeat(64), status: "active",
      expiresAt: null, createdAt: AT, revokedAt: null, lastUsedAt: null } as CredentialAuthenticationRecord;
    const writers: Array<[string, () => unknown]> = [
      ["savePrincipal (agent with the reserved ID)", () => identity.savePrincipal({ id: "operator", kind: "agent", status: "active" }, "local-cli")],
      ["savePrincipal (the reserved author)", () => identity.savePrincipal({ id: "operator", kind: "operator", status: "active" } as unknown as Principal, "local-cli")],
      ["savePrincipal (another ID with the reserved kind)", () => identity.savePrincipal({ id: "agent-9", kind: "operator", status: "active" } as unknown as Principal, "local-cli")],
      // The first-owner writers were retired with owner principals (D3-1a): no product writer can create an owner at all.
      ["saveCredential", () => identity.saveCredential(credential, "local-cli")],
      ["saveKnowledgeProjectGrant", () => identity.saveKnowledgeProjectGrant({ principalId: "operator" } as unknown as KnowledgeProjectGrant, "local-cli")],
      ["saveKnowledgeRoleBinding", () => identity.saveKnowledgeRoleBinding({ principalId: "operator", projectId: "project-a", role: "operator" } as unknown as KnowledgeRoleBinding, 0, "local-cli")],
      ["createHumanPrincipal", () => humans.createHumanPrincipal({ id: "operator", kind: "human", status: "active" }, "local-cli")],
      ["saveRemotePrincipal", () => remote.saveRemotePrincipal({ id: "operator", kind: "agent", status: "active" } as Parameters<RemoteVerificationQueries["saveRemotePrincipal"]>[0], "local-cli")],
      // The writer refuses the worker's and the grant's principal itself, before the schema's guard would.
      ["saveRemoteWorker", () => remote.saveRemoteWorker({ id: "worker-1", principalId: "operator", name: "W", status: "active", lastContactAt: null }, "local-cli")],
      ["saveRemotePrincipalProjectGrant", () => remote.saveRemotePrincipalProjectGrant({ principalId: "operator", projectId: "remote-a", permissions: [], revokedAt: null }, "local-cli")],
    ];
    for (const [name, write] of writers) {
      let thrown: unknown;
      try { write(); } catch (error) { thrown = error; }
      expect(thrown, name).toBeInstanceOf(ReservedOperatorPrincipalError);
      expect(thrown, name).toMatchObject({ code: "reserved_operator_principal" });
    }
    expect({ principals: principals(database), audit: audit() }).toEqual(before);
    expect(database.prepare("SELECT count(*) FROM principal_credentials").pluck().get()).toBe(0);
    expect(database.prepare("SELECT (SELECT count(*) FROM remote_workers) + (SELECT count(*) FROM remote_principal_project_grants)").pluck().get()).toBe(0);
    // Ordinary accounts are still saved and listed, without the reserved author.
    identity.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "local-cli");
    expect(identity.listPrincipals()).toEqual([{ id: "agent-1", kind: "agent", status: "active" }, INSTALLATION_ROW]);
  });

  it("guards principal IDs and kinds only: a credential, worker or other object whose own ID is the reserved ID is written for a real account", () => {
    const database = at();
    database.pragma("foreign_keys=ON");
    const identity = new IdentityQueries(database), remote = new RemoteVerificationQueries(database);
    const credential = (id: string, principalId: string, kind: CredentialAuthenticationRecord["kind"], hash: string) => ({ id, principalId, kind, label: "x", tokenPrefix: "wtc_x", verifierHash: hash.repeat(64),
      status: "active", expiresAt: null, createdAt: AT, revokedAt: null, lastUsedAt: null }) as CredentialAuthenticationRecord;
    // The first owner and its session credential, the credential called by the reserved ID, as the retired bootstrap wrote them (test-only legacy seed).
    expect(seedLegacyOwner(database, { principalId: "owner-1", credentialId: "operator", at: AT })).toMatchObject({ principalId: "owner-1", credentialId: "operator" });
    identity.savePrincipal({ id: "agent-1", kind: "agent", status: "active" }, "local-cli");
    identity.saveCredential(credential("credential-operator", "agent-1", "agent_token", "e"), "local-cli");
    expect(database.prepare("SELECT id,principal_id FROM principal_credentials ORDER BY id").all())
      .toEqual([{ id: "credential-operator", principal_id: "agent-1" }, { id: "operator", principal_id: "owner-1" }]);
    // A worker called by the reserved ID, its principal's project grant, and a request to that worker by an account.
    remote.saveRemotePrincipal({ id: "worker-principal", kind: "worker", status: "active" }, "local-cli");
    remote.saveRemoteProjectIdentity({ id: "remote-a", name: "A", sourceRemote: "origin", status: "active" }, "local-cli");
    remote.saveRemoteWorker({ id: "operator", principalId: "worker-principal", name: "W", status: "active", lastContactAt: null }, "local-cli");
    remote.saveRemotePrincipalProjectGrant({ principalId: "worker-principal", projectId: "remote-a", permissions: [], revokedAt: null }, "local-cli");
    expect(remote.getRemoteWorker("operator")).toMatchObject({ id: "operator", principalId: "worker-principal" });
    expect(remote.getRemotePrincipalProjectGrant("worker-principal", "remote-a")).toMatchObject({ principalId: "worker-principal", projectId: "remote-a" });
    expect(remote.createOrReplayRemoteVerificationRequest({ id: "request-1", projectId: "remote-a", workerId: "operator", requestedBy: "agent-1", commitSha: "a".repeat(40), presetId: "node:test",
      idempotencyKey: "key-1", phase: "pending", createdAt: AT, updatedAt: AT })).toMatchObject({ id: "request-1", workerId: "operator", requestedBy: "agent-1" });
    // The reserved row itself is untouched, and still binds nothing.
    expect(database.prepare("SELECT id,kind,status FROM remote_principals WHERE id='operator'").all()).toEqual([OPERATOR_ROW]);
    expect(() => validateDatabase(database, 56)).not.toThrow();
  });

  it("is rewound by the synthetic fixture to a database recognised at 55, and refuses to rewind history the reserved author wrote", () => {
    const database = at();
    rewindOperatorPrincipal(database);
    expect(inspectSchema(database, 55)).toEqual({ version: 55, fresh: false });
    expect(triggers(database)).toEqual(triggers(at(55)));
    // The rebuild names the table again (SQLite may quote the new name); its definition is step 55's.
    const definition = (target: Database.Database, table: string) => tableSql(target, table).slice(tableSql(target, table).indexOf("("));
    for (const table of OPERATOR_REBUILT_TABLES) expect(definition(database, table), table).toBe(definition(at(55), table));
    expect(database.prepare("SELECT id,kind,status FROM remote_principals").all()).toEqual([INSTALLATION_ROW]);
    rewindOperatorPrincipal(database);
    expect(inspectSchema(database, 55)).toEqual({ version: 55, fresh: false });
    const written = at();
    written.exec(`INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('project-a','A','active',1,'${AT}','${AT}');
      INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at) VALUES('project-a','project','project-a','created',NULL,'operator','local_lock',1,'${AT}')`);
    expect(() => rewindOperatorPrincipal(written)).toThrow("A fixture with operator history cannot be rewound below step 56.");
    expect(inspectSchema(written)).toEqual({ version: 56, fresh: false });
  });
});
