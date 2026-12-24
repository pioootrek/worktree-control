import { createHash, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import {
  applyClaimSlotMigration, CLAIM_ACTIVE_IMMUTABLE_COLUMNS, CLAIM_HOLDER_COLUMNS, CLAIM_HOLDER_OPERATOR_MODES, CLAIM_HOLDER_PATHS, CLAIM_INSTANCE_COLUMNS,
  CLAIM_SLOT_COLUMNS, CLAIM_SLOT_GUARD_MESSAGES, CLAIM_SLOT_LIMITS, CLAIM_SLOT_MAX_ACTIVE_REVISION, CLAIM_SLOT_MAX_INSTANT, CLAIM_SLOT_MAX_REVISION,
  CLAIM_SLOT_OBJECTS, CLAIM_SLOT_SECURITY_TABLES, CLAIM_SLOT_VERSION, claimSlotChecksum, claimSlotFenceTriggers, claimSlotMigration, claimSlotTriggers,
  claimSlotViolation, releaseClaimSlots,
} from "./registration-claim-slot-migration";
import { COORDINATION_SESSION_BINDINGS, type CoordinationSessionPath } from "./coordination-session-migration";
import { validateDatabase } from "./database-validation";
import { SUPPORTED_SCHEMA_VERSION, schemaTarget } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { quarantineAuthority } from "./security-maintenance";
import { schemaTriggersAt, securityTriggersAt, SECURITY_COVERAGE, STEP_TRIGGERS } from "./security-coverage";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { AUTHORITY_ACT_DOMAIN, describeAuthority, proposeAuthority, RELEASE_RUNNING_WORK, RESET_PAYLOADS } from "./authority-upgrade-acts";
import { exact } from "./fixtures/exact-rows";
import { schemaAt49 } from "./fixtures/released-schema";
import { rewindClaimSlots } from "./fixtures/schema-rewind";

/**
 * Step 60 (D3-4a): one claim slot per registration and the floor that keeps
 * a removed registration's versions from repeating. The step's metadata and
 * coverage, the fresh structure, the shape of both row kinds and of every
 * holder binding (with boundary controls on both sides of every rule), the
 * guards against every direct writer, the cascade with the registration and
 * its removal mark, the rebuild of `projects`, the fence on both tables, the quarantine's and the upgrade's release,
 * validation, recognition, interruption and the synthetic rewind. The claim
 * slot queries' reads and writes are tested in claim-slot-queries.test.ts.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const RECOGNITION = /Unsupported or unrecognized database schema/;
const CHECK = /CHECK constraint failed/;
const M = CLAIM_SLOT_GUARD_MESSAGES;
const L = CLAIM_SLOT_LIMITS;
const RECEIPT = "00000000-0000-4000-8000-000000000000";
const invariant = (rule: string) => `SQLite application invariant failed (${rule}); startup stopped.`;
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const run = (database: Database.Database, sql: string, ...parameters: unknown[]) => refusal(() => database.prepare(sql).run(...parameters));
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>)
  .map(row => [row.name, row.sql]));
const count = (database: Database.Database) => database.prepare("SELECT count(*) FROM registration_claim_slots").pluck().get() as number;
const floor = (database: Database.Database) => database.prepare("SELECT revision FROM registration_claim_floor WHERE singleton=1").pluck().get() as number;
const mark = (database: Database.Database) => database.prepare("SELECT removing FROM registration_claim_floor WHERE singleton=1").pluck().get() as string | null;

/** The serialized image of a fresh database at each target, built once: most cases start from a copy instead of migrating again. */
const images = new Map<number, Buffer>();
const migrate = (database: Database.Database, target: number) => initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
/**
 * A database at `target` (default: step 60), with stand-ins for the fence's
 * functions so covered rows can be written outside an owner: a copy of the
 * target's image, or `database` migrated in place.
 */
const at = (target: number = CLAIM_SLOT_VERSION, database?: Database.Database) => {
  if (database) migrate(database, target);
  else {
    let image = images.get(target);
    if (!image) {
      const built = unmanagedFixtureDatabase(":memory:");
      try { migrate(built, target); image = built.serialize(); } finally { built.close(); }
      images.set(target, image);
    }
    database = unmanagedFixtureDatabase(image);
  }
  databases.push(database);
  database.pragma("foreign_keys=ON");
  return database;
};
/** Applies step 60 directly in the ordered schema transaction (foreign keys off), as initializeSchema does. */
const applyStep = (database: Database.Database) => {
  database.pragma("foreign_keys=OFF");
  try { database.transaction(() => applyClaimSlotMigration(database)).immediate(); } finally { database.pragma("foreign_keys=ON"); }
};

const T0 = 1_766_000_000_000;
const AT = "2026-12-22T00:00:00.000Z";
/** A registration with `id`, through every trigger of `projects`. */
const REGISTRATION = `INSERT INTO projects(id,name,repository_path,port,launch_preset,executable,args_json,
  healthcheck_path,startup_timeout_ms,created_at,updated_at) VALUES(?,?,?,?,'node','node','[]','/',45000,?,?)`;
const registration = (database: Database.Database, id: string, port = 4100, verb = "INSERT") =>
  database.prepare(REGISTRATION.replace("INSERT", verb)).run(id, `Registration ${id}`, `/synthetic/${id}`, port, AT, AT);

let sequence = 0;
/** A fresh canonical claim or session ID: a lower-case v4 UUID whose fixed prefix is a letter. */
const uuid = () => `c0000000-0000-4000-8000-${(++sequence).toString(16).padStart(12, "0")}`;
const INSTALLATION_TOKEN = "abcdef12-3456-4789-8abc-def012345678";
const AGENT_TOKEN = "abcdef0123456789-0123456789abcdef-01";
type Row = Record<string, unknown>;
const NO_HOLDER: Row = Object.fromEntries(CLAIM_HOLDER_COLUMNS.map(column => [column, null]));
/** The binding columns of a holder of each path. */
const HOLDERS: Readonly<Record<CoordinationSessionPath, Row>> = {
  anonymous_installation: { holder_path: "anonymous_installation", holder_credential_id: "anonymous-installation", holder_credential_generation: 0 },
  installation_token: { holder_path: "installation_token", holder_credential_id: INSTALLATION_TOKEN, holder_credential_generation: 1 },
  provider_session: { holder_path: "provider_session", holder_credential_id: "provider-session-1", holder_credential_generation: 2 },
  agent_token: { holder_path: "agent_token", holder_credential_id: AGENT_TOKEN, holder_credential_generation: 3 },
  operator_unix: { holder_path: "operator_unix", holder_installation_id: "b".repeat(64), holder_mode: "open", holder_policy_generation: 0 },
};
/** An active slot of `registration_id` held through `path`, acquired at T0 for the longest TTL. */
const active = (registrationId: string, path: CoordinationSessionPath = "agent_token", overrides: Row = {}): Row => ({
  registration_id: registrationId, revision: 1, changed_at: T0, claim_id: uuid(), worktree_path: `/synthetic/${registrationId}/worktree`, reason: null,
  acquired_at: T0, renewed_at: T0, expires_at: T0 + L.maximumTtl, ...NO_HOLDER, holder_session_id: uuid(), holder_session_generation: 1, ...HOLDERS[path], ...overrides,
});
const INSERT = `INSERT INTO registration_claim_slots(${CLAIM_SLOT_COLUMNS.join(",")}) VALUES(${CLAIM_SLOT_COLUMNS.map(column => `@${column}`).join(",")})`;
const insert = (database: Database.Database, row: Row, verb = "INSERT") => refusal(() => database.prepare(INSERT.replace("INSERT", verb)).run(row));
/** The statement that makes a slot inactive at `revision`, as a release writes it. */
const NULLS = [...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => `${column}=NULL`).join(",");
const CLEAR = `UPDATE registration_claim_slots SET revision=?,changed_at=?,${NULLS} WHERE registration_id=?`;
/** The statement that activates an inactive slot with every column of a row. */
const ACTIVATE = `UPDATE registration_claim_slots SET ${CLAIM_SLOT_COLUMNS.filter(column => column !== "registration_id").map(column => `${column}=@${column}`).join(",")} WHERE registration_id=@registration_id`;
const stored = (database: Database.Database, id: string) => database.prepare("SELECT * FROM registration_claim_slots WHERE registration_id=?").get(id) as Row | undefined;

describe("schema step 60: registration claim slots", () => {
  it("is a supported target, with its name, checksum, structural step and limits", () => {
    expect(CLAIM_SLOT_VERSION).toBe(60);
    expect(SUPPORTED_SCHEMA_VERSION).toBe(62);
    expect(schemaTarget(undefined)).toBe(62);
    expect(schemaTarget(60)).toBe(60);
    expect(upgradeTarget()).toBe(62);
    expect(() => schemaTarget(63)).toThrow("Unsupported schema target.");
    expect(claimSlotMigration.name).toBe("registration-claim-slots");
    expect(claimSlotChecksum).toBe(createHash("sha256").update(`60\0registration-claim-slots\0${claimSlotMigration.sql}`).digest("hex"));
    expect(structuralSteps(59, 60)).toEqual([{ version: 60, name: claimSlotMigration.name, checksum: claimSlotChecksum }]);
    expect(structuralSteps(49, 60).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60]);
    expect(L).toEqual({ minimumTtl: 30_000, maximumTtl: 1_800_000, worktreePath: 2048, reason: 240 });
    expect(Object.isFrozen(L)).toBe(true);
    expect(Object.isFrozen(M)).toBe(true);
    // The one time domain: up to the last instant toISOString writes in 24 characters, the receipts' form.
    expect(CLAIM_SLOT_MAX_INSTANT).toBe(Date.parse("9999-12-31T23:59:59.999Z"));
    expect(new Date(CLAIM_SLOT_MAX_INSTANT).toISOString()).toBe("9999-12-31T23:59:59.999Z");
    expect(new Date(CLAIM_SLOT_MAX_INSTANT + 1).toISOString()).toHaveLength(27);
    expect([CLAIM_SLOT_MAX_REVISION, CLAIM_SLOT_MAX_ACTIVE_REVISION]).toEqual([Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER - 2]);
    // The holder mirrors step 59's binding paths, the operator's modes and nothing else.
    expect(CLAIM_HOLDER_PATHS).toEqual(COORDINATION_SESSION_BINDINGS.map(binding => binding.path));
    expect(CLAIM_HOLDER_OPERATOR_MODES).toEqual(["open", "token", "better-auth"]);
    expect(CLAIM_HOLDER_COLUMNS).toEqual(["holder_session_id", "holder_session_generation", "holder_path", "holder_credential_id", "holder_credential_generation",
      "holder_installation_id", "holder_mode", "holder_policy_generation"]);
    for (const forbidden of ["verifier", "token", "hash", "owner", "permission", "account"]) {
      expect(CLAIM_SLOT_COLUMNS.some(column => column.includes(forbidden)), forbidden).toBe(false);
    }
    expect(CLAIM_ACTIVE_IMMUTABLE_COLUMNS.every(column => CLAIM_SLOT_COLUMNS.includes(column))).toBe(true);
    expect(CLAIM_ACTIVE_IMMUTABLE_COLUMNS).not.toContain("renewed_at");
    expect(CLAIM_ACTIVE_IMMUTABLE_COLUMNS).not.toContain("expires_at");
  });

  it("fences both tables from the start, adds its guards as the step's own and changes no trigger below 60", () => {
    expect(CLAIM_SLOT_SECURITY_TABLES).toEqual(["registration_claim_floor", "registration_claim_slots"]);
    expect(SECURITY_COVERAGE.find(step => step.version === 60)).toEqual({ version: 60, tables: CLAIM_SLOT_SECURITY_TABLES, triggers: claimSlotFenceTriggers });
    expect(STEP_TRIGGERS.find(step => step.version === 60)).toEqual({ version: 60, triggers: claimSlotTriggers });
    expect(claimSlotFenceTriggers.map(trigger => trigger.name)).toEqual([
      "security_registration_claim_floor_insert", "security_registration_claim_floor_update", "security_registration_claim_floor_delete",
      "security_registration_claim_slots_insert", "security_registration_claim_slots_update", "security_registration_claim_slots_delete",
    ]);
    expect(claimSlotTriggers.map(trigger => trigger.name)).toEqual([
      "registration_claim_slots_insert", "registration_claim_slots_update", "registration_claim_slots_removing", "registration_claim_slots_delete",
      "registration_claim_slots_retire", "registration_claim_slots_removed", "registration_claim_floor_insert", "registration_claim_floor_delete",
      "registration_claim_floor_update",
    ]);
    // Only the two removal triggers are on `projects`, and no other trigger of the step names it: a rename re-reads every trigger body.
    const table = (sql: string) => /^CREATE TRIGGER \w+ (?:BEFORE|AFTER) (?:INSERT|UPDATE|DELETE) ON (\w+)/.exec(sql)?.[1];
    expect(claimSlotTriggers.filter(trigger => table(trigger.sql) === "projects").map(trigger => trigger.name))
      .toEqual(["registration_claim_slots_removing", "registration_claim_slots_removed"]);
    for (const trigger of [...claimSlotFenceTriggers, ...claimSlotTriggers]) {
      expect(table(trigger.sql), trigger.name).toBeDefined();
      if (table(trigger.sql) !== "projects") expect(trigger.sql, trigger.name).not.toMatch(/\bprojects\b/);
    }
    expect(securityTriggersAt(60)).toEqual([...securityTriggersAt(59), ...claimSlotFenceTriggers]);
    const at60 = schemaTriggersAt(60);
    expect(at60.filter(trigger => trigger.step === 60)).toEqual([...claimSlotFenceTriggers, ...claimSlotTriggers].map(trigger => ({ ...trigger, step: 60 })));
    expect(at60.filter(trigger => trigger.step !== 60)).toEqual(schemaTriggersAt(59));
    const names = new Set([...claimSlotFenceTriggers, ...claimSlotTriggers].map(trigger => trigger.name));
    for (const version of [49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59]) expect(schemaTriggersAt(version).some(trigger => names.has(trigger.name)), String(version)).toBe(false);
    // The text: the floor and its row, the slot table and its indexes, then the fence triggers and the step's own, in order.
    const statements = claimSlotMigration.sql.split(";\n");
    expect(statements[0].startsWith("CREATE TABLE registration_claim_floor (")).toBe(true);
    expect(statements[1]).toBe("INSERT INTO registration_claim_floor(singleton,revision) VALUES(1,0)");
    expect(statements[2].startsWith("CREATE TABLE registration_claim_slots (")).toBe(true);
    expect(statements[2].endsWith(") WITHOUT ROWID")).toBe(true);
    expect(statements[3]).toMatch(/^CREATE UNIQUE INDEX registration_claim_slots_claim /);
    expect(statements[4]).toMatch(/^CREATE INDEX registration_claim_slots_expiry /);
    expect(statements.slice(5, 11)).toEqual(claimSlotFenceTriggers.map(trigger => trigger.sql));
    expect(statements.slice(11).map(statement => statement.replace(/;$/, ""))).toEqual(claimSlotTriggers.map(trigger => trigger.sql));
    // The only reference is the registration's; nothing names a coordination session or a reservation.
    expect(claimSlotMigration.sql.match(/REFERENCES [a-z_]+/g)).toEqual(["REFERENCES projects"]);
    expect(claimSlotMigration.sql).not.toMatch(/coordination_sessions|reservations/);
  });

  it("gives a fresh installation the exact empty slot table, its floor at 0, its two indexes, the registration's foreign key and the effective triggers", () => {
    const database = at();
    expect(inspectSchema(database)).toEqual({ version: 60, fresh: false });
    expect(count(database)).toBe(0);
    expect(database.prepare("SELECT * FROM registration_claim_floor").all()).toEqual([{ singleton: 1, revision: 0, removing: null }]);
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=60").get()).toEqual({ name: claimSlotMigration.name, checksum: claimSlotChecksum });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(60).map(trigger => [trigger.name, trigger.sql])));
    const columns = database.prepare("PRAGMA table_info(registration_claim_slots)").all() as Array<{ name: string; type: string; notnull: number; pk: number; dflt_value: unknown }>;
    expect(columns.map(column => [column.name, column.type, column.notnull, column.pk, column.dflt_value])).toEqual([
      ["registration_id", "TEXT", 1, 1, null], ["revision", "INTEGER", 1, 0, null], ["changed_at", "INTEGER", 1, 0, null],
      ["claim_id", "TEXT", 0, 0, null], ["worktree_path", "TEXT", 0, 0, null], ["reason", "TEXT", 0, 0, null], ["acquired_at", "INTEGER", 0, 0, null],
      ["renewed_at", "INTEGER", 0, 0, null], ["expires_at", "INTEGER", 0, 0, null], ["holder_session_id", "TEXT", 0, 0, null],
      ["holder_session_generation", "INTEGER", 0, 0, null], ["holder_path", "TEXT", 0, 0, null], ["holder_credential_id", "TEXT", 0, 0, null],
      ["holder_credential_generation", "INTEGER", 0, 0, null], ["holder_installation_id", "TEXT", 0, 0, null], ["holder_mode", "TEXT", 0, 0, null],
      ["holder_policy_generation", "INTEGER", 0, 0, null],
    ]);
    expect(run(database, "SELECT rowid FROM registration_claim_slots")).toMatch(/no such column: rowid/);
    expect(database.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='registration_claim_slots' AND sql IS NOT NULL ORDER BY name").pluck().all())
      .toEqual(["registration_claim_slots_claim", "registration_claim_slots_expiry"]);
    expect((database.prepare("PRAGMA foreign_key_list(registration_claim_slots)").all() as Array<Record<string, unknown>>).map(key => [key.table, key.from, key.to, key.on_delete]))
      .toEqual([["projects", "registration_id", "id", "CASCADE"]]);
    expect(database.prepare("PRAGMA foreign_key_list(registration_claim_floor)").all()).toEqual([]);
    for (const table of database.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[]) {
      const references = (database.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{ table: string }>).map(key => key.table);
      expect(references, table).not.toContain("registration_claim_slots");
      expect(references, table).not.toContain("coordination_sessions");
    }
    expect(claimSlotViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 60)).not.toThrow();
    // A direct call outside the schema transaction is refused; a second application is a no-op.
    const older = at(59);
    expect(() => applyClaimSlotMigration(older)).toThrow("Migration 60 requires the ordered schema transaction.");
    applyStep(older);
    applyStep(older);
    expect(older.prepare("SELECT count(*) FROM schema_migrations WHERE version=60").pluck().get()).toBe(1);
    expect(older.prepare("SELECT count(*) FROM registration_claim_floor").pluck().get()).toBe(1);
    expect(inspectSchema(older)).toEqual({ version: 60, fresh: false });
    // An object of the step present before it is refused, and nothing is written.
    for (const stray of [...CLAIM_SLOT_OBJECTS.map(name => name.includes("_slots_") ? `CREATE INDEX ${name} ON projects(name)` : `CREATE TABLE ${name}(id TEXT)`),
      "CREATE TRIGGER registration_claim_slots_retire BEFORE INSERT ON security_checkpoint BEGIN SELECT 1; END"]) {
      const early = at(59);
      early.exec(stray);
      expect(refusal(() => applyStep(early)), stray).toBe("Migration 60 found its own table, index or trigger before the step.");
      expect(early.prepare("SELECT 1 FROM schema_migrations WHERE version=60").get(), stray).toBeUndefined();
    }
  });

  it("migrates a schema-59 database with registrations and reservations, changing no other row, and the released 49 (pending marker)", () => {
    const database = at(59);
    registration(database, "reg-a");
    database.exec(`INSERT INTO reservations(id,project_id,worktree_path,kind,owner,created_at) VALUES('legacy','reg-a','/synthetic/reg-a','human','fixture','${AT}')`);
    const before = exact(database);
    applyStep(database);
    const after = exact(database);
    expect(inspectSchema(database)).toEqual({ version: 60, fresh: false });
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), "registration_claim_floor", "registration_claim_slots"].sort());
    expect(after.registration_claim_slots).toEqual({});
    expect(database.prepare("SELECT * FROM registration_claim_floor").all()).toEqual([{ singleton: 1, revision: 0, removing: null }]);
    for (const table of Object.keys(before).filter(name => name !== "schema_migrations")) expect(after[table], table).toEqual(before[table]);
    for (const [key, row] of Object.entries(before.schema_migrations)) expect(after.schema_migrations[key], key).toEqual(row);
    expect(Object.keys(after.schema_migrations).length).toBe(Object.keys(before.schema_migrations).length + 1);
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(60).map(trigger => [trigger.name, trigger.sql])));
    expect(() => validateDatabase(database, 60)).not.toThrow();

    const released = schemaAt49(unmanagedFixtureDatabase(":memory:"));
    databases.push(released);
    initializeSchema(released, false, current => { inspectSchema(current, 60); }, { target: 60 });
    expect(inspectSchema(released)).toEqual({ version: 60, fresh: false });
    expect(count(released)).toBe(0);
    expect(floor(released)).toBe(0);
    expect(triggers(released)).toEqual(new Map(schemaTriggersAt(60).map(trigger => [trigger.name, trigger.sql])));
    expect(released.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending");
  });

  it("accepts an active slot through every holder path and an inactive slot, and refuses every incoherent mixture", () => {
    const database = at();
    for (const [index, path] of CLAIM_HOLDER_PATHS.entries()) {
      registration(database, `reg-${path}`, 4200 + index);
      expect(insert(database, active(`reg-${path}`, path)), path).toBe("accepted");
    }
    for (const mode of CLAIM_HOLDER_OPERATOR_MODES) {
      registration(database, `reg-${mode}`, 4300 + CLAIM_HOLDER_OPERATOR_MODES.indexOf(mode));
      expect(insert(database, active(`reg-${mode}`, "operator_unix", { holder_mode: mode })), mode).toBe("accepted");
    }
    // An inactive slot: the release of an active one, revision + 1.
    expect(run(database, CLEAR, 2, T0 + 5, "reg-agent_token")).toBe("accepted");
    expect(stored(database, "reg-agent_token")).toEqual({ registration_id: "reg-agent_token", revision: 2, changed_at: T0 + 5, ...Object.fromEntries([...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => [column, null])) });
    expect(claimSlotViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 60)).not.toThrow();
    // A reason: trimmed, 1 to 240 characters.
    registration(database, "reg-reason", 4400);
    expect(insert(database, active("reg-reason", "agent_token", { reason: "r".repeat(240) }))).toBe("accepted");
    // The contract's grammar at its edges: other variants of a version 4 claim ID, inner spaces the trim keeps, a non-ASCII path, the last write time.
    const edges: Row[] = [
      { claim_id: "c0000000-0000-4000-9000-000000000001" }, { claim_id: "c0000000-0000-4fff-bfff-000000000001" },
      { reason: "a\u00a0reason\u3000here" }, { worktree_path: "/synthetic/\u00fcn\u00efcode\u00a0path" },
      { changed_at: CLAIM_SLOT_MAX_INSTANT - L.maximumTtl, acquired_at: CLAIM_SLOT_MAX_INSTANT - L.maximumTtl, renewed_at: CLAIM_SLOT_MAX_INSTANT - L.maximumTtl, expires_at: CLAIM_SLOT_MAX_INSTANT },
      { changed_at: CLAIM_SLOT_MAX_INSTANT - L.minimumTtl, acquired_at: CLAIM_SLOT_MAX_INSTANT - L.minimumTtl, renewed_at: CLAIM_SLOT_MAX_INSTANT - L.minimumTtl, expires_at: CLAIM_SLOT_MAX_INSTANT },
    ];
    for (const [index, overrides] of edges.entries()) {
      registration(database, `edge-${index}`, 4500 + index);
      expect(insert(database, active(`edge-${index}`, "agent_token", overrides)), JSON.stringify(overrides)).toBe("accepted");
    }
    expect(claimSlotViolation(database)).toBeNull();
    // An inactive slot may record its last write at any instant of the domain, the last one included, and at none after it.
    expect(run(database, CLEAR, 2, CLAIM_SLOT_MAX_INSTANT + 1, "edge-5")).toMatch(CHECK);
    expect(run(database, CLEAR, 2, CLAIM_SLOT_MAX_INSTANT, "edge-5")).toBe("accepted");
    expect(claimSlotViolation(database)).toBeNull();

    const refused: Array<[string, Row]> = [
      ["an active slot without its worktree", { worktree_path: null }],
      ["an active slot without its expiry", { expires_at: null }],
      ["an active slot without its holder session", { holder_session_id: null }],
      ["an active slot without its holder generation", { holder_session_generation: null }],
      ["an active slot without its holder path", { holder_path: null }],
      ["a credential holder without its credential", { holder_credential_id: null }],
      ["a credential holder without its generation", { holder_credential_generation: null }],
      ["a credential holder with an installation", { holder_installation_id: "b".repeat(64) }],
      ["a credential holder with a mode", { holder_mode: "open" }],
      ["a credential holder with a policy generation", { holder_policy_generation: 0 }],
      ["an expiry at the renewal", { expires_at: T0 }],
      ["an expiry past the longest TTL", { expires_at: T0 + L.maximumTtl + 1 }],
      ["an expiry before the shortest TTL", { expires_at: T0 + L.minimumTtl - 1, renewed_at: T0, acquired_at: T0 }],
      ["a renewal other than the last write", { renewed_at: T0 + 1, expires_at: T0 + 100_000 }],
      ["an active revision that cannot be released", { revision: CLAIM_SLOT_MAX_ACTIVE_REVISION + 1 }],
      ["an upper-case claim ID", { claim_id: "C0000000-0000-4000-8000-000000000001" }],
      ["a claim ID of version 1", { claim_id: "c0000000-0000-1000-8000-000000000001" }],
      ["a claim ID of variant c", { claim_id: "c0000000-0000-4000-c000-000000000001" }],
      ["a NUL in the registration ID", { registration_id: "reg\0x" }],
      // Only the expiry's bound: the renewal keeps the shortest TTL and the expiry stays within the longest.
      ["an expiry past the domain's end", { changed_at: CLAIM_SLOT_MAX_INSTANT - L.minimumTtl, acquired_at: CLAIM_SLOT_MAX_INSTANT - L.minimumTtl,
        renewed_at: CLAIM_SLOT_MAX_INSTANT - L.minimumTtl, expires_at: CLAIM_SLOT_MAX_INSTANT + 1 }],

      ["an upper-case holder session", { holder_session_id: "C0000000-0000-4000-8000-000000000001" }],
      ["holder generation 0", { holder_session_generation: 0 }],
      ["a negative credential generation", { holder_credential_generation: -1 }],
      ["a real time", { expires_at: T0 + L.maximumTtl - 0.5 }],
      ["an unknown holder path", { holder_path: "worker_token" }],
      ["an empty worktree", { worktree_path: "" }],
      ["a worktree over 2048 characters", { worktree_path: `/${"w".repeat(2048)}` }],
      ["a NUL in the worktree", { worktree_path: "/synthetic/\0x" }],
      ["a relative worktree", { worktree_path: "synthetic/worktree" }],
      ["a C0 control in the worktree", { worktree_path: "/synthetic/\u001fx" }],
      ["DEL in the worktree", { worktree_path: "/synthetic/\u007fx" }],
      ["a C1 control in the worktree", { worktree_path: "/synthetic/\u0085x" }],
      ["a reason with a leading space", { reason: " reason" }],
      ["a tab in the reason", { reason: "re\tason" }],
      ["a C1 control in the reason", { reason: "re\u009fason" }],
      ["a reason with a leading no-break space", { reason: "\u00a0reason" }],
      ["a reason with a leading en quad", { reason: "\u2000reason" }],
      ["a reason with a trailing hair space", { reason: "reason\u200a" }],
      ["a reason with a trailing line separator", { reason: "reason\u2028" }],
      ["a reason with a trailing ideographic space", { reason: "reason\u3000" }],
      ["a reason with a leading byte-order mark", { reason: "\ufeffreason" }],
      ["an empty reason", { reason: "" }],
      ["a reason over 240 characters", { reason: "r".repeat(241) }],
      ["an installation token that is not a UUID", { holder_credential_id: AGENT_TOKEN }],
    ];
    // The insert guard runs before the CHECKs: every case below passes it (an active row above the floor) and fails one CHECK.
    for (const [index, [name, overrides]] of refused.entries()) {
      registration(database, `bad-${index}`, 5000 + index);
      expect(insert(database, active(`bad-${index}`, "installation_token", overrides)), name).toMatch(CHECK);
    }
    const operator: Array<[string, Row]> = [
      ["an operator with a credential", { holder_credential_id: INSTALLATION_TOKEN, holder_credential_generation: 1 }],
      ["an operator without an installation", { holder_installation_id: null }],
      ["an operator with an upper-case installation", { holder_installation_id: "B".repeat(64) }],
      ["an operator in an unknown mode", { holder_mode: "legacy" }],
      ["an operator without a policy generation", { holder_policy_generation: null }],
    ];
    for (const [index, [name, overrides]] of operator.entries()) {
      registration(database, `operator-${index}`, 5100 + index);
      expect(insert(database, active(`operator-${index}`, "operator_unix", overrides)), name).toMatch(CHECK);
    }
    // Each credential path keeps its verifier's grammar.
    const grammar: Array<[CoordinationSessionPath, string]> = [["anonymous_installation", "anonymous"], ["agent_token", INSTALLATION_TOKEN.toUpperCase()], ["provider_session", "p".repeat(513)]];
    for (const [index, [path, credential]] of grammar.entries()) {
      registration(database, `grammar-${index}`, 5200 + index);
      expect(insert(database, active(`grammar-${index}`, path, { holder_credential_id: credential })), path).toMatch(CHECK);
    }
    // An inactive slot keeps no instance or holder column: a release that keeps the reason passes the guard (revision + 1) and fails the CHECK.
    const keepsReason = `UPDATE registration_claim_slots SET revision=2,changed_at=?,${NULLS.split(",").filter(term => term !== "reason=NULL").join(",")} WHERE registration_id='reg-reason'`;
    expect(run(database, keepsReason, T0 + 5)).toMatch(CHECK);
    expect(stored(database, "reg-reason")).toMatchObject({ revision: 1, reason: "r".repeat(240) });
    // An inactive slot changes only by an acquisition, before any CHECK.
    expect(run(database, "UPDATE registration_claim_slots SET reason='kept' WHERE registration_id='reg-agent_token'")).toBe(M.empty);
    expect(claimSlotViolation(database)).toBeNull();
  });

  it("guards a slot: one row per registration, active inserts above the floor, exact transitions, no earlier write and no direct deletion", () => {
    const database = at();
    registration(database, "reg-a");
    const row = active("reg-a");
    // An inactive new row, and a revision at the floor, are refused.
    expect(insert(database, { ...row, ...Object.fromEntries([...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => [column, null])) })).toBe(M.insert);
    expect(insert(database, { ...row, revision: 0 })).toBe(M.reused);
    expect(insert(database, row)).toBe("accepted");
    const original = stored(database, "reg-a");
    for (const verb of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE", "REPLACE", "INSERT OR ROLLBACK", "INSERT OR FAIL"]) {
      expect(insert(database, { ...row, revision: 5, claim_id: uuid() }, verb), verb).toBe(M.insert);
    }
    expect(refusal(() => database.prepare(`${INSERT} ON CONFLICT(registration_id) DO UPDATE SET revision=9`).run({ ...row }))).toBe(M.insert);
    expect(stored(database, "reg-a")).toEqual(original);
    // While active: the instance, holder and revision never change, and nothing moves back.
    registration(database, "reg-b", 4101);
    const changes: Row = {
      registration_id: "reg-b", claim_id: uuid(), worktree_path: "/synthetic/other", reason: "other", acquired_at: T0 - 1, holder_session_id: uuid(),
      holder_session_generation: 2, holder_path: "installation_token", holder_credential_id: INSTALLATION_TOKEN, holder_credential_generation: 4,
    };
    for (const [column, value] of Object.entries(changes)) {
      const expected = column === "registration_id" ? M.registration : M.active;
      expect(run(database, `UPDATE registration_claim_slots SET ${column}=? WHERE registration_id='reg-a'`, value), column).toBe(expected);
    }
    expect(run(database, "UPDATE registration_claim_slots SET revision=2 WHERE registration_id='reg-a'")).toBe(M.active);
    expect(run(database, "UPDATE registration_claim_slots SET changed_at=?,renewed_at=? WHERE registration_id='reg-a'", T0 - 1, T0 - 1)).toBe(M.clock);
    expect(run(database, "UPDATE registration_claim_slots SET changed_at=?,renewed_at=?,expires_at=? WHERE registration_id='reg-a'", T0 + 10, T0 + 10, T0 + L.maximumTtl - 1)).toBe(M.active);
    expect(stored(database, "reg-a")).toEqual(original);
    // A renewal: renewal time, last write and expiry move forward together.
    expect(run(database, "UPDATE registration_claim_slots SET changed_at=?,renewed_at=?,expires_at=? WHERE registration_id='reg-a'", T0 + 10, T0 + 10, T0 + 10 + L.maximumTtl)).toBe("accepted");
    // Release: exactly revision + 1.
    expect(run(database, CLEAR, 1, T0 + 20, "reg-a")).toBe(M.revision);
    expect(run(database, CLEAR, 3, T0 + 20, "reg-a")).toBe(M.revision);
    expect(run(database, CLEAR, 2, T0 + 20, "reg-a")).toBe("accepted");
    // An inactive slot is not deleted directly either.
    expect(run(database, "DELETE FROM registration_claim_slots WHERE registration_id='reg-a'")).toBe(M.delete);
    expect(stored(database, "reg-a")).toMatchObject({ revision: 2, claim_id: null });
    // An empty slot changes only by an acquisition at revision + 1.
    expect(run(database, "UPDATE registration_claim_slots SET changed_at=? WHERE registration_id='reg-a'", T0 + 30)).toBe(M.empty);
    expect(run(database, "UPDATE registration_claim_slots SET revision=1 WHERE registration_id='reg-a'")).toBe(M.empty);
    const acquisition = active("reg-a", "operator_unix", { revision: 4, changed_at: T0 + 30, acquired_at: T0 + 30, renewed_at: T0 + 30, expires_at: T0 + 30 + L.minimumTtl });
    expect(refusal(() => database.prepare(ACTIVATE).run(acquisition))).toBe(M.revision);
    expect(refusal(() => database.prepare(ACTIVATE).run({ ...acquisition, revision: 3 }))).toBe("accepted");
    // A direct deletion, of an active or an inactive slot, is refused.
    expect(run(database, "DELETE FROM registration_claim_slots WHERE registration_id='reg-a'")).toBe(M.delete);
    expect(run(database, "DELETE FROM registration_claim_slots")).toBe(M.delete);
    expect(count(database)).toBe(1);
    expect(() => validateDatabase(database, 60)).not.toThrow();
  });

  it("never renews an elapsed claim, never leaves less than the shortest TTL at a write, and acquires at the write's time, at each boundary", () => {
    const database = at();
    registration(database, "reg-a"); registration(database, "reg-b", 4101);
    // reg-a: acquired at T0, expiring at E.
    const E = T0 + L.minimumTtl + 1000;
    expect(insert(database, active("reg-a", "agent_token", { expires_at: E }))).toBe("accepted");
    const renew = (time: number, expires: number) =>
      run(database, "UPDATE registration_claim_slots SET changed_at=?,renewed_at=?,expires_at=? WHERE registration_id='reg-a'", time, time, expires);
    /** The attempt is refused with `expected`, and the row is as before it. */
    const refused = (attempt: () => string, expected: RegExp | string) => {
      const kept = stored(database, "reg-a");
      const outcome = attempt();
      if (typeof expected === "string") expect(outcome).toBe(expected); else expect(outcome).toMatch(expected);
      expect(stored(database, "reg-a")).toEqual(kept);
    };
    // A renewal at or after the expiry instant: the claim already reads as its next version, so it is never extended.
    refused(() => renew(E, E + L.maximumTtl), M.elapsed);
    refused(() => renew(E + 1, E + 1 + L.maximumTtl), M.elapsed);
    // A renewal that keeps the expiry must leave at least the shortest TTL: one millisecond more and exactly the shortest are accepted, one less is refused.
    refused(() => renew(E - L.minimumTtl + 1, E), CHECK);
    expect(renew(E - L.minimumTtl - 1, E)).toBe("accepted");
    expect(renew(E - L.minimumTtl, E)).toBe("accepted");
    refused(() => renew(E - L.minimumTtl + 1, E), CHECK);
    // One millisecond before the expiry, a renewal with the shortest TTL from then is accepted.
    expect(renew(E - 1, E - 1 + L.minimumTtl)).toBe("accepted");
    expect(stored(database, "reg-a")).toMatchObject({ revision: 1, acquired_at: T0, changed_at: E - 1, renewed_at: E - 1, expires_at: E - 1 + L.minimumTtl });
    // An acquisition is at its write: a first insert and an activation, one millisecond on either side refused, equality accepted.
    for (const acquired of [T0 - 1, T0 + 1]) {
      expect(insert(database, active("reg-b", "agent_token", { acquired_at: acquired })), String(acquired)).toBe(M.acquired);
      expect(stored(database, "reg-b")).toBeUndefined();
    }
    expect(insert(database, active("reg-b"))).toBe("accepted");
    expect(run(database, CLEAR, 2, T0 + 10, "reg-b")).toBe("accepted");
    const activation = (acquired: number) => active("reg-b", "operator_unix", {
      revision: 3, changed_at: T0 + 20, acquired_at: acquired, renewed_at: T0 + 20, expires_at: T0 + 20 + L.minimumTtl,
    });
    for (const acquired of [T0 + 19, T0 + 21]) {
      const kept = stored(database, "reg-b");
      expect(refusal(() => database.prepare(ACTIVATE).run(activation(acquired))), String(acquired)).toBe(M.acquired);
      expect(stored(database, "reg-b")).toEqual(kept);
    }
    expect(refusal(() => database.prepare(ACTIVATE).run(activation(T0 + 20)))).toBe("accepted");
    expect(() => validateDatabase(database, 60)).not.toThrow();
  });

  it("refuses a claim ID another slot holds, by an insert or an activation and under every conflict clause, and removes no slot", () => {
    const database = at();
    registration(database, "reg-a"); registration(database, "reg-b", 4101);
    const held = active("reg-a");
    expect(insert(database, held)).toBe("accepted");
    const state = () => ({
      slots: database.prepare("SELECT * FROM registration_claim_slots ORDER BY registration_id").all(),
      floor: database.prepare("SELECT * FROM registration_claim_floor").all(),
      epoch: database.prepare("SELECT epoch FROM security_checkpoint").pluck().get(),
    });
    // A first slot of reg-b with reg-a's claim ID: REPLACE would otherwise delete reg-a's slot, and no delete trigger fires for it.
    let before = state();
    for (const verb of ["INSERT", "INSERT OR REPLACE", "REPLACE", "INSERT OR IGNORE", "INSERT OR FAIL", "INSERT OR ROLLBACK"]) {
      expect(insert(database, active("reg-b", "agent_token", { claim_id: held.claim_id }), verb), verb).toBe(M.claim);
      expect(state(), verb).toEqual(before);
    }
    // An inactive slot of reg-b activated with reg-a's claim ID.
    expect(insert(database, active("reg-b"))).toBe("accepted");
    expect(run(database, CLEAR, 2, T0 + 10, "reg-b")).toBe("accepted");
    before = state();
    const activation = active("reg-b", "agent_token", {
      revision: 3, changed_at: T0 + 20, acquired_at: T0 + 20, renewed_at: T0 + 20, expires_at: T0 + 20 + L.maximumTtl, claim_id: held.claim_id,
    });
    for (const verb of ["UPDATE", "UPDATE OR REPLACE", "UPDATE OR IGNORE", "UPDATE OR FAIL", "UPDATE OR ROLLBACK"]) {
      expect(refusal(() => database.prepare(ACTIVATE.replace("UPDATE", verb)).run(activation)), verb).toBe(M.claim);
      expect(state(), verb).toEqual(before);
    }
    // Another claim ID activates; reg-a's slot is untouched throughout.
    expect(refusal(() => database.prepare(ACTIVATE).run({ ...activation, claim_id: uuid() }))).toBe("accepted");
    expect(stored(database, "reg-a")).toEqual(before.slots[0]);
    expect(count(database)).toBe(2);
    expect(() => validateDatabase(database, 60)).not.toThrow();
  });

  it("gives a slot only to a registration ID in the operation contract's grammar, though projects keeps wider IDs", () => {
    const database = at();
    // Each has a real parent: projects itself does not check the grammar.
    const outside = ["reg a1", "-reg-a1", `r${"a".repeat(160)}`];
    for (const [index, id] of outside.entries()) {
      registration(database, id, 4600 + index);
      expect(insert(database, active(id)), id).toMatch(CHECK);
      expect(stored(database, id), id).toBeUndefined();
    }
    // The longest valid ID round-trips.
    const longest = `r${"a".repeat(159)}`;
    registration(database, longest, 4610);
    expect(insert(database, active(longest))).toBe("accepted");
    expect(stored(database, longest)).toMatchObject({ registration_id: longest, revision: 1 });
    expect(claimSlotViolation(database)).toBeNull();
    // Written with the checks ignored, each is found by validation.
    for (const id of outside) {
      const corrupt = at();
      registration(corrupt, id);
      corrupt.exec("PRAGMA ignore_check_constraints=ON");
      expect(insert(corrupt, active(id)), id).toBe("accepted");
      corrupt.exec("PRAGMA ignore_check_constraints=OFF");
      expect(claimSlotViolation(corrupt), id).toBe("claim slot shape");
      expect(refusal(() => validateDatabase(corrupt, 60)), id).not.toBe("accepted");
    }
  });

  // Predictions from reading SQLite's rules, confirmed only by a run: a REPLACE that deletes a parent fires its delete triggers only
  // with recursive_triggers on; its foreign key cascade runs either way and fires the slot's guards.
  it("refuses a REPLACE of a parent with a slot without recursive triggers, retires its slots with them, and rolls a removal back whole", () => {
    /** reg-a (active at 3), reg-b (active at 5), reg-c (no slot). */
    const world = () => {
      const database = at();
      registration(database, "reg-a"); registration(database, "reg-b", 4101); registration(database, "reg-c", 4102);
      expect(insert(database, active("reg-a", "agent_token", { revision: 3 }))).toBe("accepted");
      expect(insert(database, active("reg-b", "agent_token", { revision: 5 }))).toBe("accepted");
      return database;
    };
    const epoch = (database: Database.Database) => database.prepare("SELECT epoch FROM security_checkpoint").pluck().get();
    // recursive_triggers off (the default): no delete trigger marks the parent, so the cascade into its slot is refused and nothing changes.
    const off = world();
    const initial = exact(off);
    for (const verb of ["INSERT OR REPLACE", "REPLACE"]) {
      expect(refusal(() => registration(off, "reg-a", 4100, verb)), verb).toBe(M.delete);
      // One new row conflicting with two parents (reg-a's ID, reg-b's port).
      expect(refusal(() => registration(off, "reg-a", 4101, verb)), verb).toBe(M.delete);
      expect(exact(off), verb).toEqual(initial);
    }
    // recursive_triggers on: each replaced parent is marked, its slot deleted and retired, the mark cleared; the floor takes the maximum.
    const on = world();
    on.pragma("recursive_triggers=ON");
    const before = epoch(on);
    expect(refusal(() => registration(on, "reg-a", 4101, "INSERT OR REPLACE"))).toBe("accepted");
    expect(on.prepare("SELECT id,port FROM projects WHERE id IN ('reg-a','reg-b','reg-c') ORDER BY id").all()).toEqual([{ id: "reg-a", port: 4101 }, { id: "reg-c", port: 4102 }]);
    expect([count(on), floor(on), mark(on)]).toEqual([0, 6, null]);
    expect(epoch(on)).not.toBe(before);
    on.pragma("recursive_triggers=OFF");
    expect(() => validateDatabase(on, 60)).not.toThrow();
    // A successful removal of several parents, rolled back with its transaction, leaves the whole database as it was.
    const rolled = world();
    const whole = exact(rolled);
    expect(refusal(() => rolled.transaction(() => {
      expect(rolled.prepare("DELETE FROM projects WHERE id IN ('reg-a','reg-b','reg-c')").run().changes).toBe(3);
      expect([count(rolled), floor(rolled), mark(rolled)]).toEqual([0, 6, null]);
      throw new Error("fixture rollback");
    })())).toBe("fixture rollback");
    expect(exact(rolled)).toEqual(whole);
  });

  it("goes with its registration and raises the floor, so a registration ID used again never repeats a version", () => {
    const database = at();
    registration(database, "reg-a"); registration(database, "reg-b", 4101); registration(database, "reg-c", 4102);
    // reg-a: active at 3 (its elapsed version 4); reg-b: inactive at 6; reg-c: active at 1.
    expect(insert(database, active("reg-a", "agent_token", { revision: 3 }))).toBe("accepted");
    expect(insert(database, active("reg-b", "provider_session", { revision: 5 }))).toBe("accepted");
    expect(run(database, CLEAR, 6, T0 + 1, "reg-b")).toBe("accepted");
    expect(insert(database, active("reg-c"))).toBe("accepted");
    database.prepare("INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES('reg-a','claim.acquired','fixture','{}',?)").run(AT);
    expect(database.prepare("DELETE FROM projects WHERE id='reg-a'").run().changes).toBe(1);
    expect(stored(database, "reg-a")).toBeUndefined();
    expect(floor(database)).toBe(4);
    expect(database.prepare("SELECT count(*) FROM audit_events WHERE project_id='reg-a'").pluck().get()).toBe(0);
    expect(database.prepare("DELETE FROM projects WHERE id='reg-b'").run().changes).toBe(1);
    expect(floor(database)).toBe(7);
    // A lower deletion leaves the floor as it is.
    expect(database.prepare("DELETE FROM projects WHERE id='reg-c'").run().changes).toBe(1);
    expect(floor(database)).toBe(7);
    // Each removal cleared its mark.
    expect(mark(database)).toBeNull();
    // The same ID again: a new incarnation whose first slot must exceed the floor.
    registration(database, "reg-a");
    expect(insert(database, active("reg-a", "agent_token", { revision: 7 }))).toBe(M.reused);
    expect(insert(database, active("reg-a", "agent_token", { revision: 8 }))).toBe("accepted");
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(() => validateDatabase(database, 60)).not.toThrow();
    // The floor keeps one row and only advances.
    expect(run(database, "INSERT INTO registration_claim_floor(singleton,revision) VALUES(2,9)")).toBe(M.floorRow);
    expect(run(database, "INSERT OR REPLACE INTO registration_claim_floor(singleton,revision) VALUES(1,9)")).toBe(M.floorRow);
    expect(run(database, "DELETE FROM registration_claim_floor")).toBe(M.floorRow);
    for (const value of [7, 6, null]) expect(run(database, "UPDATE registration_claim_floor SET revision=?", value), String(value)).toBe(M.floor);
    expect(run(database, "UPDATE registration_claim_floor SET singleton=2")).toBe(M.floor);
    expect(run(database, "UPDATE registration_claim_floor SET revision=8")).toBe("accepted");
    expect(floor(database)).toBe(8);
    // The removal mark: set while absent or cleared while present, alone, as non-empty text.
    expect(run(database, "UPDATE registration_claim_floor SET removing='reg-a',revision=9")).toBe(M.floor);
    expect(run(database, "UPDATE registration_claim_floor SET removing=?", "")).toMatch(CHECK);
    expect(run(database, "UPDATE registration_claim_floor SET removing=X'6162'")).toMatch(CHECK);
    // A number is no exception: the column's TEXT affinity stores it as text before the CHECK runs, so it is a mark like any other.
    // The integer is an SQL literal: better-sqlite3 binds a JavaScript number as a REAL, which TEXT affinity would render '1.0'.
    expect(run(database, "UPDATE registration_claim_floor SET removing=1")).toBe("accepted");
    expect(database.prepare("SELECT typeof(removing) AS type,removing FROM registration_claim_floor").get()).toEqual({ type: "text", removing: "1" });
    expect(run(database, "UPDATE registration_claim_floor SET removing=NULL")).toBe("accepted");
    expect(mark(database)).toBeNull();
    expect(run(database, "UPDATE registration_claim_floor SET removing='reg-a'")).toBe("accepted");
    expect(run(database, "UPDATE registration_claim_floor SET removing='reg-b'")).toBe(M.floor);
    // A mark at rest is refused by validation, and it refuses the next removal of a registration with a slot.
    expect(refusal(() => validateDatabase(database, 60))).toBe(invariant("claim slot floor"));
    expect(run(database, "DELETE FROM projects WHERE id='reg-a'")).toBe(M.floor);
    expect(stored(database, "reg-a")).toMatchObject({ revision: 8 });
    expect(run(database, "UPDATE registration_claim_floor SET removing=NULL")).toBe("accepted");
    expect(() => validateDatabase(database, 60)).not.toThrow();
    expect(floor(database)).toBe(8);
  });

  it("lets `projects` be rebuilt (copy, drop, rename) with slots present, and keeps both guards once its triggers are back", () => {
    const database = at();
    registration(database, "reg-a"); registration(database, "reg-b", 4101); registration(database, "reg-c", 4102);
    // reg-a: active at 3 (elapsed version 4); reg-b: active at 5 (6); reg-c: no slot.
    expect(insert(database, active("reg-a", "agent_token", { revision: 3 }))).toBe("accepted");
    expect(insert(database, active("reg-b", "provider_session", { revision: 5 }))).toBe("accepted");
    const rows = (table: string, key: string) => database.prepare(`SELECT * FROM ${table} ORDER BY ${key}`).all();
    const before = { projects: rows("projects", "id"), slots: rows("registration_claim_slots", "registration_id") };
    // The rebuild of the older migration fixtures (verification-project-migration.test.ts), with foreign keys off as SQLite's procedure has it.
    const sql = database.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='projects'").pluck().get() as string;
    const indexes = database.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='projects' AND sql IS NOT NULL").pluck().all() as string[];
    database.pragma("foreign_keys=OFF");
    database.exec(sql.replace(/^CREATE TABLE "?\w+"?/, "CREATE TABLE projects_old"));
    expect(refusal(() => database.exec("INSERT INTO projects_old SELECT * FROM projects; DROP TABLE projects; ALTER TABLE projects_old RENAME TO projects;"))).toBe("accepted");
    for (const index of indexes) database.exec(index);
    database.pragma("foreign_keys=ON");
    expect({ projects: rows("projects", "id"), slots: rows("registration_claim_slots", "registration_id") }).toEqual(before);
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // The table's triggers went with it, step 51's and the two removal triggers; recognition refuses the database until they are back.
    const missing = schemaTriggersAt(60).filter(trigger => !triggers(database).has(trigger.name));
    expect(missing.filter(trigger => trigger.step === 60).map(trigger => trigger.name)).toEqual(["registration_claim_slots_removing", "registration_claim_slots_removed"]);
    expect(refusal(() => inspectSchema(database))).toMatch(RECOGNITION);
    for (const trigger of missing) database.exec(trigger.sql);
    expect(inspectSchema(database)).toEqual({ version: 60, fresh: false });
    // A direct deletion is still refused; one statement removing several registrations marks each in turn
    // (SQLite deletes row by row, the cascade included), takes their slots and raises the floor.
    expect(run(database, "DELETE FROM registration_claim_slots WHERE registration_id='reg-a'")).toBe(M.delete);
    expect(database.prepare("DELETE FROM projects WHERE id IN ('reg-a','reg-b','reg-c')").run().changes).toBe(3);
    expect(count(database)).toBe(0);
    expect(floor(database)).toBe(6);
    expect(mark(database)).toBeNull();
    expect(() => validateDatabase(database, 60)).not.toThrow();
  });

  it("is fenced: every insert, update and deletion of a slot or the floor calls the transaction's epoch, and fails without it", () => {
    let calls = 0, allow = true, failAt = 0;
    const observed: unknown[] = [];
    const database = new Database(":memory:");
    database.function("worktree_security_pending", () => 0);
    database.function("worktree_security_epoch", (epoch: unknown) => {
      calls++; observed.push(epoch);
      if (!allow || calls === failAt) throw new Error("no fence owner");
      return randomBytes(32).toString("hex");
    });
    at(60, database);
    registration(database, "reg-a");
    const row = active("reg-a");
    const epoch = () => database.prepare("SELECT epoch FROM security_checkpoint").pluck().get();
    calls = 0; const first = epoch(); insert(database, row); expect(calls).toBe(1); expect(epoch()).not.toBe(first);
    calls = 0; database.prepare(CLEAR).run(2, T0 + 1, "reg-a"); expect(calls).toBe(1);
    calls = 0; database.prepare("UPDATE registration_claim_floor SET revision=1").run(); expect(calls).toBe(1);
    // Removing a registration with a slot calls it four times more than one without: the floor's mark,
    // the slot's deletion, the floor's advance and the mark's clearing.
    registration(database, "reg-x", 4109);
    calls = 0; database.prepare("DELETE FROM projects WHERE id='reg-x'").run(); const baseline = calls;
    calls = 0; database.prepare("DELETE FROM projects WHERE id='reg-a'").run(); expect(calls).toBe(baseline + 4);
    expect(floor(database)).toBe(3);
    for (const value of observed) expect(value).toMatch(/^[0-9a-f]{64}$/);
    // A statement that changes no row does not advance the fence.
    calls = 0; database.prepare("UPDATE registration_claim_slots SET revision=revision+1 WHERE claim_id IS NOT NULL").run(); expect(calls).toBe(0);
    registration(database, "reg-b", 4101); registration(database, "reg-c", 4102);
    expect(insert(database, active("reg-b", "agent_token", { revision: 4 }))).toBe("accepted");
    allow = false;
    const before = epoch();
    expect(insert(database, active("reg-c", "agent_token", { revision: 4 }))).toMatch(/no fence owner/);
    expect(run(database, CLEAR, 5, T0 + 1, "reg-b")).toMatch(/no fence owner/);
    expect(run(database, "UPDATE registration_claim_floor SET revision=9")).toMatch(/no fence owner/);
    expect(epoch()).toBe(before);
    expect(database.prepare("SELECT registration_id,revision FROM registration_claim_slots").all()).toEqual([{ registration_id: "reg-b", revision: 4 }]);
    // A fence failure at any one of a parent removal's calls (the parent's, the mark, the slot's deletion, the floor's advance,
    // the clearing) rolls the whole removal back: parent, slot, floor, mark and epoch are exactly as before.
    allow = true;
    const whole = exact(database);
    for (let call = 1; call <= baseline + 4; call++) {
      failAt = call; calls = 0;
      expect(run(database, "DELETE FROM projects WHERE id='reg-b'"), String(call)).toMatch(/no fence owner/);
      expect(exact(database), String(call)).toEqual(whole);
    }
    failAt = 0; calls = 0;
    expect(database.prepare("DELETE FROM projects WHERE id='reg-b'").run().changes).toBe(1);
    expect(calls).toBe(baseline + 4);
    expect([count(database), floor(database), mark(database)]).toEqual([0, 5, null]);
  });

  it("rolls back a step interrupted by its schema transaction, and a slot write with its transaction", () => {
    const database = at(59);
    const objects = () => database.prepare("SELECT type,name FROM sqlite_master WHERE name LIKE '%registration_claim%' ORDER BY name").all();
    expect(() => initializeSchema(database, false, () => { throw new Error("fixture structure fault"); }, { target: 60 })).toThrow("fixture structure fault");
    expect(inspectSchema(database)).toEqual({ version: 59, fresh: false });
    expect(objects()).toEqual([]);
    expect(database.prepare("SELECT 1 FROM schema_migrations WHERE version=60").get()).toBeUndefined();
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(59).map(trigger => [trigger.name, trigger.sql])));
    initializeSchema(database, false, current => { inspectSchema(current, 60); }, { target: 60 });
    expect(inspectSchema(database)).toEqual({ version: 60, fresh: false });
    registration(database, "reg-a");
    const epoch = database.prepare("SELECT epoch FROM security_checkpoint").pluck().get();
    expect(refusal(() => database.transaction(() => {
      expect(insert(database, active("reg-a"))).toBe("accepted");
      expect(count(database)).toBe(1);
      throw new Error("fixture write fault");
    })())).toBe("fixture write fault");
    expect(count(database)).toBe(0);
    expect(database.prepare("SELECT epoch FROM security_checkpoint").pluck().get()).toBe(epoch);
  });

  describe("in the quarantine of auth fence resume and the upgrade's release of running work", () => {
    const quarantine = (database: Database.Database, target = 60, acts?: (database: Database.Database) => void) =>
      initializeSchema(database, false, current => { inspectSchema(current, target); }, { target, acts: current => { quarantineAuthority(current, RECEIPT, "token", target); acts?.(current); } });
    /**
     * A live slot (reg-live, revision 1), an elapsed one (reg-elapsed, revision 3) and an empty one (reg-empty, revision 2).
     * The quarantine and the act read the wall clock themselves, so the live slot is written at the wall clock and the
     * assertions only order times against it (a release never moves `changed_at` back), never compare them exactly.
     */
    const slots = (database: Database.Database) => {
      registration(database, "reg-live"); registration(database, "reg-elapsed", 4101); registration(database, "reg-empty", 4102);
      const now = Date.now();
      expect(insert(database, active("reg-live", "operator_unix", { changed_at: now, acquired_at: now, renewed_at: now, expires_at: now + L.maximumTtl }))).toBe("accepted");
      expect(insert(database, active("reg-elapsed", "provider_session", { revision: 3 }))).toBe("accepted");
      expect(insert(database, active("reg-empty", "agent_token"))).toBe("accepted");
      database.prepare(CLEAR).run(2, T0 + 1, "reg-empty");
    };
    const empty = Object.fromEntries([...CLAIM_INSTANCE_COLUMNS, ...CLAIM_HOLDER_COLUMNS].map(column => [column, null]));

    it("releases every active slot at its elapsed version in the quarantine's one transaction, keeps empty slots, and rolls back with it", () => {
      const database = at();
      slots(database);
      const live = stored(database, "reg-live")!;
      expect(() => quarantine(database, 60, current => {
        expect(current.prepare("SELECT count(*) FROM registration_claim_slots WHERE claim_id IS NOT NULL").pluck().get()).toBe(0);
        throw new Error("fixture quarantine fault");
      })).toThrow("fixture quarantine fault");
      expect(stored(database, "reg-live")).toEqual(live);
      const started = Date.now();
      quarantine(database);
      const after = (id: string) => stored(database, id)!;
      expect(after("reg-live")).toEqual({ registration_id: "reg-live", revision: 2, changed_at: expect.any(Number), ...empty });
      expect(after("reg-live").changed_at as number).toBeGreaterThanOrEqual(live.changed_at as number);
      expect(after("reg-elapsed")).toEqual({ registration_id: "reg-elapsed", revision: 4, changed_at: expect.any(Number), ...empty });
      expect(after("reg-elapsed").changed_at as number).toBeGreaterThanOrEqual(started);
      expect(after("reg-empty")).toEqual({ registration_id: "reg-empty", revision: 2, changed_at: T0 + 1, ...empty });
      expect(floor(database)).toBe(0);
      expect(inspectSchema(database)).toEqual({ version: 60, fresh: false });
      expect(() => validateDatabase(database, 60)).not.toThrow();
      // A direct call releases nothing more, and a quarantine at 59 knows no slot table.
      expect(releaseClaimSlots(database, Date.now())).toBe(0);
      expect(() => releaseClaimSlots(database, -1)).toThrow(TypeError);
      const at59 = at(59);
      quarantine(at59, 59);
      expect(inspectSchema(at59)).toEqual({ version: 59, fresh: false });
      expect(at59.prepare("SELECT 1 FROM sqlite_master WHERE name='registration_claim_slots'").get()).toBeUndefined();
    });

    it("counts the slots in the upgrade's review from target 60 only, states the release, and leaves no active slot after the act", () => {
      const database = at();
      slots(database);
      const review = proposeAuthority(database, { schemaVersion: 60, source: 60, target: 60 }, {}, null, true).review;
      expect(review.claimSlots).toEqual({ active: 2, empty: 1, releases: 2 });
      expect(describeAuthority([{ kind: RELEASE_RUNNING_WORK, payload: RESET_PAYLOADS[RELEASE_RUNNING_WORK] }], review, 60))
        .toContain("Claim slots: 2 active claim(s) released (1 slot(s) already empty); every released slot advances its version, so no earlier claim is live afterwards.");
      // At a target below 60 there is no count and no line.
      const below = proposeAuthority(database, { schemaVersion: 60, source: 60, target: 59 }, {}, null, true).review;
      expect(Object.hasOwn(below, "claimSlots")).toBe(false);
      expect(describeAuthority([{ kind: RELEASE_RUNNING_WORK, payload: RESET_PAYLOADS[RELEASE_RUNNING_WORK] }], below, 59).some(line => line.startsWith("Claim slots"))).toBe(false);
      // At a released source the table does not exist yet: zero counts, the same as the fresh table inside the transaction.
      const source = schemaAt49(unmanagedFixtureDatabase(":memory:"));
      databases.push(source);
      expect(proposeAuthority(source, { schemaVersion: 49, source: 49, target: 60 }, {}, null, true).review.claimSlots).toEqual({ active: 0, empty: 0, releases: 0 });
      // The act releases both active slots and checks that none stays active.
      const kind = AUTHORITY_ACT_DOMAIN.kinds.find(entry => entry.kind === RELEASE_RUNNING_WORK)!;
      kind.execute(database, RESET_PAYLOADS[RELEASE_RUNNING_WORK], { source: 60, target: 60, planHash: "0".repeat(64), receipt: RECEIPT, at: new Date().toISOString() });
      expect(database.prepare("SELECT registration_id,revision FROM registration_claim_slots WHERE claim_id IS NULL ORDER BY registration_id").all())
        .toEqual([{ registration_id: "reg-elapsed", revision: 4 }, { registration_id: "reg-empty", revision: 2 }, { registration_id: "reg-live", revision: 2 }]);
      expect(() => validateDatabase(database, 60)).not.toThrow();
    });
  });

  it("refuses in validation a slot outside its shape, a text the queries cannot read back, and a missing or duplicated floor", () => {
    const corruptions: Array<[string, string]> = [
      ["an inactive slot with a holder", "UPDATE registration_claim_slots SET claim_id=NULL,worktree_path=NULL,acquired_at=NULL,renewed_at=NULL,expires_at=NULL"],
      ["an expiry past the longest TTL", `UPDATE registration_claim_slots SET expires_at=renewed_at+${L.maximumTtl + 1}`],
      ["an expiry at the acquisition", "UPDATE registration_claim_slots SET expires_at=acquired_at"],
      // Only acquired_at <= renewed_at: the renewal stays the last write and keeps the shortest TTL.
      ["an acquisition after the renewal", "UPDATE registration_claim_slots SET acquired_at=renewed_at+1"],
      // Only the time bound, on an inactive row.
      ["a last write past the domain's end", `UPDATE registration_claim_slots SET revision=2,changed_at=${CLAIM_SLOT_MAX_INSTANT + 1},${NULLS}`],
      ["an unknown holder path", "UPDATE registration_claim_slots SET holder_path='worker_token'"],
      ["an operator fact on a credential holder", "UPDATE registration_claim_slots SET holder_mode='open'"],
      ["a real revision", "UPDATE registration_claim_slots SET revision=1.5"],
      ["revision 0", "UPDATE registration_claim_slots SET revision=0"],
      ["a blob claim ID", "UPDATE registration_claim_slots SET claim_id=CAST(claim_id AS BLOB)"],
      ["a NUL in the reason", "UPDATE registration_claim_slots SET reason=CAST(X'610062' AS TEXT)"],
    ];
    for (const [name, sql] of corruptions) {
      const database = at();
      registration(database, "reg-a");
      insert(database, active("reg-a"));
      database.exec(`DROP TRIGGER registration_claim_slots_update; PRAGMA ignore_check_constraints=ON; ${sql}; PRAGMA ignore_check_constraints=OFF`);
      expect(claimSlotViolation(database), name).toBe("claim slot shape");
      // A row against its CHECKs may already fail the integrity check, which runs first.
      expect(refusal(() => validateDatabase(database, 60)), name).not.toBe("accepted");
    }
    // Texts the CHECK admits (code points and bytes) that the queries cannot read back (UTF-16 units, well-formed UTF-8).
    const astral = "\u{1F600}";
    const readable: Array<[string, Row, Row]> = [
      ["a worktree of '/' and 1023 or 1024 astral characters", { worktree_path: `/${astral.repeat(1023)}` }, { worktree_path: `/${astral.repeat(1024)}` }],
      ["a reason of 120 or 121 astral characters", { reason: astral.repeat(120) }, { reason: astral.repeat(121) }],
      ["a provider session ID of 256 or 257 astral characters", { holder_path: "provider_session", holder_credential_id: astral.repeat(256) }, { holder_path: "provider_session", holder_credential_id: astral.repeat(257) }],
    ];
    for (const [name, valid, invalid] of readable) {
      const database = at();
      registration(database, "reg-a");
      expect(insert(database, active("reg-a", "agent_token", valid)), name).toBe("accepted");
      expect(claimSlotViolation(database), name).toBeNull();
      registration(database, "reg-b", 4101);
      expect(insert(database, active("reg-b", "agent_token", invalid)), name).toBe("accepted");
      expect(claimSlotViolation(database), name).toBe("claim slot shape");
      expect(refusal(() => validateDatabase(database, 60)), name).toBe(invariant("claim slot shape"));
    }
    const malformedUtf8 = at();
    registration(malformedUtf8, "reg-a");
    insert(malformedUtf8, active("reg-a"));
    malformedUtf8.exec("DROP TRIGGER registration_claim_slots_update; PRAGMA ignore_check_constraints=ON; UPDATE registration_claim_slots SET worktree_path=CAST(X'2FFF' AS TEXT); PRAGMA ignore_check_constraints=OFF");
    expect(claimSlotViolation(malformedUtf8)).toBe("claim slot shape");
    // The floor: missing, or a second row.
    for (const sql of ["DROP TRIGGER registration_claim_floor_delete; DELETE FROM registration_claim_floor",
      "DROP TRIGGER registration_claim_floor_insert; INSERT INTO registration_claim_floor(singleton,revision) VALUES(2,0)"]) {
      const database = at();
      database.exec(`PRAGMA ignore_check_constraints=ON; ${sql}; PRAGMA ignore_check_constraints=OFF`);
      expect(claimSlotViolation(database), sql).toBe("claim slot floor");
      expect(refusal(() => validateDatabase(database, 60)), sql).not.toBe("accepted");
    }
    // Below 60 the rules do not apply.
    const corrupt = at();
    registration(corrupt, "reg-a");
    expect(insert(corrupt, active("reg-a", "agent_token", { worktree_path: `/${astral.repeat(1024)}` }))).toBe("accepted");
    expect(() => validateDatabase(corrupt, 59)).not.toThrow();
  });

  it("refuses a missing, altered or extra trigger, a missing or extra index, an altered table, a mis-recorded step and the tables below 60", () => {
    const tampered = (change: (database: Database.Database) => void) => { const database = at(); change(database); return refusal(() => inspectSchema(database)); };
    for (const trigger of [...claimSlotFenceTriggers, ...claimSlotTriggers]) {
      expect(tampered(database => database.exec(`DROP TRIGGER ${trigger.name}`)), trigger.name).toMatch(RECOGNITION);
      expect(tampered(database => database.exec(`DROP TRIGGER ${trigger.name}; ${trigger.sql.replace(" BEGIN ", " BEGIN SELECT 1; ")}`)), `${trigger.name} altered`).toMatch(RECOGNITION);
    }
    expect(tampered(database => database.exec("CREATE TRIGGER registration_claim_slots_extra BEFORE DELETE ON registration_claim_slots BEGIN SELECT 1; END"))).toMatch(RECOGNITION);
    expect(tampered(database => database.exec("CREATE INDEX registration_claim_slots_holder ON registration_claim_slots(holder_session_id)"))).toMatch(RECOGNITION);
    for (const index of ["registration_claim_slots_claim", "registration_claim_slots_expiry"]) {
      expect(tampered(database => database.exec(`DROP INDEX ${index}`)), index).toMatch(RECOGNITION);
    }
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET checksum=? WHERE version=60").run("0".repeat(64)))).toMatch(/migration checksum or name/);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET name='other' WHERE version=60").run())).toMatch(/migration checksum or name/);
    // The slot table with one CHECK loosened, its triggers recreated as the step has them.
    expect(tampered(database => {
      const sql = database.prepare("SELECT sql FROM sqlite_master WHERE name='registration_claim_slots'").pluck().get() as string;
      const indexes = database.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='registration_claim_slots' AND sql IS NOT NULL").pluck().all() as string[];
      for (const trigger of [...claimSlotFenceTriggers, ...claimSlotTriggers]) database.exec(`DROP TRIGGER ${trigger.name}`);
      database.exec(`DROP TABLE registration_claim_slots; ${sql.replace(`expires_at<=renewed_at+${L.maximumTtl}`, `expires_at<=renewed_at+${L.maximumTtl + 1}`)}`);
      for (const index of indexes) database.exec(index);
      for (const trigger of [...claimSlotFenceTriggers, ...claimSlotTriggers]) database.exec(trigger.sql);
    })).toMatch(RECOGNITION);
    // The tables without the recorded step, at 59: they precede their migration.
    expect(tampered(database => database.exec("DELETE FROM schema_migrations WHERE version=60"))).toMatch(RECOGNITION);
    // A step-60 database at ceiling 59 is an unknown newer schema; a 59 database is recognised at both.
    expect(refusal(() => inspectSchema(at(), 59))).toMatch(RECOGNITION);
    expect(inspectSchema(at(59), 59)).toEqual({ version: 59, fresh: false });
    expect(inspectSchema(at(59))).toEqual({ version: 59, fresh: false });
  });

  it("is rewound by the synthetic fixture to a database recognised at 59 and migrates again to an empty table and floor", () => {
    const database = at();
    registration(database, "reg-a");
    insert(database, active("reg-a"));
    database.prepare("UPDATE registration_claim_floor SET revision=5").run();
    rewindClaimSlots(database);
    rewindClaimSlots(database);
    expect(inspectSchema(database, 59)).toEqual({ version: 59, fresh: false });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(59).map(trigger => [trigger.name, trigger.sql])));
    expect(database.prepare("SELECT count(*) FROM projects WHERE id='reg-a'").pluck().get()).toBe(1);
    applyStep(database);
    expect(inspectSchema(database)).toEqual({ version: 60, fresh: false });
    expect(count(database)).toBe(0);
    expect(floor(database)).toBe(0);
    expect(() => validateDatabase(database, 60)).not.toThrow();
  });
});
