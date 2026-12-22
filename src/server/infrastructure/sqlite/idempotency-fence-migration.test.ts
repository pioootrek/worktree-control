import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { SUPPORTED_SCHEMA_VERSION, schemaTarget } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { schemaTriggersAt, securityTriggersAt, SECURITY_COVERAGE, SECURITY_REPLACEMENTS, STEP_TRIGGERS } from "./security-coverage";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { rewindIdempotencyFence } from "./fixtures/schema-rewind";
import { FENCE_EPOCH_FUNCTION, FENCE_EPOCH_TABLES, fenceEpochTriggers } from "./fence-epoch-migration";
import {
  applyIdempotencyFenceMigration, IDEMPOTENCY_FENCE_TABLES, IDEMPOTENCY_FENCE_VERSION, idempotencyFenceChecksum, idempotencyFenceMigration, idempotencyFenceTriggers,
} from "./idempotency-fence-migration";
import { SqliteStateStore } from "./sqlite-state-store";

/**
 * Step 55 (S1-4): the fence covers `operation_idempotency` with the
 * transaction-epoch triggers of step 54. Exact coverage by version, recognition
 * and tampering, the fail-closed raw connection, and the synthetic rewind.
 */
const databases: Database.Database[] = [];
const roots: string[] = [];
afterEach(() => {
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
/** A raw connection at `target` (default: the supported version), without an owner or a stand-in epoch function. */
const at = (target?: number) => {
  const database = new Database(":memory:");
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
};
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>)
  .map(row => [row.name, row.sql]));
const RECOGNITION = /Unsupported or unrecognized database schema/;
const NAMES = ["security_operation_idempotency_insert", "security_operation_idempotency_update", "security_operation_idempotency_delete"];
const ROW = `INSERT INTO operation_idempotency(operation_id,principal,idempotency_key,attempt,key_id,fingerprint,state,resources_json,result_json,transitions_json,
  charged_bytes,created_at,updated_at,expires_at) VALUES('fixture.write','operator','k-1','attempt-1','${"0".repeat(32)}','hmac-sha256:v1:${"e".repeat(64)}','completed','{}','1',NULL,2,1,1,100)`;
const epoch = (database: Database.Database) => database.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get() as string;

describe("schema step 55: fence coverage of the idempotency records", () => {
  it("is an explicit target below the supported 60, with its name, checksum and structural step", () => {
    // Step 60 is the supported version; it is pinned in registration-claim-slot-migration.test.ts.
    expect(SUPPORTED_SCHEMA_VERSION).toBe(60);
    expect(IDEMPOTENCY_FENCE_VERSION).toBe(55);
    expect(schemaTarget(55)).toBe(55);
    expect(upgradeTarget(55)).toBe(55);
    expect(idempotencyFenceMigration.name).toBe("security-fence-operation-idempotency");
    expect(idempotencyFenceChecksum).toBe(createHash("sha256").update(`55\0security-fence-operation-idempotency\0${idempotencyFenceMigration.sql}`).digest("hex"));
    expect(structuralSteps(54, 55)).toEqual([{ version: 55, name: idempotencyFenceMigration.name, checksum: idempotencyFenceChecksum }]);
    expect(structuralSteps(49, 55).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55]);
    expect(() => schemaTarget(61)).toThrow("Unsupported schema target.");
  });

  it("adds exactly the three epoch triggers of the table, and changes no trigger of 54", () => {
    expect(IDEMPOTENCY_FENCE_TABLES).toEqual(["operation_idempotency"]);
    expect(idempotencyFenceTriggers.map(trigger => trigger.name)).toEqual(NAMES);
    for (const trigger of idempotencyFenceTriggers) {
      const [, event] = /^security_operation_idempotency_(insert|update|delete)$/.exec(trigger.name)!;
      expect(trigger.sql).toBe(`CREATE TRIGGER ${trigger.name} BEFORE ${event.toUpperCase()} ON operation_idempotency BEGIN UPDATE security_checkpoint SET epoch=${FENCE_EPOCH_FUNCTION}(epoch) WHERE singleton=1; END`);
    }
    // The coverage gains one step at 55; the step-54 replacement neither names nor replaces it.
    expect(SECURITY_COVERAGE.find(step => step.version === 55)).toEqual({ version: 55, tables: IDEMPOTENCY_FENCE_TABLES, triggers: idempotencyFenceTriggers });
    expect(SECURITY_REPLACEMENTS).toEqual([{ version: 54, triggers: fenceEpochTriggers }]);
    expect(FENCE_EPOCH_TABLES).not.toContain("operation_idempotency");
    // The effective set at 55 is that of 54 followed by the three additions (fence coverage first), each with step 55.
    const at54 = schemaTriggersAt(54), at55 = schemaTriggersAt(55);
    const fence54 = at54.filter(trigger => trigger.name.startsWith("security_")), other54 = at54.filter(trigger => !trigger.name.startsWith("security_"));
    expect(at55).toEqual([...fence54, ...idempotencyFenceTriggers.map(trigger => ({ ...trigger, step: 55 })), ...other54]);
    expect(securityTriggersAt(55)).toEqual([...securityTriggersAt(54), ...idempotencyFenceTriggers]);
    expect(other54).toEqual(STEP_TRIGGERS.filter(step => step.version <= 55).flatMap(step => step.triggers.map(trigger => ({ ...trigger, step: step.version }))));
    // No historical inventory moves: the names below 55 never include the table.
    for (const version of [49, 50, 51, 52, 53, 54]) expect(schemaTriggersAt(version).some(trigger => NAMES.includes(trigger.name)), String(version)).toBe(false);
    // The step only creates; its text is the three statements, in order.
    expect(idempotencyFenceMigration.sql).toBe(idempotencyFenceTriggers.map(trigger => `${trigger.sql};`).join("\n"));
  });

  it("is created fresh at 55 with exactly the effective triggers, and recorded with its checksum", () => {
    const database = at(55);
    expect(inspectSchema(database)).toEqual({ version: 55, fresh: false });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(55).map(trigger => [trigger.name, trigger.sql])));
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=55").get()).toEqual({ name: idempotencyFenceMigration.name, checksum: idempotencyFenceChecksum });
  });

  it("migrates a 54 database with records in place, writing no row, and is a no-op once applied", () => {
    const database = unmanagedFixtureDatabase(":memory:");
    databases.push(database);
    initializeSchema(database, true, current => { inspectSchema(current, 54); }, { target: 54 });
    database.prepare(ROW).run();
    const before = { epoch: epoch(database), rows: database.prepare("SELECT * FROM operation_idempotency").all() };
    initializeSchema(database, false, current => { inspectSchema(current, 55); }, { target: 55 });
    expect(inspectSchema(database)).toEqual({ version: 55, fresh: false });
    expect(triggers(database)).toEqual(triggers(at(55)));
    // DDL only: the checkpoint and the records are unchanged.
    expect({ epoch: epoch(database), rows: database.prepare("SELECT * FROM operation_idempotency").all() }).toEqual(before);
    applyIdempotencyFenceMigration(database);
    expect(database.prepare("SELECT count(*) FROM schema_migrations WHERE version=55").pluck().get()).toBe(1);
  });

  it("is neither applied nor recognised below 55, and a 55 database is refused there as an unknown newer schema", () => {
    for (const target of [49, 50, 51, 52, 53, 54]) {
      const database = at(target);
      expect(database.prepare("SELECT 1 FROM schema_migrations WHERE version=55").get(), String(target)).toBeUndefined();
      expect(triggers(database), String(target)).toEqual(new Map(schemaTriggersAt(target).map(trigger => [trigger.name, trigger.sql])));
    }
    expect(refusal(() => inspectSchema(at(55), 54))).toMatch(RECOGNITION);
  });

  it("refuses a missing, altered, disabled, extra or early trigger and a mis-recorded step", () => {
    const [insert, update] = idempotencyFenceTriggers;
    const tampered = (change: string) => { const database = at(); database.exec(change); return refusal(() => inspectSchema(database)); };
    for (const trigger of idempotencyFenceTriggers) expect(tampered(`DROP TRIGGER ${trigger.name}`), trigger.name).toMatch(RECOGNITION);
    // The historical random-epoch body, a body that changes nothing, a disabled one and another event.
    expect(tampered(`DROP TRIGGER ${insert.name}; CREATE TRIGGER ${insert.name} BEFORE INSERT ON operation_idempotency BEGIN SELECT worktree_security_pending(); UPDATE security_checkpoint SET epoch=lower(hex(randomblob(32))) WHERE singleton=1; END`)).toMatch(RECOGNITION);
    expect(tampered(`DROP TRIGGER ${insert.name}; CREATE TRIGGER ${insert.name} BEFORE INSERT ON operation_idempotency BEGIN SELECT 1; END`)).toMatch(RECOGNITION);
    expect(tampered(`DROP TRIGGER ${update.name}; ${update.sql.replace("BEFORE UPDATE ON operation_idempotency", "BEFORE UPDATE ON operation_idempotency WHEN 0")}`)).toMatch(RECOGNITION);
    expect(tampered(`DROP TRIGGER ${update.name}; ${update.sql.replace("BEFORE UPDATE", "AFTER UPDATE")}`)).toMatch(RECOGNITION);
    expect(tampered(`DROP TRIGGER ${update.name}; ${update.sql.replace("BEFORE UPDATE ON operation_idempotency", "BEFORE UPDATE OF state ON operation_idempotency")}`)).toMatch(RECOGNITION);
    expect(tampered("CREATE TRIGGER security_operation_idempotency_extra BEFORE INSERT ON operation_idempotency BEGIN UPDATE security_checkpoint SET epoch=worktree_security_epoch(epoch) WHERE singleton=1; END")).toMatch(RECOGNITION);
    // The step's triggers on a 54 database.
    const early = at(54);
    early.exec(insert.sql);
    expect(refusal(() => inspectSchema(early))).toMatch(RECOGNITION);
    const checksum = at();
    checksum.prepare("UPDATE schema_migrations SET checksum=? WHERE version=55").run("0".repeat(64));
    expect(refusal(() => inspectSchema(checksum))).toMatch(/migration checksum or name/);
    const renamed = at();
    renamed.prepare("UPDATE schema_migrations SET name='other' WHERE version=55").run();
    expect(refusal(() => inspectSchema(renamed))).toMatch(/migration checksum or name/);
  });

  it("fails closed without a transaction owner: every write on a raw connection refuses before any row changes", () => {
    const database = at();
    const before = epoch(database);
    expect(() => database.prepare(ROW).run()).toThrow(/no such function: worktree_security_epoch/);
    expect(database.prepare("SELECT count(*) FROM operation_idempotency").pluck().get()).toBe(0);
    // A row put there without the trigger (dropped and restored around it) cannot be updated or deleted either.
    database.exec(`DROP TRIGGER ${NAMES[0]}`);
    database.prepare(ROW).run();
    database.exec(idempotencyFenceTriggers[0].sql);
    expect(() => database.prepare("UPDATE operation_idempotency SET state='unknown',result_json=NULL").run()).toThrow(/no such function: worktree_security_epoch/);
    expect(() => database.prepare("DELETE FROM operation_idempotency").run()).toThrow(/no such function: worktree_security_epoch/);
    expect(database.prepare("SELECT state FROM operation_idempotency").pluck().all()).toEqual(["completed"]);
    expect(epoch(database)).toBe(before);
    // SQLite resolves the trigger's function when it prepares the write, so even one that would match no row refuses.
    expect(() => database.prepare("DELETE FROM operation_idempotency WHERE idempotency_key='absent'")).toThrow(/no such function: worktree_security_epoch/);
    // The checkpoint's CHECK still refuses anything but 64 lower-case hex digits.
    database.function(FENCE_EPOCH_FUNCTION, (_observed: unknown) => "not-an-epoch");
    expect(() => database.prepare("DELETE FROM operation_idempotency").run()).toThrow(/CHECK constraint failed/);
    expect(database.prepare("SELECT count(*) FROM operation_idempotency").pluck().get()).toBe(1);
  });

  it("moves the checkpoint once per row event with the owner's epoch: insert, update and delete", () => {
    const database = unmanagedFixtureDatabase(":memory:");
    databases.push(database);
    initializeSchema(database, true);
    const seen: unknown[] = [];
    const next = ["1".repeat(64), "2".repeat(64), "3".repeat(64)];
    database.function(FENCE_EPOCH_FUNCTION, (observed: unknown) => { seen.push(observed); return next[seen.length - 1]!; });
    const e0 = epoch(database);
    database.prepare(ROW).run();
    expect(epoch(database)).toBe(next[0]);
    database.prepare("UPDATE operation_idempotency SET state='unknown',result_json=NULL").run();
    expect(epoch(database)).toBe(next[1]);
    database.prepare("DELETE FROM operation_idempotency").run();
    expect(epoch(database)).toBe(next[2]);
    expect(seen).toEqual([e0, next[0], next[1]]);
  });

  it("rolls back with the whole schema transaction when an act fails", () => {
    const database = at(54);
    expect(() => initializeSchema(database, false, undefined, { acts: () => { throw new Error("act failed"); } })).toThrow("act failed");
    expect(inspectSchema(database)).toEqual({ version: 54, fresh: false });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(54).map(trigger => [trigger.name, trigger.sql])));
  });

  it("is rewound by the synthetic fixture to a database recognised at 54", () => {
    const database = at();
    rewindIdempotencyFence(database);
    expect(inspectSchema(database, 54)).toEqual({ version: 54, fresh: false });
    expect(triggers(database)).toEqual(triggers(at(54)));
    rewindIdempotencyFence(database);
    expect(inspectSchema(database, 54)).toEqual({ version: 54, fresh: false });
  });

  it("refuses the ordinary opening of a store whose idempotency trigger was removed, before any write", () => {
    const root = mkdtempSync(join(tmpdir(), "idempotency-fence-")); roots.push(root);
    const paths = resolveAppPaths(join(root, "data"));
    new SqliteStateStore(paths.databasePath).close();
    const outside = unmanagedFixtureDatabase(paths.databasePath);
    try { outside.exec(`DROP TRIGGER ${NAMES[1]}`); } finally { outside.close(); }
    expect(refusal(() => new SqliteStateStore(paths.databasePath).close())).toMatch(RECOGNITION);
  });
});
