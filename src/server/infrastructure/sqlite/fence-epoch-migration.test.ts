import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { SUPPORTED_SCHEMA_VERSION, schemaTarget } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { schemaTriggersAt, securityTriggersAt, SECURITY_COVERAGE, STEP_TRIGGERS } from "./security-coverage";
import { securityTriggers } from "./security-fence-migration";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { rewindFenceEpoch } from "./fixtures/schema-rewind";
import { applyFenceEpochMigration, FENCE_EPOCH_FUNCTION, FENCE_EPOCH_TABLES, FENCE_EPOCH_VERSION, fenceEpochChecksum, fenceEpochMigration, fenceEpochTriggers } from "./fence-epoch-migration";

/** Step 54: the fence triggers replaced by name, their recognition by version, and the rewind of synthetic fixtures. */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const at = (target?: number) => {
  const database = new Database(":memory:");
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
};
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
/** Every trigger of the database, by name, as SQLite stores it. */
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>)
  .map(row => [row.name, row.sql]));
const RECOGNITION = /Unsupported or unrecognized database schema/;

describe("schema step 54: transaction epoch triggers", () => {
  it("is an explicit target below the supported 60, with its name, checksum and structural step", () => {
    // Step 60 is the supported version; it is pinned in registration-claim-slot-migration.test.ts.
    expect(SUPPORTED_SCHEMA_VERSION).toBe(60);
    expect(FENCE_EPOCH_VERSION).toBe(54);
    expect(schemaTarget(54)).toBe(54);
    expect(upgradeTarget(54)).toBe(54);
    expect(fenceEpochMigration.name).toBe("security-fence-transaction-epoch");
    expect(fenceEpochChecksum).toBe(createHash("sha256").update(`54\0security-fence-transaction-epoch\0${fenceEpochMigration.sql}`).digest("hex"));
    expect(structuralSteps(53, 54)).toEqual([{ version: 54, name: fenceEpochMigration.name, checksum: fenceEpochChecksum }]);
    expect(() => schemaTarget(61)).toThrow("Unsupported schema target.");
  });

  it("replaces exactly every fence trigger of 53 by name, with one body that asks the transaction owner for its epoch", () => {
    const before = securityTriggersAt(53), after = securityTriggersAt(54);
    expect(after.map(trigger => trigger.name)).toEqual(before.map(trigger => trigger.name));
    expect(fenceEpochTriggers.map(trigger => trigger.name)).toEqual(before.map(trigger => trigger.name));
    // The tables covered before the step; step 55's coverage has the new body from the start.
    expect(FENCE_EPOCH_TABLES).toEqual(SECURITY_COVERAGE.filter(step => step.version < FENCE_EPOCH_VERSION).flatMap(step => step.tables));
    for (const [index, trigger] of after.entries()) {
      const [, table, event] = /^security_(.+)_(insert|update|delete)$/.exec(trigger.name)!;
      expect(trigger.sql).toBe(`CREATE TRIGGER ${trigger.name} BEFORE ${event.toUpperCase()} ON ${table} BEGIN UPDATE security_checkpoint SET epoch=${FENCE_EPOCH_FUNCTION}(epoch) WHERE singleton=1; END`);
      expect(trigger.sql).not.toBe(before[index].sql);
      expect(trigger.sql).not.toContain("worktree_security_pending");
      expect(trigger.sql).not.toContain("randomblob");
    }
    // Every historical body still announces through the old observer and writes its own random epoch.
    for (const trigger of before) expect(trigger.sql).toMatch(/BEGIN SELECT worktree_security_pending\(\); UPDATE security_checkpoint SET epoch=lower\(hex\(randomblob\(32\)\)\) WHERE singleton=1; END$/);
    // The released step 49 is unchanged at its own version and at 53.
    expect(securityTriggersAt(49)).toEqual(securityTriggers);
    expect(securityTriggersAt(53).slice(0, securityTriggers.length)).toEqual(securityTriggers);
    // The step's text drops each old trigger and creates its replacement, in order.
    expect(fenceEpochMigration.sql).toBe(fenceEpochTriggers.map(trigger => `DROP TRIGGER ${trigger.name};\n${trigger.sql};`).join("\n"));
  });

  it("leaves every other trigger as it was, with the step that defined it", () => {
    const other = (version: number) => schemaTriggersAt(version).filter(trigger => !trigger.name.startsWith("security_"));
    expect(other(54)).toEqual(other(53));
    expect(other(54)).toEqual(STEP_TRIGGERS.filter(step => step.version <= 54).flatMap(step => step.triggers.map(trigger => ({ ...trigger, step: step.version }))));
    // Every fence trigger's definition is step 54's from 54 on, and its own step's below.
    expect(new Set(schemaTriggersAt(54).filter(trigger => trigger.name.startsWith("security_")).map(trigger => trigger.step))).toEqual(new Set([54]));
    expect(new Set(schemaTriggersAt(53).filter(trigger => trigger.name.startsWith("security_")).map(trigger => trigger.step))).toEqual(new Set([49, 50, 51, 52]));
  });

  it("is created fresh at 54 with exactly the effective triggers, and recorded with its checksum", () => {
    const database = at(54);
    expect(inspectSchema(database)).toEqual({ version: 54, fresh: false });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(54).map(trigger => [trigger.name, trigger.sql])));
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=54").get()).toEqual({ name: fenceEpochMigration.name, checksum: fenceEpochChecksum });
  });

  it("migrates a 53 database in place to exactly the triggers of a fresh 54, and is a no-op once applied", () => {
    const database = at(53);
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(53).map(trigger => [trigger.name, trigger.sql])));
    initializeSchema(database, false, current => { inspectSchema(current, 54); }, { target: 54 });
    expect(inspectSchema(database)).toEqual({ version: 54, fresh: false });
    expect(triggers(database)).toEqual(triggers(at(54)));
    applyFenceEpochMigration(database);
    expect(database.prepare("SELECT count(*) FROM schema_migrations WHERE version=54").pluck().get()).toBe(1);
  });

  it("is neither applied nor recognised below 54, and a 54 database is refused there as an unknown newer schema", () => {
    for (const target of [49, 50, 51, 52, 53]) {
      const database = at(target);
      expect(database.prepare("SELECT 1 FROM schema_migrations WHERE version=54").get(), String(target)).toBeUndefined();
      expect(triggers(database), String(target)).toEqual(new Map(schemaTriggersAt(target).map(trigger => [trigger.name, trigger.sql])));
      expect(inspectSchema(database)).toEqual({ version: target, fresh: false });
    }
    expect(refusal(() => inspectSchema(at(54), 53))).toMatch(RECOGNITION);
  });

  it("refuses a historical body at 54, a new body below 54, a missing, extra or altered trigger and a mis-recorded step", () => {
    const [first] = fenceEpochTriggers, historical = securityTriggersAt(53)[0];
    const old = at();
    old.exec(`DROP TRIGGER ${first.name}; ${historical.sql}`);
    expect(refusal(() => inspectSchema(old))).toMatch(RECOGNITION);
    const early = at(53);
    early.exec(`DROP TRIGGER ${first.name}; ${first.sql}`);
    expect(refusal(() => inspectSchema(early))).toMatch(RECOGNITION);
    const missing = at();
    missing.exec(`DROP TRIGGER ${first.name}`);
    expect(refusal(() => inspectSchema(missing))).toMatch(RECOGNITION);
    const extra = at();
    extra.exec("CREATE TRIGGER security_extra_insert BEFORE INSERT ON reservations BEGIN UPDATE security_checkpoint SET epoch=worktree_security_epoch(epoch) WHERE singleton=1; END");
    expect(refusal(() => inspectSchema(extra))).toMatch(RECOGNITION);
    const recased = at();
    recased.exec(`DROP TRIGGER ${first.name}; ${first.sql.replace("worktree_security_epoch(epoch)", "WORKTREE_SECURITY_EPOCH(epoch)")}`);
    expect(refusal(() => inspectSchema(recased))).toMatch(RECOGNITION);
    const checksum = at();
    checksum.prepare("UPDATE schema_migrations SET checksum=? WHERE version=54").run("0".repeat(64));
    expect(refusal(() => inspectSchema(checksum))).toMatch(/migration checksum or name/);
    const renamed = at();
    renamed.prepare("UPDATE schema_migrations SET name='other' WHERE version=54").run();
    expect(refusal(() => inspectSchema(renamed))).toMatch(/migration checksum or name/);
  });

  it("fails closed without the epoch function: a covered write on a raw connection refuses before any row changes", () => {
    const database = at();
    expect(() => database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('raw','agent','active')").run()).toThrow(/no such function: worktree_security_epoch/);
    expect(database.prepare("SELECT count(*) FROM remote_principals WHERE id='raw'").pluck().get()).toBe(0);
    // The historical observer does not stand in for it.
    database.function("worktree_security_pending", () => 0);
    expect(() => database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('raw','agent','active')").run()).toThrow(/no such function: worktree_security_epoch/);
    // The checkpoint's CHECK still refuses anything but 64 lower-case hex digits.
    database.function(FENCE_EPOCH_FUNCTION, (_observed: unknown) => "not-an-epoch");
    expect(() => database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('raw','agent','active')").run()).toThrow(/CHECK constraint failed/);
    expect(database.prepare("SELECT count(*) FROM remote_principals WHERE id='raw'").pluck().get()).toBe(0);
  });

  it("rolls back with the whole schema transaction when an act fails", () => {
    const database = at(53);
    expect(() => initializeSchema(database, false, undefined, { acts: () => { throw new Error("act failed"); } })).toThrow("act failed");
    expect(inspectSchema(database)).toEqual({ version: 53, fresh: false });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(53).map(trigger => [trigger.name, trigger.sql])));
  });

  it("is rewound by the synthetic fixture to a database recognised at 53 with the historical triggers, from 54 and from the default 60", () => {
    const at54 = at(54);
    rewindFenceEpoch(at54);
    expect(inspectSchema(at54, 53)).toEqual({ version: 53, fresh: false });
    expect(triggers(at54)).toEqual(triggers(at(53)));
    const database = at();
    rewindFenceEpoch(database);
    expect(inspectSchema(database, 53)).toEqual({ version: 53, fresh: false });
    expect(triggers(database)).toEqual(triggers(at(53)));
    // A second rewind is a no-op below 54.
    rewindFenceEpoch(database);
    expect(inspectSchema(database, 53)).toEqual({ version: 53, fresh: false });
  });
});
