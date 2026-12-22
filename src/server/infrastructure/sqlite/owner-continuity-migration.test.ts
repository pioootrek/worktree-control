// test-tier: heavy (durable SQLite migrations)
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { validateDatabase } from "./database-validation";
import { SUPPORTED_SCHEMA_VERSION, schemaTarget } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  applyOwnerContinuityMigration, legacyOwnerIdentity, OWNER_CONTINUITY_FORMAT, OWNER_CONTINUITY_GUARD_MESSAGES, OWNER_CONTINUITY_LIMIT, OWNER_CONTINUITY_SECURITY_TABLES,
  OWNER_CONTINUITY_VERSION, OwnerContinuityError, ownerContinuityChecksum, ownerContinuityFenceTriggers, ownerContinuityMigration, ownerContinuityTriggers,
  ownerContinuityViolation, ownerIdentityOf, readOwnerIdentity,
} from "./owner-continuity-migration";
import { inspectSchema } from "./schema-inspection";
import { schemaTriggersAt, securityTriggersAt, SECURITY_COVERAGE, STEP_TRIGGERS } from "./security-coverage";
import { hash } from "./security-fence-record";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { rewindOwnerContinuity } from "./fixtures/schema-rewind";

/**
 * Step 57 (D3-1a): owner accounts become human accounts, and the fence's
 * owner identity is carried by an immutable continuity record. The step's
 * metadata and coverage, the fresh record, a structure-current database whose
 * old owner rows await the explicit upgrade, the guards against every direct
 * writer, the versioned reader on both sides of a conversion, tampering,
 * validation, recognition and the synthetic rewind. The explicit upgrade's
 * account act, the fence, quarantine, recovery and restore are in
 * `owner-continuity-upgrade.test.ts`.
 *
 * The conversion here is written by {@link convert} with the act's own
 * statements, to put the guards and the reader under test on an in-memory
 * database; the act itself (with its plan binding) is tested through the upgrade.
 */
const databases: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const database of databases.splice(0)) database.close(); });
const AT = "2026-12-01T00:00:00.000Z";
const PLAN = "c".repeat(64);
const RECOGNITION = /Unsupported or unrecognized database schema/;
const M = OWNER_CONTINUITY_GUARD_MESSAGES;
const invariant = (rule: string) => `SQLite application invariant failed (${rule}); startup stopped.`;
/** A database at `target` (default: step 57), with stand-ins for the fence's functions so covered rows can be written outside an owner. */
const at = (target: number = OWNER_CONTINUITY_VERSION) => {
  const database = unmanagedFixtureDatabase(":memory:");
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
};
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const run = (database: Database.Database, sql: string, ...parameters: unknown[]) => refusal(() => database.prepare(sql).run(...parameters));
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>)
  .map(row => [row.name, row.sql]));
const marker = (database: Database.Database, state: "pending" | "complete") => database.prepare("UPDATE upgrade_marker SET state=?,plan_hash=NULL WHERE singleton=1").run(state);
const record = (database: Database.Database) => database.prepare("SELECT format,origin,owners,identity,plan_hash FROM owner_continuity").all();
const members = (database: Database.Database) => database.prepare("SELECT principal_id,source_status FROM owner_continuity_members ORDER BY principal_id").all();
const principals = (database: Database.Database) => database.prepare("SELECT rowid AS position,id,kind,status FROM remote_principals ORDER BY rowid").all();
const continuityError = (operation: () => unknown) => { try { operation(); } catch (error) { return error instanceof OwnerContinuityError ? (error as OwnerContinuityError).code : (error as Error).message; } return "accepted"; };

/** Applies step 57 directly in the ordered schema transaction (foreign keys off), as initializeSchema does. */
const applyStep = (database: Database.Database, fresh = false) => {
  database.pragma("foreign_keys=OFF");
  try { database.transaction(() => applyOwnerContinuityMigration(database, fresh)).immediate(); } finally { database.pragma("foreign_keys=ON"); }
};
type Owner = { id: string; status: "active" | "revoked" };
/**
 * A database left by step 57 with old rows: `owners` written at step 56 (with
 * an active and a revoked owner session for the first one, a provider mapping
 * and history), the marker pending, then the step applied as the upgrade's or
 * the fence's structural run applies it to a database that was not fresh.
 */
function pending57(owners: readonly Owner[]): Database.Database {
  const database = at(56);
  const insert = database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'owner',?)");
  for (const owner of owners) insert.run(owner.id, owner.status);
  database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('human-1','human','active'),('agent-1','agent','active')");
  if (owners.length > 0) {
    const first = owners[0].id;
    database.prepare(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at) VALUES
      ('session-active',?,'owner_session','Owner','wts_a','${"a".repeat(64)}','active',NULL,'${AT}',NULL,NULL),
      ('session-revoked',?,'owner_session','Owner','wts_b','${"b".repeat(64)}','revoked',NULL,'${AT}','${AT}',NULL)`).run(first, first);
  }
  database.prepare(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
    VALUES('agent-token','agent-1','agent_token','Agent','wtc_a','${"d".repeat(64)}','active',NULL,'${AT}',NULL,NULL)`).run();
  marker(database, "pending");
  applyStep(database);
  return database;
}
/** The conversion as the account act writes it, after the authority acts revoked every owner session. */
function convert(database: Database.Database, plan = PLAN): string | null {
  const rows = database.prepare("SELECT id,status FROM remote_principals WHERE kind='owner' ORDER BY id").all() as Owner[];
  const identity = ownerIdentityOf(rows.map(row => row.id));
  database.transaction(() => {
    database.prepare("UPDATE principal_credentials SET status='revoked',revoked_at=? WHERE kind='owner_session' AND status<>'revoked'").run(AT);
    database.exec("UPDATE remote_principals SET kind='human' WHERE kind='owner'");
    for (const row of rows) database.prepare("INSERT INTO owner_continuity_members(principal_id,source_status) VALUES(?,?)").run(row.id, row.status);
    database.prepare("INSERT INTO owner_continuity(singleton,format,origin,owners,identity,plan_hash,recorded_at) VALUES(1,1,'upgrade',?,?,?,?)").run(rows.length, identity, plan, AT);
  }).immediate();
  return identity;
}

describe("schema step 57: owner accounts and the owner-continuity record", () => {
  it("is an explicit target below the supported 60, with its name, checksum, structural step and the explicit upgrade target", () => {
    expect(OWNER_CONTINUITY_VERSION).toBe(57);
    // Step 60 is the supported version; it is pinned in registration-claim-slot-migration.test.ts.
    expect(SUPPORTED_SCHEMA_VERSION).toBe(60);
    expect(schemaTarget(57)).toBe(57);
    expect(upgradeTarget(57)).toBe(57);
    expect(() => schemaTarget(61)).toThrow("Unsupported schema target.");
    expect([OWNER_CONTINUITY_FORMAT, OWNER_CONTINUITY_LIMIT]).toEqual([1, 64]);
    expect(ownerContinuityMigration.name).toBe("owner-account-continuity");
    expect(ownerContinuityChecksum).toBe(createHash("sha256").update(`57\0owner-account-continuity\0${ownerContinuityMigration.sql}`).digest("hex"));
    expect(structuralSteps(56, 57)).toEqual([{ version: 57, name: ownerContinuityMigration.name, checksum: ownerContinuityChecksum }]);
    expect(structuralSteps(49, 57).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57]);
    expect(Object.isFrozen(OWNER_CONTINUITY_GUARD_MESSAGES)).toBe(true);
  });

  it("fences both tables from the start, adds its guards as a step's own triggers and changes no trigger below 57", () => {
    expect(OWNER_CONTINUITY_SECURITY_TABLES).toEqual(["owner_continuity", "owner_continuity_members"]);
    expect(SECURITY_COVERAGE.find(step => step.version === 57)).toEqual({ version: 57, tables: OWNER_CONTINUITY_SECURITY_TABLES, triggers: ownerContinuityFenceTriggers });
    expect(STEP_TRIGGERS.find(step => step.version === 57)).toEqual({ version: 57, triggers: ownerContinuityTriggers });
    expect(ownerContinuityFenceTriggers).toHaveLength(6);
    expect(securityTriggersAt(57)).toEqual([...securityTriggersAt(56), ...ownerContinuityFenceTriggers]);
    const names = new Set([...ownerContinuityFenceTriggers, ...ownerContinuityTriggers].map(trigger => trigger.name));
    for (const version of [49, 50, 51, 52, 53, 54, 55, 56]) expect(schemaTriggersAt(version).some(trigger => names.has(trigger.name)), String(version)).toBe(false);
    expect(ownerContinuityTriggers.map(trigger => trigger.name)).toEqual([
      "owner_continuity_record_insert", "owner_continuity_record_update", "owner_continuity_record_delete",
      "owner_continuity_member_insert", "owner_continuity_member_update", "owner_continuity_member_delete",
      "owner_continuity_principal_insert", "owner_continuity_principal_update", "owner_continuity_principal_delete",
      "owner_continuity_credential_insert", "owner_continuity_credential_update",
    ]);
    // The text: both tables, the fresh record, the fence triggers and the guards, in order.
    expect(ownerContinuityMigration.sql.startsWith("CREATE TABLE owner_continuity (")).toBe(true);
    expect(ownerContinuityMigration.sql).toContain(`${ownerContinuityFenceTriggers.at(-1)!.sql};\n${ownerContinuityTriggers[0].sql};`);
    expect(ownerContinuityMigration.sql.endsWith(`${ownerContinuityTriggers.at(-1)!.sql};`)).toBe(true);
  });

  it("gives a fresh installation the fresh record, no member, no owner, a complete marker and the effective triggers", () => {
    const database = at();
    expect(inspectSchema(database)).toEqual({ version: 57, fresh: false });
    expect(record(database)).toEqual([{ format: 1, origin: "fresh", owners: 0, identity: null, plan_hash: null }]);
    expect(database.prepare("SELECT recorded_at FROM owner_continuity").pluck().get()).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(members(database)).toEqual([]);
    expect(database.prepare("SELECT count(*) FROM remote_principals WHERE kind='owner'").pluck().get()).toBe(0);
    expect(database.prepare("SELECT count(*) FROM account_grants").pluck().get()).toBe(0);
    expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").get()).toEqual({ state: "complete", plan_hash: null });
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=57").get()).toEqual({ name: ownerContinuityMigration.name, checksum: ownerContinuityChecksum });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(57).map(trigger => [trigger.name, trigger.sql])));
    expect(readOwnerIdentity(database)).toBeNull();
    expect(ownerContinuityViolation(database, "complete")).toBeNull();
    expect(() => validateDatabase(database, 57)).not.toThrow();
  });

  it("leaves a database that was not fresh with its old rows, no record and the legacy identity, and refuses a direct call outside the schema transaction", () => {
    const owners: Owner[] = [{ id: "owner-b", status: "active" }, { id: "owner-a", status: "revoked" }];
    const before = at(56);
    for (const owner of owners) before.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'owner',?)").run(owner.id, owner.status);
    const legacy = legacyOwnerIdentity(before);
    expect(legacy).toBe(hash(["owner-a", "owner-b"]));
    expect(() => applyOwnerContinuityMigration(before, false)).toThrow("Migration 57 requires the ordered schema transaction.");
    marker(before, "pending");
    applyStep(before);
    expect(inspectSchema(before)).toEqual({ version: 57, fresh: false });
    expect(record(before)).toEqual([]);
    expect(members(before)).toEqual([]);
    expect(before.prepare("SELECT id,kind FROM remote_principals WHERE id LIKE 'owner-%' ORDER BY id").all()).toEqual([{ id: "owner-a", kind: "owner" }, { id: "owner-b", kind: "owner" }]);
    expect(readOwnerIdentity(before)).toBe(legacy);
    expect(ownerContinuityViolation(before, "pending")).toBeNull();
    expect(() => validateDatabase(before, 57)).not.toThrow();
    // A second application is a no-op.
    applyStep(before);
    expect(record(before)).toEqual([]);
    // The step-56 structure still holds the old rows; the step has written nothing else.
    expect(before.prepare("SELECT count(*) FROM schema_migrations WHERE version=57").pluck().get()).toBe(1);
  });

  it("refuses a complete marker without the record: an ordinary opening never admits old owner rows", () => {
    const database = pending57([{ id: "owner-1", status: "active" }]);
    marker(database, "complete");
    expect(ownerContinuityViolation(database, "complete")).toBe("owner continuity");
    expect(refusal(() => validateDatabase(database, 57))).toBe(invariant("owner continuity"));
    expect(continuityError(() => readOwnerIdentity(database))).toBe("owner_continuity_unavailable");
  });

  it.each([
    ["no owner", [] as Owner[], null],
    ["one active owner", [{ id: "owner-1", status: "active" }] as Owner[], "owner-1"],
    ["one revoked owner", [{ id: "owner-1", status: "revoked" }] as Owner[], "owner-1"],
    ["several owners", [{ id: "owner-c", status: "active" }, { id: "owner-a", status: "revoked" }, { id: "owner-b", status: "active" }] as Owner[], hash(["owner-a", "owner-b", "owner-c"])],
  ])("reads the same identity on either side of the conversion: %s", (_name, owners, identity) => {
    const database = pending57(owners);
    const positions = principals(database);
    expect(readOwnerIdentity(database)).toBe(identity);
    expect(convert(database)).toBe(identity);
    expect(readOwnerIdentity(database)).toBe(identity);
    // IDs, rowids and statuses kept; only the kind changed.
    expect(principals(database)).toEqual((positions as Array<{ kind: string }>).map(row => row.kind === "owner" ? { ...row, kind: "human" } : row));
    expect(members(database)).toEqual([...owners].sort((a, b) => a.id < b.id ? -1 : 1).map(owner => ({ principal_id: owner.id, source_status: owner.status })));
    expect(record(database)).toEqual([{ format: 1, origin: "upgrade", owners: owners.length, identity, plan_hash: PLAN }]);
    // Session history stays readable, revoked.
    expect(database.prepare("SELECT id,status FROM principal_credentials WHERE kind='owner_session' ORDER BY id").all())
      .toEqual(owners.length ? [{ id: "session-active", status: "revoked" }, { id: "session-revoked", status: "revoked" }] : []);
    for (const state of ["complete", "pending"] as const) {
      marker(database, state);
      expect(ownerContinuityViolation(database, state), state).toBeNull();
      expect(() => validateDatabase(database, 57), state).not.toThrow();
    }
    // Disabling a converted account is an ordinary write: the identity does not change.
    if (owners.length) {
      expect(run(database, "UPDATE remote_principals SET status='revoked' WHERE id=?", owners[0].id)).toBe("accepted");
      expect(run(database, "UPDATE remote_principals SET status='active' WHERE id=?", owners[0].id)).toBe("accepted");
      expect(readOwnerIdentity(database)).toBe(identity);
    }
  });

  it("has no identity for more than 64 owners, as the fence never had", () => {
    const owners = Array.from({ length: OWNER_CONTINUITY_LIMIT + 1 }, (_, index) => ({ id: `owner-${String(index).padStart(3, "0")}`, status: "active" as const }));
    expect(() => ownerIdentityOf(owners.map(owner => owner.id))).toThrow(OwnerContinuityError);
    const database = pending57(owners);
    expect(continuityError(() => readOwnerIdentity(database))).toBe("owner_continuity_unavailable");
    expect(ownerIdentityOf(owners.slice(0, 64).map(owner => owner.id))).toBe(hash(owners.slice(0, 64).map(owner => owner.id)));
  });

  it("keeps the record and its members written once: no second record, no REPLACE, no change, no deletion, no late member", () => {
    const database = pending57([{ id: "owner-1", status: "active" }]);
    convert(database);
    const insertRecord = `INTO owner_continuity(singleton,format,origin,owners,identity,plan_hash,recorded_at) VALUES(1,1,'upgrade',1,'owner-2','${"e".repeat(64)}','${AT}')`;
    expect(run(database, `INSERT ${insertRecord}`)).toBe(M.record);
    expect(run(database, `INSERT OR REPLACE ${insertRecord}`)).toBe(M.record);
    expect(run(database, `REPLACE ${insertRecord}`)).toBe(M.record);
    expect(run(database, "UPDATE owner_continuity SET identity='owner-2'")).toBe(M.record);
    expect(run(database, "DELETE FROM owner_continuity")).toBe(M.record);
    expect(run(database, "INSERT INTO owner_continuity_members(principal_id,source_status) VALUES('human-1','active')")).toBe(M.members);
    expect(run(database, "INSERT OR REPLACE INTO owner_continuity_members(principal_id,source_status) VALUES('owner-1','revoked')")).toBe(M.members);
    expect(run(database, "UPDATE owner_continuity_members SET source_status='revoked'")).toBe(M.members);
    expect(run(database, "DELETE FROM owner_continuity_members")).toBe(M.members);
    expect(record(database)).toEqual([{ format: 1, origin: "upgrade", owners: 1, identity: "owner-1", plan_hash: PLAN }]);
    expect(members(database)).toEqual([{ principal_id: "owner-1", source_status: "active" }]);
    // Before the record a member is inserted once, by ID and by rowid.
    const early = pending57([{ id: "owner-1", status: "active" }, { id: "owner-2", status: "active" }]);
    expect(run(early, "INSERT INTO owner_continuity_members(rowid,principal_id,source_status) VALUES(5,'owner-1','active')")).toBe("accepted");
    expect(run(early, "INSERT OR REPLACE INTO owner_continuity_members(principal_id,source_status) VALUES('owner-1','revoked')")).toBe(M.members);
    expect(run(early, "INSERT OR REPLACE INTO owner_continuity_members(rowid,principal_id,source_status) VALUES(5,'owner-2','active')")).toBe(M.members);
    expect(run(early, "INSERT INTO owner_continuity_members(rowid,principal_id,source_status) VALUES(0,'owner-2','active')")).toMatch(/CHECK constraint failed/);
    // A fresh record is also written once.
    const fresh = at();
    expect(run(fresh, `INSERT OR REPLACE ${insertRecord}`)).toBe(M.record);
    expect(run(fresh, "INSERT INTO owner_continuity_members(principal_id,source_status) VALUES('installation','active')")).toBe(M.members);
  });

  it.each([false, true])("keeps every converted account human with its ID and refuses owner principals and usable owner sessions (recursive_triggers %s)", recursive => {
    const database = pending57([{ id: "owner-1", status: "active" }, { id: "owner-2", status: "revoked" }]);
    // Before the conversion no new owner is admitted either, and no owner session is created or revived.
    expect(run(database, "INSERT INTO remote_principals(id,kind,status) VALUES('owner-3','owner','active')")).toBe(M.owner);
    expect(run(database, "UPDATE remote_principals SET kind='owner' WHERE id='human-1'")).toBe(M.owner);
    expect(run(database, `INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
      VALUES('session-new','owner-1','owner_session','Owner','wts_c','${"c".repeat(64)}','active',NULL,'${AT}',NULL,NULL)`)).toBe(M.session);
    expect(run(database, "UPDATE principal_credentials SET status='active',revoked_at=NULL WHERE id='session-revoked'")).toBe(M.session);
    // Revoking one is what the upgrade's authority act does.
    expect(run(database, "UPDATE principal_credentials SET status='revoked',revoked_at=? WHERE id='session-active'", AT)).toBe("accepted");
    convert(database);
    database.pragma(`recursive_triggers=${recursive ? "ON" : "OFF"}`);
    const rowid = database.prepare("SELECT rowid FROM remote_principals WHERE id='owner-1'").pluck().get() as number;
    expect(run(database, "INSERT INTO remote_principals(id,kind,status) VALUES('owner-3','owner','active')")).toBe(M.owner);
    expect(run(database, "UPDATE remote_principals SET kind='owner' WHERE id='owner-1'")).toBe(M.owner);
    expect(run(database, "UPDATE remote_principals SET kind='owner' WHERE id='human-1'")).toBe(M.owner);
    expect(run(database, "UPDATE remote_principals SET kind='agent' WHERE id='owner-1'")).toBe(M.converted);
    expect(run(database, "UPDATE remote_principals SET id='renamed' WHERE id='owner-1'")).toBe(M.converted);
    expect(run(database, "DELETE FROM remote_principals WHERE id='owner-2'")).toBe(M.converted);
    expect(run(database, "INSERT OR REPLACE INTO remote_principals(id,kind,status) VALUES('owner-1','human','active')")).toBe(M.converted);
    expect(run(database, "REPLACE INTO remote_principals(rowid,id,kind,status) VALUES(?,'other','human','active')", rowid)).toBe(M.converted);
    expect(run(database, "UPDATE OR REPLACE remote_principals SET id='owner-1' WHERE id='human-1'")).toBe(M.converted);
    expect(run(database, "UPDATE OR REPLACE remote_principals SET rowid=? WHERE id='human-1'", rowid)).toBe(M.converted);
    expect(run(database, `INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
      VALUES('session-new','owner-1','owner_session','Owner','wts_c','${"c".repeat(64)}','revoked',NULL,'${AT}','${AT}',NULL)`)).toBe(M.session);
    expect(run(database, "UPDATE principal_credentials SET status='active',revoked_at=NULL WHERE id='session-active'")).toBe(M.session);
    expect(run(database, "UPDATE principal_credentials SET revoked_at=NULL WHERE id='session-revoked'")).toBe(M.session);
    expect(run(database, "UPDATE principal_credentials SET kind='owner_session' WHERE id='agent-token'")).toBe(M.session);
    // Ordinary writes stay possible: a status, a revoked session's label, other principals.
    expect(run(database, "UPDATE remote_principals SET status='revoked' WHERE id='owner-1'")).toBe("accepted");
    expect(run(database, "UPDATE principal_credentials SET label='Former owner' WHERE id='session-active'")).toBe("accepted");
    expect(run(database, "INSERT INTO remote_principals(id,kind,status) VALUES('human-2','human','active')")).toBe("accepted");
    expect(run(database, "DELETE FROM remote_principals WHERE id='human-2'")).toBe("accepted");
    expect(principals(database).filter(row => (row as { id: string }).id.startsWith("owner-"))).toEqual([
      { position: rowid, id: "owner-1", kind: "human", status: "revoked" }, expect.objectContaining({ id: "owner-2", kind: "human", status: "revoked" })]);
    expect(readOwnerIdentity(database)).toBe(hash(["owner-1", "owner-2"]));
    database.pragma("recursive_triggers=OFF");
  });

  it("fails closed on a tampered record, member, owner row or session, without inferring anything", () => {
    const tampered = (owners: Owner[], change: (database: Database.Database) => void) => {
      const database = pending57(owners);
      convert(database);
      change(database);
      return { reader: continuityError(() => readOwnerIdentity(database)), violation: ownerContinuityViolation(database, "complete"), validation: refusal(() => validateDatabase(database, 57)) };
    };
    const refused = { reader: "owner_continuity_unavailable", violation: "owner continuity", validation: invariant("owner continuity") };
    const two: Owner[] = [{ id: "owner-1", status: "active" }, { id: "owner-2", status: "active" }];
    expect(tampered(two, database => database.exec("DROP TRIGGER owner_continuity_record_update; UPDATE owner_continuity SET identity='owner-1'"))).toEqual(refused);
    expect(tampered(two, database => database.exec("DROP TRIGGER owner_continuity_record_update; UPDATE owner_continuity SET owners=1"))).toEqual(refused);
    expect(tampered(two, database => database.exec("DROP TRIGGER owner_continuity_member_delete; DELETE FROM owner_continuity_members WHERE principal_id='owner-2'"))).toEqual(refused);
    expect(tampered(two, database => database.exec("DROP TRIGGER owner_continuity_principal_update; UPDATE remote_principals SET kind='agent' WHERE id='owner-2'"))).toEqual(refused);
    expect(tampered(two, database => database.exec("DROP TRIGGER owner_continuity_principal_insert; INSERT INTO remote_principals(id,kind,status) VALUES('owner-3','owner','active')"))).toEqual(refused);
    // An unknown format (past the table's CHECK, which the integrity check also reports): the reader refuses it.
    expect(tampered(two, database => database.exec("DROP TRIGGER owner_continuity_record_update; PRAGMA ignore_check_constraints=ON; UPDATE owner_continuity SET format=2; PRAGMA ignore_check_constraints=OFF")))
      .toMatchObject({ reader: "owner_continuity_unavailable", violation: "owner continuity" });
    // A converted owner's session made usable again past its guard.
    expect(tampered(two, database => database.exec("DROP TRIGGER owner_continuity_credential_update; UPDATE principal_credentials SET status='active',revoked_at=NULL WHERE id='session-active'")))
      .toEqual({ reader: "accepted", violation: "owner session", validation: invariant("owner session") });
    // A member without the record, while the upgrade is pending.
    const orphan = pending57([{ id: "owner-1", status: "active" }]);
    orphan.exec("UPDATE remote_principals SET kind='human' WHERE id='owner-1'; INSERT INTO owner_continuity_members(principal_id,source_status) VALUES('owner-1','active')");
    expect(continuityError(() => readOwnerIdentity(orphan))).toBe("owner_continuity_unavailable");
    expect(ownerContinuityViolation(orphan, "pending")).toBe("owner continuity");
    // The tables without the recorded step, or the step without its tables.
    const unrecorded = at();
    unrecorded.exec("DELETE FROM schema_migrations WHERE version=57");
    expect(continuityError(() => readOwnerIdentity(unrecorded))).toBe("owner_continuity_unavailable");
    const dropped = at();
    dropped.exec("DROP TRIGGER owner_continuity_member_insert; DROP TRIGGER owner_continuity_member_update; DROP TRIGGER owner_continuity_member_delete; DROP TABLE owner_continuity_members");
    expect(continuityError(() => readOwnerIdentity(dropped))).toBe("owner_continuity_unavailable");
    // A message never carries a stored value.
    expect(new OwnerContinuityError().message).toBe("owner_continuity_unavailable: The recorded owner identity does not match the database; nothing is inferred from it.");
  });

  it("refuses a missing or altered guard or fence trigger, an altered table, a mis-recorded step and the step's structure below 57", () => {
    const tampered = (change: (database: Database.Database) => void) => { const database = at(); change(database); return refusal(() => inspectSchema(database)); };
    for (const trigger of [...ownerContinuityFenceTriggers, ...ownerContinuityTriggers]) expect(tampered(database => database.exec(`DROP TRIGGER ${trigger.name}`)), trigger.name).toMatch(RECOGNITION);
    const [insert] = ownerContinuityTriggers;
    expect(tampered(database => database.exec(`DROP TRIGGER ${insert.name}; CREATE TRIGGER ${insert.name} BEFORE INSERT ON owner_continuity BEGIN SELECT 1; END`))).toMatch(RECOGNITION);
    expect(tampered(database => database.exec("CREATE TRIGGER owner_continuity_extra BEFORE INSERT ON owner_continuity BEGIN SELECT 1; END"))).toMatch(RECOGNITION);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET checksum=? WHERE version=57").run("0".repeat(64)))).toMatch(/migration checksum or name/);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET name='other' WHERE version=57").run())).toMatch(/migration checksum or name/);
    expect(tampered(database => database.exec("ALTER TABLE owner_continuity ADD COLUMN extra TEXT"))).not.toBe("accepted");
    // A step-56 database carrying the step's table or its guard is not a step-56 database.
    const early = at(56);
    early.exec(`${ownerContinuityMigration.sql.slice(0, ownerContinuityMigration.sql.indexOf(";\n"))}`);
    expect(refusal(() => inspectSchema(early))).not.toBe("accepted");
    expect(refusal(() => inspectSchema(early, 56))).not.toBe("accepted");
    const guarded = at(56);
    guarded.exec(ownerContinuityTriggers[6].sql);
    expect(refusal(() => inspectSchema(guarded, 56))).toMatch(RECOGNITION);
    // A step-57 database at ceiling 56 is an unknown newer schema; a 56 database is recognised at both.
    expect(refusal(() => inspectSchema(at(), 56))).toMatch(RECOGNITION);
    expect(inspectSchema(at(56))).toEqual({ version: 56, fresh: false });
    // Below 57 the legacy reader applies and nothing about the record is required.
    expect(() => validateDatabase(at(56), 56)).not.toThrow();
    expect(readOwnerIdentity(at(56))).toBeNull();
  });

  it("rolls back with the whole schema transaction when an act fails", () => {
    const database = at(56);
    database.exec("INSERT INTO remote_principals(id,kind,status) VALUES('owner-1','owner','active')");
    marker(database, "pending");
    expect(() => initializeSchema(database, false, undefined, { acts: () => { throw new Error("act failed"); } })).toThrow("act failed");
    expect(inspectSchema(database, 56)).toEqual({ version: 56, fresh: false });
    expect(database.prepare("SELECT 1 FROM sqlite_master WHERE name='owner_continuity'").get()).toBeUndefined();
    expect(database.prepare("SELECT kind FROM remote_principals WHERE id='owner-1'").pluck().get()).toBe("owner");
  });

  it("is rewound by the synthetic fixture only without a conversion", () => {
    const fresh = at();
    rewindOwnerContinuity(fresh);
    expect(inspectSchema(fresh, 56)).toEqual({ version: 56, fresh: false });
    rewindOwnerContinuity(fresh);
    const pending = pending57([{ id: "owner-1", status: "active" }]);
    rewindOwnerContinuity(pending);
    expect(inspectSchema(pending, 56)).toEqual({ version: 56, fresh: false });
    const converted = pending57([]);
    convert(converted);
    expect(() => rewindOwnerContinuity(converted)).toThrow("A fixture with converted owners cannot be rewound below step 57.");
    expect(inspectSchema(converted)).toEqual({ version: 57, fresh: false });
  });
});

/** The methods through which a better-sqlite3 statement hands values to JavaScript. */
type Read = (this: unknown, ...parameters: unknown[]) => unknown;
const statements = (() => {
  const probe = new Database(":memory:");
  try { return Object.getPrototypeOf(probe.prepare("SELECT 1")) as Record<"get" | "all" | "iterate", Read>; } finally { probe.close(); }
})();
/** The most bytes of one string or Buffer inside `value`. */
function sizeOf(value: unknown): number {
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (Buffer.isBuffer(value)) return value.length;
  if (value === null || typeof value !== "object") return 0;
  let largest = 0;
  for (const entry of Object.values(value)) largest = Math.max(largest, sizeOf(entry));
  return largest;
}
/** The largest value any statement hands JavaScript while `operation` runs (every row of `get`, `all` and `iterate`), and its outcome. */
function largestRead(operation: () => unknown): { largest: number; outcome: unknown } {
  let largest = 0;
  const note = (value: unknown) => { largest = Math.max(largest, sizeOf(value)); return value; };
  const { get, all, iterate } = statements;
  const spies = [
    vi.spyOn(statements, "get").mockImplementation(function (this: unknown, ...parameters: unknown[]) { return note(get.apply(this, parameters)); }),
    vi.spyOn(statements, "all").mockImplementation(function (this: unknown, ...parameters: unknown[]) { return note(all.apply(this, parameters)); }),
    vi.spyOn(statements, "iterate").mockImplementation(function* (this: unknown, ...parameters: unknown[]) { for (const row of iterate.apply(this, parameters) as Iterable<unknown>) yield note(row); }),
  ];
  try {
    let outcome: unknown;
    try { outcome = operation(); } catch (error) { outcome = error instanceof OwnerContinuityError ? error.code : error; }
    return { largest, outcome };
  } finally { for (const spy of spies) spy.mockRestore(); }
}
/** SQLite's `ORDER BY id` order of text: by its UTF-8 bytes. */
const byBytes = (ids: readonly string[]) => [...ids].sort((a, b) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8")));
/** What the historical reader (schema 49 to step 56) read: every owner ID as better-sqlite3 hands it back, in `ORDER BY id` order. */
const historical = (database: Database.Database) => database.prepare("SELECT id FROM remote_principals WHERE kind='owner' ORDER BY id").pluck().all();
const MEGABYTE = "replace(hex(zeroblob(500000)),'0','x')";

describe("the owner identity reads only bounded, exact owner IDs", () => {
  /** A database at `target` with `owner-1` and one more owner whose ID is the SQL expression `expression`. */
  const withOwner = (target: number, expression: string) => {
    if (target < OWNER_CONTINUITY_VERSION) {
      const database = at(target);
      database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('owner-1','owner','active'),(${expression},'owner','revoked')`);
      return database;
    }
    // From 57 no owner is inserted: the old rows of a pending database are rewritten in place (owner-2 has no references).
    const database = pending57([{ id: "owner-1", status: "active" }, { id: "owner-2", status: "revoked" }]);
    database.exec(`UPDATE remote_principals SET id=${expression} WHERE id='owner-2'`);
    return database;
  };
  const four = "\u{1F600}";
  const ACCEPTED: Array<[string, string, string]> = [
    ["U+FFFD stored as its own UTF-8", "'o\uFFFD'", "o\uFFFD"],
    ["160 ASCII characters", `'${"a".repeat(160)}'`, "a".repeat(160)],
    ["80 four-byte characters (160 UTF-16 units, 320 bytes)", `'${four.repeat(80)}'`, four.repeat(80)],
    // Unambiguous and bounded: the fence keeps it, and the upgrade reports it as an ID the account operations cannot use.
    ["a NUL inside valid UTF-8", "CAST(X'6E756C00696400' AS TEXT)", "nul\u0000id\u0000"],
    ["a space", "'owner 2'", "owner 2"],
  ];
  const REFUSED: Array<[string, string]> = [
    ["a megabyte", MEGABYTE],
    ["641 bytes", "replace(hex(zeroblob(641)),'00','a')"],
    ["161 ASCII characters", `'${"a".repeat(161)}'`],
    ["81 four-byte characters (162 UTF-16 units, 324 bytes)", `'${four.repeat(81)}'`],
    ["a lone continuation byte, which reads back as U+FFFD", "CAST(X'6F80' AS TEXT)"],
    ["an overlong NUL", "CAST(X'C080' AS TEXT)"],
    ["an encoded surrogate", "CAST(X'EDA080' AS TEXT)"],
    ["a truncated sequence", "CAST(X'61E282' AS TEXT)"],
    ["a megabyte that is not valid UTF-8", `CAST(X'FF' AS TEXT) || ${MEGABYTE}`],
    ["the empty ID", "''"],
    // The column's TEXT affinity stores a number as text, so these are the other storage classes a tampered row can hold.
    ["a blob", "X'6F776E65722D32'"],
    ["NULL", "NULL"],
  ];

  for (const target of [49, OWNER_CONTINUITY_VERSION]) {
    it.each(ACCEPTED)(`keeps the historical identity of %s at ${target}, single and with another owner`, (_name, expression, id) => {
      const database = withOwner(target, expression);
      // The same IDs in the same order as the historical reader, so the same digest.
      expect(historical(database)).toEqual(byBytes(["owner-1", id]));
      expect(readOwnerIdentity(database)).toBe(hash(byBytes(["owner-1", id])));
      expect(legacyOwnerIdentity(database)).toBe(hash(byBytes(["owner-1", id])));
      if (target < OWNER_CONTINUITY_VERSION) {
        database.exec("DELETE FROM remote_principals WHERE id='owner-1'");
        expect(readOwnerIdentity(database)).toBe(id);
      }
    });

    it.each(REFUSED)(`refuses %s at ${target}, with no owner ID read whole`, (_name, expression) => {
      const database = withOwner(target, expression);
      const { largest, outcome } = largestRead(() => readOwnerIdentity(database));
      expect(outcome).toBe("owner_continuity_unavailable");
      // No value past the byte bound reaches JavaScript: a longer ID is refused from the record header before any ID is read.
      expect(largest).toBeLessThanOrEqual(640);
      expect(continuityError(() => legacyOwnerIdentity(database))).toBe("owner_continuity_unavailable");
      if (target < OWNER_CONTINUITY_VERSION) {
        database.exec("DELETE FROM remote_principals WHERE id='owner-1'");
        expect(continuityError(() => readOwnerIdentity(database))).toBe("owner_continuity_unavailable");
      }
    });
  }

  it("reads a megabyte owner ID whole through the historical query, which the bounded reader never does (the measurement's positive control)", () => {
    const database = withOwner(49, MEGABYTE);
    expect(largestRead(() => historical(database)).largest).toBe(1_000_000);
    const bounded = largestRead(() => readOwnerIdentity(database));
    expect(bounded.outcome).toBe("owner_continuity_unavailable");
    expect(bounded.largest).toBeLessThanOrEqual(640);
  });

  it("refuses a lone continuation byte that the historical reader read as the identity of a genuine U+FFFD owner", () => {
    const genuine = withOwner(49, "'o\uFFFD'"), tampered = withOwner(49, "CAST(X'6F80' AS TEXT)");
    // Two different stored IDs, one historical identity: a witness of one would have admitted the other.
    expect(historical(tampered)).toEqual(historical(genuine));
    expect(readOwnerIdentity(genuine)).toBe(hash(["owner-1", "o\uFFFD"]));
    expect(continuityError(() => readOwnerIdentity(tampered))).toBe("owner_continuity_unavailable");
  });

  it("refuses a recorded identity or member outside the bounds, or not exactly UTF-8, with nothing read whole", () => {
    const tampered = (seeded: Owner[], sql: string) => {
      const database = pending57(seeded);
      convert(database);
      database.exec(`DROP TRIGGER owner_continuity_record_update; DROP TRIGGER owner_continuity_member_update; PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON; ${sql};
        PRAGMA ignore_check_constraints=OFF; PRAGMA foreign_keys=ON`);
      const { largest, outcome } = largestRead(() => readOwnerIdentity(database));
      return { outcome, bounded: largest <= 640, violation: ownerContinuityViolation(database, "complete") };
    };
    const refused = { outcome: "owner_continuity_unavailable", bounded: true, violation: "owner continuity" };
    const one: Owner[] = [{ id: "o\uFFFD", status: "active" }], two: Owner[] = [{ id: "owner-1", status: "active" }, { id: "owner-2", status: "active" }];
    // The control: the converted record of a genuine U+FFFD owner reads back.
    const control = pending57(one);
    expect(convert(control)).toBe("o\uFFFD");
    expect(readOwnerIdentity(control)).toBe("o\uFFFD");
    // The recorded identity rewritten to bytes that read back as the same string, to a megabyte, to a blob.
    expect(tampered(one, "UPDATE owner_continuity SET identity=CAST(X'6F80' AS TEXT)")).toEqual(refused);
    expect(tampered(one, `UPDATE owner_continuity SET identity=${MEGABYTE}`)).toEqual(refused);
    expect(tampered(two, "UPDATE owner_continuity SET identity=CAST(identity AS BLOB)")).toEqual(refused);
    // A member rewritten to a megabyte, and member and account both rewritten to bytes that are not UTF-8.
    expect(tampered(two, `UPDATE owner_continuity_members SET principal_id=${MEGABYTE} WHERE principal_id='owner-2'`)).toEqual(refused);
    expect(tampered(one, "DROP TRIGGER owner_continuity_principal_update; UPDATE owner_continuity_members SET principal_id=CAST(X'6F80' AS TEXT); UPDATE remote_principals SET id=CAST(X'6F80' AS TEXT) WHERE kind='human' AND id<>'human-1'"))
      .toEqual(refused);
    // The record's other fields only in their stored type (INTEGER affinity keeps a blob a blob) and an origin past its CHECK, never read whole.
    expect(tampered(two, "UPDATE owner_continuity SET format=CAST('1' AS BLOB)")).toEqual(refused);
    expect(tampered(two, "UPDATE owner_continuity SET owners=CAST('2' AS BLOB)")).toEqual(refused);
    expect(tampered(two, `UPDATE owner_continuity SET origin=${MEGABYTE}`)).toEqual(refused);
  });
});
