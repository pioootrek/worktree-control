import { createHash, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import {
  ANONYMOUS_INSTALLATION_CREDENTIAL_ID, applyCoordinationSessionMigration, clearCoordinationSessions, COORDINATION_SESSION_BINDINGS, COORDINATION_SESSION_CAPACITY,
  COORDINATION_SESSION_COLUMNS, COORDINATION_SESSION_GUARD_MESSAGES, COORDINATION_SESSION_ID_PATTERN, COORDINATION_SESSION_IMMUTABLE_COLUMNS, COORDINATION_SESSION_LIMITS,
  COORDINATION_SESSION_MAX_TIME, COORDINATION_SESSION_SECURITY_TABLES, COORDINATION_SESSION_VERSION, coordinationSessionChecksum, coordinationSessionFenceTriggers,
  coordinationSessionMigration, coordinationSessionTriggers, coordinationSessionViolation, CREDENTIAL_ID_BYTES, PROVIDER_SESSION_ID_LIMIT, type CoordinationSessionPath,
} from "./coordination-session-migration";
import { validateDatabase } from "./database-validation";
import { SUPPORTED_SCHEMA_VERSION, schemaTarget } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { quarantineAuthority } from "./security-maintenance";
import { schemaTriggersAt, securityTriggersAt, SECURITY_COVERAGE, STEP_TRIGGERS } from "./security-coverage";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { exact } from "./fixtures/exact-rows";
import { schemaAt49 } from "./fixtures/released-schema";
import { rewindCoordinationSessions } from "./fixtures/schema-rewind";

/**
 * Step 59 (D1c-1): the bounded store of coordination sessions. The step's
 * metadata and coverage, the fresh structure, the shape every binding and
 * deadline must keep (with boundary controls on both sides of every rule), the
 * guards against every direct writer, the fence on the table, the quarantine's
 * deletion, validation, recognition, interruption and the synthetic rewind.
 * The session queries' own reads and writes are tested with them.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const RECOGNITION = /Unsupported or unrecognized database schema/;
const M = COORDINATION_SESSION_GUARD_MESSAGES;
const L = COORDINATION_SESSION_LIMITS;
const invariant = (rule: string) => `SQLite application invariant failed (${rule}); startup stopped.`;
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const run = (database: Database.Database, sql: string, ...parameters: unknown[]) => refusal(() => database.prepare(sql).run(...parameters));
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>)
  .map(row => [row.name, row.sql]));
const count = (database: Database.Database) => database.prepare("SELECT count(*) FROM coordination_sessions").pluck().get() as number;

/** A database at `target` (default: step 59), with stand-ins for the fence's functions so covered rows can be written outside an owner. */
const at = (target: number = COORDINATION_SESSION_VERSION, database = unmanagedFixtureDatabase(":memory:")) => {
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
};
/** Applies step 59 directly in the ordered schema transaction (foreign keys off), as initializeSchema does. */
const applyStep = (database: Database.Database) => {
  database.pragma("foreign_keys=OFF");
  try { database.transaction(() => applyCoordinationSessionMigration(database)).immediate(); } finally { database.pragma("foreign_keys=ON"); }
};

const T0 = 1_766_000_000_000;
let sequence = 0;
/**
 * A fresh canonical session ID: a lower-case v4 UUID whose fixed prefix is a
 * letter, so its upper-case form always differs from it.
 */
const sessionId = () => `a0000000-0000-4000-8000-${(++sequence).toString(16).padStart(12, "0")}`;
/** The fixture token IDs start with lower-case hex letters, so their upper-case forms differ; the installation token is a v4 UUID. */
const INSTALLATION_TOKEN = "abcdef12-3456-4789-8abc-def012345678";
const AGENT_TOKEN = "abcdef0123456789-0123456789abcdef-01";
type Row = Record<string, unknown>;
/** A valid unused row of `path`, with its first accepted mode and listener. */
const DEFAULTS: Readonly<Record<CoordinationSessionPath, Row>> = {
  anonymous_installation: { mode: "open", listener: "api", actor_kind: "installation", account_id: null, credential_id: ANONYMOUS_INSTALLATION_CREDENTIAL_ID, credential_generation: 0 },
  installation_token: { mode: "token", listener: "api", actor_kind: "installation", account_id: null, credential_id: INSTALLATION_TOKEN, credential_generation: 1 },
  provider_session: { mode: "better-auth", listener: "api", actor_kind: "human", account_id: "alice", credential_id: "provider-session-1", credential_generation: 2 },
  agent_token: { mode: "better-auth", listener: "mcp", actor_kind: "agent", account_id: "agent-1", credential_id: AGENT_TOKEN, credential_generation: 3 },
  operator_unix: { mode: "open", listener: "unix", actor_kind: "operator", account_id: null, credential_id: null, credential_generation: null },
};
const PATHS = COORDINATION_SESSION_BINDINGS.map(binding => binding.path);
const session = (path: CoordinationSessionPath = "agent_token", overrides: Row = {}): Row => ({
  id: sessionId(), generation: 1, verifier: "a".repeat(64), installation_id: "b".repeat(64), policy_generation: 0, path, ...DEFAULTS[path],
  created_at: T0, first_used_at: null, last_activity_at: null, expires_at: T0 + L.firstUse, closed_at: null, retain_until: null, ...overrides,
});
const INSERT = `INSERT INTO coordination_sessions(${COORDINATION_SESSION_COLUMNS.join(",")}) VALUES(${COORDINATION_SESSION_COLUMNS.map(column => `@${column}`).join(",")})`;
const insert = (database: Database.Database, row: Row, verb = "INSERT") => refusal(() => database.prepare(INSERT.replace("INSERT", verb)).run(row));
/** A used row: first use at creation, last activity a little later, an expiry inside the lifetime. */
const used = (path: CoordinationSessionPath = "agent_token", overrides: Row = {}) =>
  session(path, { first_used_at: T0, last_activity_at: T0 + 10, expires_at: T0 + 3_600_000, ...overrides });
const CHECK = /CHECK constraint failed/;

describe("schema step 59: coordination sessions", () => {
  it("is an explicit target below the supported 60, with its name, checksum, structural step and limits", () => {
    expect(COORDINATION_SESSION_VERSION).toBe(59);
    // Step 60 is the supported version; it is pinned in registration-claim-slot-migration.test.ts.
    expect(SUPPORTED_SCHEMA_VERSION).toBe(60);
    expect(schemaTarget(59)).toBe(59);
    expect(upgradeTarget(59)).toBe(59);
    expect(() => schemaTarget(61)).toThrow("Unsupported schema target.");
    expect(coordinationSessionMigration.name).toBe("coordination-sessions");
    expect(coordinationSessionChecksum).toBe(createHash("sha256").update(`59\0coordination-sessions\0${coordinationSessionMigration.sql}`).digest("hex"));
    expect(structuralSteps(58, 59)).toEqual([{ version: 59, name: coordinationSessionMigration.name, checksum: coordinationSessionChecksum }]);
    expect(structuralSteps(49, 59).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58, 59]);
    expect(COORDINATION_SESSION_CAPACITY).toBe(512);
    expect(L).toEqual({ firstUse: 120_000, lifetime: 28_800_000, closeRetention: 120_000 });
    expect(Object.isFrozen(L)).toBe(true);
    expect(COORDINATION_SESSION_MAX_TIME + L.lifetime).toBe(Number.MAX_SAFE_INTEGER);
    expect(PROVIDER_SESSION_ID_LIMIT).toBe(512);
    expect(CREDENTIAL_ID_BYTES).toBe(1536);
    expect(ANONYMOUS_INSTALLATION_CREDENTIAL_ID).toBe("anonymous-installation");
    expect(Object.isFrozen(COORDINATION_SESSION_BINDINGS)).toBe(true);
    expect(Object.isFrozen(M)).toBe(true);
    const canonicalId = sessionId();
    expect(COORDINATION_SESSION_ID_PATTERN.test(canonicalId)).toBe(true);
    expect(canonicalId.toUpperCase()).not.toBe(canonicalId);
    expect(COORDINATION_SESSION_ID_PATTERN.test(canonicalId.toUpperCase())).toBe(false);
    // The fixture IDs are lower-case v4 UUIDs (and an agent token ID) whose upper-case forms differ.
    for (const id of [canonicalId, INSTALLATION_TOKEN]) expect(id, id).toMatch(/^[a-f][0-9a-f]{7}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(AGENT_TOKEN).toMatch(/^[a-f][0-9a-f-]{35}$/);
    for (const id of [INSTALLATION_TOKEN, AGENT_TOKEN]) expect(id.toUpperCase(), id).not.toBe(id);
    expect(COORDINATION_SESSION_IMMUTABLE_COLUMNS.every(column => COORDINATION_SESSION_COLUMNS.includes(column))).toBe(true);
  });

  it("fences its table from the start, adds its guards as the step's own and changes no trigger below 59", () => {
    expect(COORDINATION_SESSION_SECURITY_TABLES).toEqual(["coordination_sessions"]);
    expect(SECURITY_COVERAGE.find(step => step.version === 59)).toEqual({ version: 59, tables: COORDINATION_SESSION_SECURITY_TABLES, triggers: coordinationSessionFenceTriggers });
    expect(STEP_TRIGGERS.find(step => step.version === 59)).toEqual({ version: 59, triggers: coordinationSessionTriggers });
    expect(coordinationSessionFenceTriggers.map(trigger => trigger.name)).toEqual(["security_coordination_sessions_insert", "security_coordination_sessions_update", "security_coordination_sessions_delete"]);
    expect(coordinationSessionTriggers.map(trigger => trigger.name)).toEqual(["coordination_sessions_insert", "coordination_sessions_update"]);
    expect(securityTriggersAt(59)).toEqual([...securityTriggersAt(58), ...coordinationSessionFenceTriggers]);
    const at59 = schemaTriggersAt(59);
    expect(at59.filter(trigger => trigger.step === 59)).toEqual([...coordinationSessionFenceTriggers, ...coordinationSessionTriggers].map(trigger => ({ ...trigger, step: 59 })));
    expect(at59.filter(trigger => trigger.step !== 59)).toEqual(schemaTriggersAt(58));
    const names = new Set([...coordinationSessionFenceTriggers, ...coordinationSessionTriggers].map(trigger => trigger.name));
    for (const version of [49, 50, 51, 52, 53, 54, 55, 56, 57, 58]) expect(schemaTriggersAt(version).some(trigger => names.has(trigger.name)), String(version)).toBe(false);
    // The text: the table, then the fence triggers and the step's own, in order; no row but the step's entry.
    expect(coordinationSessionMigration.sql.startsWith("CREATE TABLE coordination_sessions (")).toBe(true);
    expect(coordinationSessionMigration.sql).toContain(`) WITHOUT ROWID;\n${coordinationSessionFenceTriggers[0].sql};`);
    expect(coordinationSessionMigration.sql).toContain(`${coordinationSessionFenceTriggers.at(-1)!.sql};\n${coordinationSessionTriggers[0].sql};`);
    expect(coordinationSessionMigration.sql.endsWith(`${coordinationSessionTriggers.at(-1)!.sql};`)).toBe(true);
    expect(coordinationSessionMigration.sql.split(";\n").every(statement => statement.startsWith("CREATE "))).toBe(true);
    expect(coordinationSessionMigration.sql).not.toMatch(/REFERENCES/i);
  });

  it("gives a fresh installation the exact empty table without rowid or foreign keys, and the effective triggers", () => {
    const database = at();
    expect(inspectSchema(database)).toEqual({ version: 59, fresh: false });
    expect(count(database)).toBe(0);
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=59").get()).toEqual({ name: coordinationSessionMigration.name, checksum: coordinationSessionChecksum });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(59).map(trigger => [trigger.name, trigger.sql])));
    expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").get()).toEqual({ state: "complete", plan_hash: null });
    const columns = database.prepare("PRAGMA table_info(coordination_sessions)").all() as Array<{ name: string; type: string; notnull: number; pk: number; dflt_value: unknown }>;
    expect(columns.map(column => column.name)).toEqual([...COORDINATION_SESSION_COLUMNS]);
    expect(columns.map(column => [column.name, column.type, column.notnull, column.pk, column.dflt_value])).toEqual([
      ["id", "TEXT", 1, 1, null], ["generation", "INTEGER", 1, 0, null], ["verifier", "TEXT", 1, 0, null], ["installation_id", "TEXT", 1, 0, null],
      ["mode", "TEXT", 1, 0, null], ["policy_generation", "INTEGER", 1, 0, null], ["listener", "TEXT", 1, 0, null], ["actor_kind", "TEXT", 1, 0, null],
      ["account_id", "TEXT", 0, 0, null], ["path", "TEXT", 1, 0, null], ["credential_id", "TEXT", 0, 0, null], ["credential_generation", "INTEGER", 0, 0, null],
      ["created_at", "INTEGER", 1, 0, null], ["first_used_at", "INTEGER", 0, 0, null], ["last_activity_at", "INTEGER", 0, 0, null], ["expires_at", "INTEGER", 1, 0, null],
      ["closed_at", "INTEGER", 0, 0, null], ["retain_until", "INTEGER", 0, 0, null],
    ]);
    const sql = database.prepare("SELECT sql FROM sqlite_master WHERE name='coordination_sessions'").pluck().get() as string;
    expect(sql.endsWith(") WITHOUT ROWID")).toBe(true);
    expect(run(database, "SELECT rowid FROM coordination_sessions")).toMatch(/no such column: rowid/);
    // No index but the key, and no foreign key either way.
    expect(database.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='coordination_sessions' AND sql IS NOT NULL").all()).toEqual([]);
    expect(database.prepare("PRAGMA foreign_key_list(coordination_sessions)").all()).toEqual([]);
    for (const table of database.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[]) {
      const references = (database.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{ table: string }>).map(key => key.table);
      expect(references, table).not.toContain("coordination_sessions");
    }
    expect(coordinationSessionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 59)).not.toThrow();
    // A direct call outside the schema transaction is refused; a second application is a no-op.
    const older = at(58);
    expect(() => applyCoordinationSessionMigration(older)).toThrow("Migration 59 requires the ordered schema transaction.");
    applyStep(older);
    applyStep(older);
    expect(older.prepare("SELECT count(*) FROM schema_migrations WHERE version=59").pluck().get()).toBe(1);
    expect(inspectSchema(older)).toEqual({ version: 59, fresh: false });
    // An object of the step present before it is refused, and nothing is written.
    for (const stray of ["CREATE TABLE coordination_sessions(id TEXT)", "CREATE TRIGGER coordination_sessions_insert BEFORE INSERT ON security_checkpoint BEGIN SELECT 1; END"]) {
      const early = at(58);
      early.exec(stray);
      expect(refusal(() => applyStep(early)), stray).toBe("Migration 59 found its own table or trigger before the step.");
      expect(early.prepare("SELECT 1 FROM schema_migrations WHERE version=59").get(), stray).toBeUndefined();
    }
  });

  it("migrates a schema-58 database with data, changing no other row, and the released 49 (pending marker)", () => {
    const database = at(58);
    database.exec(`INSERT INTO remote_principals(id,kind,status) VALUES('a','human','active'),('b','agent','active');
      INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('a','admin','installation',NULL,'2026-12-18T00:00:00.000Z')`);
    const before = exact(database);
    applyStep(database);
    const after = exact(database);
    expect(inspectSchema(database)).toEqual({ version: 59, fresh: false });
    expect(Object.keys(after).sort()).toEqual([...Object.keys(before), "coordination_sessions"].sort());
    expect(after.coordination_sessions).toEqual({});
    for (const table of Object.keys(before).filter(name => name !== "schema_migrations")) expect(after[table], table).toEqual(before[table]);
    for (const [key, row] of Object.entries(before.schema_migrations)) expect(after.schema_migrations[key], key).toEqual(row);
    expect(Object.keys(after.schema_migrations).length).toBe(Object.keys(before.schema_migrations).length + 1);
    expect(database.prepare("SELECT max(version) FROM schema_migrations").pluck().get()).toBe(59);
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(59).map(trigger => [trigger.name, trigger.sql])));
    expect(() => validateDatabase(database, 59)).not.toThrow();

    const released = schemaAt49(unmanagedFixtureDatabase(":memory:"));
    databases.push(released);
    initializeSchema(released, false, current => { inspectSchema(current, 59); }, { target: 59 });
    expect(inspectSchema(released)).toEqual({ version: 59, fresh: false });
    expect(count(released)).toBe(0);
    expect(triggers(released)).toEqual(new Map(schemaTriggersAt(59).map(trigger => [trigger.name, trigger.sql])));
    expect(released.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending");
  });

  it("accepts exactly the binding combinations of each path, with explicit NULL tests", () => {
    const database = at();
    const accepted = (path: string, mode: string, listener: string, actor: string) => COORDINATION_SESSION_BINDINGS.some(binding =>
      binding.path === path && (binding.modes as readonly string[]).includes(mode) && (binding.listeners as readonly string[]).includes(listener) && binding.actor === actor);
    let positives = 0;
    for (const path of PATHS) {
      for (const mode of ["open", "token", "better-auth", "other"]) {
        for (const listener of ["api", "mcp", "unix", "worker", "offline"]) {
          for (const actor of ["human", "agent", "installation", "operator", "owner"]) {
            const outcome = insert(database, session(path, { mode, listener, actor_kind: actor }));
            const label = `${path} ${mode} ${listener} ${actor}`;
            if (accepted(path, mode, listener, actor)) { expect(outcome, label).toBe("accepted"); positives++; }
            else expect(outcome, label).toMatch(CHECK);
          }
        }
      }
    }
    expect(positives).toBe(10);
    expect(count(database)).toBe(10);
    // The account and credential columns: present exactly where the binding records them.
    for (const binding of COORDINATION_SESSION_BINDINGS) {
      const path = binding.path;
      expect(insert(database, session(path, { account_id: binding.account ? null : "alice" })), `${path} account`).toMatch(CHECK);
      if (binding.credential) {
        expect(insert(database, session(path, { credential_id: null })), `${path} no credential`).toMatch(CHECK);
        expect(insert(database, session(path, { credential_generation: null })), `${path} no generation`).toMatch(CHECK);
        expect(insert(database, session(path, { credential_id: null, credential_generation: null })), `${path} neither`).toMatch(CHECK);
      } else {
        expect(insert(database, session(path, { credential_id: "provider-session-1", credential_generation: 1 })), `${path} credential`).toMatch(CHECK);
        expect(insert(database, session(path, { credential_generation: 0 })), `${path} generation`).toMatch(CHECK);
      }
    }
    expect(insert(database, session("agent_token", { path: "legacy_owner" }))).toMatch(CHECK);
    expect(count(database)).toBe(10);
    expect(coordinationSessionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 59)).not.toThrow();
  });

  it("bounds each credential ID by its verifier, a provider session ID by 512 code points and 1536 bytes, and an account ID by its grammar", () => {
    const database = at();
    const credential = (path: CoordinationSessionPath, value: unknown) => insert(database, session(path, { credential_id: value }));
    const account = (value: unknown) => insert(database, session("provider_session", { account_id: value }));
    const cases: Array<[string, () => string, boolean]> = [
      ["anonymous fixed ID", () => credential("anonymous_installation", ANONYMOUS_INSTALLATION_CREDENTIAL_ID), true],
      ["anonymous other case", () => credential("anonymous_installation", "Anonymous-installation"), false],
      ["anonymous with a trailing NUL", () => credential("anonymous_installation", `${ANONYMOUS_INSTALLATION_CREDENTIAL_ID}\0`), false],
      ["anonymous token ID", () => credential("anonymous_installation", INSTALLATION_TOKEN), false],
      ["installation token UUID", () => credential("installation_token", INSTALLATION_TOKEN), true],
      ["installation token upper case", () => credential("installation_token", INSTALLATION_TOKEN.toUpperCase()), false],
      ["installation token without dashes", () => credential("installation_token", "1".repeat(36)), false],
      ["installation token with a NUL", () => credential("installation_token", `${INSTALLATION_TOKEN.slice(0, 35)}\0`), false],
      ["installation token blob", () => credential("installation_token", Buffer.from(INSTALLATION_TOKEN)), false],
      ["agent token ID", () => credential("agent_token", AGENT_TOKEN), true],
      ["agent token upper case", () => credential("agent_token", AGENT_TOKEN.toUpperCase()), false],
      ["agent token 35 characters", () => credential("agent_token", AGENT_TOKEN.slice(1)), false],
      ["agent token 37 characters", () => credential("agent_token", `${AGENT_TOKEN}0`), false],
      ["agent token non-hex", () => credential("agent_token", `g${AGENT_TOKEN.slice(1)}`), false],
      ["agent token with a NUL", () => credential("agent_token", `\0${AGENT_TOKEN.slice(1)}`), false],
      ["provider one character", () => credential("provider_session", "p"), true],
      ["provider 512 ASCII characters", () => credential("provider_session", "p".repeat(512)), true],
      ["provider 512 two-byte characters (1024 bytes)", () => credential("provider_session", "é".repeat(512)), true],
      ["provider 512 three-byte characters (1536 bytes)", () => credential("provider_session", "中".repeat(512)), true],
      ["provider 256 astral characters (1024 bytes)", () => credential("provider_session", "\u{1F600}".repeat(256)), true],
      ["provider 513 ASCII characters", () => credential("provider_session", "p".repeat(513)), false],
      // Refused by bytes alone: 385 code points, within the 512 the CHECK counts.
      ["provider 1537 bytes in 385 code points", () => credential("provider_session", `${"\u{1F600}".repeat(384)}p`), false],
      ["provider empty", () => credential("provider_session", ""), false],
      ["provider with a NUL", () => credential("provider_session", "p\0q"), false],
      ["provider blob", () => credential("provider_session", Buffer.from("provider")), false],
      ["account one character", () => account("a"), true],
      ["account every allowed character", () => account("A0.b_c:d-e"), true],
      ["account 160 characters", () => account("x".repeat(160)), true],
      ["account empty", () => account(""), false],
      ["account 161 characters", () => account("x".repeat(161)), false],
      ["account leading punctuation", () => account(".a"), false],
      ["account with a space", () => account("a b"), false],
      ["account non-ASCII", () => account("ża"), false],
      ["account with a NUL", () => account("a\0b"), false],
      ["account blob", () => account(Buffer.from("alice")), false],
    ];
    for (const [name, write, expected] of cases) {
      const outcome = write();
      if (expected) expect(outcome, name).toBe("accepted"); else expect(outcome, name).toMatch(CHECK);
    }
    const stored = database.prepare("SELECT length(credential_id) AS points,length(CAST(credential_id AS BLOB)) AS bytes FROM coordination_sessions WHERE credential_id=?");
    expect(stored.get("中".repeat(512))).toEqual({ points: 512, bytes: 1536 });
    expect(stored.get("é".repeat(512))).toEqual({ points: 512, bytes: 1024 });
    expect(coordinationSessionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 59)).not.toThrow();
  });

  it("refuses a non-ASCII byte in every ASCII column that its byte, NUL and character counts alone admit", () => {
    const database = at();
    /** The value written as raw bytes cast to text, so a byte that is not UTF-8 reaches the CHECK as SQLite text. */
    const raw = (path: CoordinationSessionPath, column: string, bytes: Buffer) =>
      refusal(() => database.prepare(INSERT.replace(`@${column},`, `CAST(@${column} AS TEXT),`)).run(session(path, { [column]: bytes })));
    /** Whether the bytes pass the counts of `asciiText` alone: no NUL, as many characters as bytes. */
    const counted = database.prepare("SELECT instr(@bytes,X'00')=0 AND length(CAST(@bytes AS TEXT))=length(@bytes)").pluck();
    /** The ASCII value with the byte at `index` replaced. */
    const replaced = (value: string, index: number, byte: number) => { const bytes = Buffer.from(value, "ascii"); bytes[index] = byte; return bytes; };
    const columns: Array<[string, CoordinationSessionPath, string, () => string, number]> = [
      ["session ID", "agent_token", "id", sessionId, 0],
      ["verifier", "agent_token", "verifier", () => "a".repeat(64), 0],
      ["installation ID", "agent_token", "installation_id", () => "b".repeat(64), 63],
      ["account ID", "provider_session", "account_id", () => "ab", 1],
      ["anonymous credential ID", "anonymous_installation", "credential_id", () => ANONYMOUS_INSTALLATION_CREDENTIAL_ID, 0],
      ["installation token ID", "installation_token", "credential_id", () => INSTALLATION_TOKEN, 0],
      ["agent token ID", "agent_token", "credential_id", () => AGENT_TOKEN, 35],
    ];
    let accepted = 0;
    for (const [name, path, column, value, index] of columns) {
      // The control: the same column, written the same way, with its ASCII value.
      expect(raw(path, column, Buffer.from(value(), "ascii")), `${name} control`).toBe("accepted");
      accepted++;
      // A lead byte without a continuation (0xFF) and a stray continuation byte (0x80).
      for (const byte of [0xff, 0x80]) {
        const bytes = replaced(value(), index, byte), label = `${name} 0x${byte.toString(16)}`;
        expect(counted.get({ bytes }), label).toBe(1);
        expect(raw(path, column, bytes), label).toMatch(CHECK);
      }
    }
    expect(count(database)).toBe(accepted);
    expect(coordinationSessionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 59)).not.toThrow();
  });

  it("refuses in validation a stored credential ID the CHECK admits but the session queries cannot read: over 512 UTF-16 units or malformed UTF-8", () => {
    const database = at();
    // The ID written as raw bytes cast to text, so malformed UTF-8 reaches the table as SQLite text.
    const raw = database.prepare(INSERT.replace("@credential_id", "CAST(@credential_id AS TEXT)"));
    const write = (bytes: Buffer) => { const row = session("provider_session", { credential_id: bytes }); return { outcome: refusal(() => raw.run(row)), id: row.id as string }; };
    const utf8 = (text: string) => Buffer.from(text, "utf8");
    const cases: Array<[string, Buffer, boolean]> = [
      // Readable: the application's bound is 512 UTF-16 code units.
      ["256 astral characters (512 units)", utf8("\u{1F600}".repeat(256)), true],
      ["510 ASCII characters and one astral (512 units)", utf8(`${"p".repeat(510)}\u{1F600}`), true],
      ["512 three-byte characters", utf8("中".repeat(512)), true],
      ["a leading byte-order mark", Buffer.from([0xef, 0xbb, 0xbf, 0x70]), true],
      // Admitted by the wider CHECK, refused by validation.
      ["257 astral characters (514 units)", utf8("\u{1F600}".repeat(257)), false],
      ["384 astral characters (768 units, 1536 bytes)", utf8("\u{1F600}".repeat(384)), false],
      ["a truncated sequence", Buffer.from([0x70, 0xc3]), false],
      ["an overlong encoding", Buffer.from([0xc0, 0xaf]), false],
      ["an encoded surrogate", Buffer.from([0x70, 0xed, 0xa0, 0x80]), false],
      ["a code point above U+10FFFF", Buffer.from([0x70, 0xf4, 0x90, 0x80, 0x80]), false],
      ["a stray continuation byte", Buffer.from([0x80, 0x70]), false],
      ["an invalid byte", Buffer.from([0xff, 0x70]), false],
    ];
    for (const [name, bytes, readable] of cases) {
      const { outcome, id } = write(bytes);
      expect(outcome, name).toBe("accepted");
      expect(database.prepare("SELECT typeof(credential_id) AS type,hex(credential_id) AS hex FROM coordination_sessions WHERE id=?").get(id), name)
        .toEqual({ type: "text", hex: bytes.toString("hex").toUpperCase() });
      if (readable) {
        expect(coordinationSessionViolation(database), name).toBeNull();
        expect(() => validateDatabase(database, 59), name).not.toThrow();
      } else {
        expect(coordinationSessionViolation(database), name).toBe("coordination session shape");
        expect(refusal(() => validateDatabase(database, 59)), name).toBe(invariant("coordination session shape"));
      }
      database.prepare("DELETE FROM coordination_sessions WHERE id=?").run(id);
    }
    expect(coordinationSessionViolation(database)).toBeNull();
  });

  it("keeps every identity, integer and time inside its bounds as an integer", () => {
    const database = at();
    const MAX = Number.MAX_SAFE_INTEGER, MAX_TIME = COORDINATION_SESSION_MAX_TIME;
    const cases: Array<[string, Row, boolean]> = [
      ["upper-case ID", { id: sessionId().toUpperCase() }, false],
      ["ID without dashes", { id: `a${"0".repeat(35)}` }, false],
      ["ID with a NUL", { id: `${sessionId().slice(0, 35)}\0` }, false],
      ["generation 1", { generation: 1 }, true],
      ["generation MAX_SAFE", { generation: MAX }, true],
      ["generation 0", { generation: 0 }, false],
      ["generation MAX_SAFE+1", { generation: BigInt(MAX) + 1n }, false],
      ["generation real", { generation: 2.5 }, false],
      ["generation text", { generation: "x" }, false],
      ["verifier upper case", { verifier: "A".repeat(64) }, false],
      ["verifier 63 digits", { verifier: "a".repeat(63) }, false],
      ["verifier with a NUL", { verifier: `${"a".repeat(63)}\0` }, false],
      ["installation ID 65 digits", { installation_id: "b".repeat(65) }, false],
      ["installation ID non-hex", { installation_id: `g${"b".repeat(63)}` }, false],
      ["policy generation 0", { policy_generation: 0 }, true],
      ["policy generation MAX_SAFE", { policy_generation: MAX }, true],
      ["policy generation -1", { policy_generation: -1 }, false],
      ["policy generation MAX_SAFE+1", { policy_generation: BigInt(MAX) + 1n }, false],
      ["credential generation 0", { credential_generation: 0 }, true],
      ["credential generation -1", { credential_generation: -1 }, false],
      ["credential generation real", { credential_generation: 0.5 }, false],
      ["created at 0", { created_at: 0, expires_at: L.firstUse }, true],
      ["created at the largest unused time", { created_at: MAX_TIME - L.firstUse, expires_at: MAX_TIME }, true],
      ["expiry past the largest time", { created_at: MAX_TIME - L.firstUse + 1, expires_at: MAX_TIME + 1 }, false],
      ["created at -1", { created_at: -1, expires_at: L.firstUse - 1 }, false],
      ["created at real", { created_at: T0 + 0.5, expires_at: T0 + 0.5 + L.firstUse }, false],
      ["created at text", { created_at: "x" }, false],
      ["first use real", { first_used_at: T0 + 0.5, last_activity_at: T0 + 1, expires_at: T0 + 3_600_000 }, false],
      ["closed at text", { closed_at: "x", retain_until: T0 + L.closeRetention }, false],
      ["unknown mode", { mode: "OPEN" }, false],
      ["mode blob", { mode: Buffer.from("better-auth") }, false],
    ];
    for (const [name, overrides, expected] of cases) {
      const outcome = insert(database, session("agent_token", overrides));
      if (expected) expect(outcome, name).toBe("accepted"); else expect(outcome, name).toMatch(CHECK);
    }
    expect(coordinationSessionViolation(database)).toBeNull();
  });

  it("enforces every deadline with a control on both sides of its boundary", () => {
    const database = at();
    const C = T0, F = L.firstUse, LIFE = L.lifetime, R = L.closeRetention;
    const cases: Array<[string, Row, boolean]> = [
      // Unused: expiry exactly at the first-use deadline.
      ["unused, expiry at the deadline", {}, true],
      ["unused, expiry 1 ms early", { expires_at: C + F - 1 }, false],
      ["unused, expiry 1 ms late", { expires_at: C + F + 1 }, false],
      ["unused, expiry at creation", { expires_at: C }, false],
      // Used: both use columns, the first in [created, created+120 s), the last in [first, expires).
      ["first use at creation", { first_used_at: C, last_activity_at: C, expires_at: C + F }, true],
      ["first use 1 ms before creation", { first_used_at: C - 1, last_activity_at: C, expires_at: C + F }, false],
      ["first use 1 ms before its deadline", { first_used_at: C + F - 1, last_activity_at: C + F - 1, expires_at: C + F }, true],
      ["first use at its deadline", { first_used_at: C + F, last_activity_at: C + F, expires_at: C + LIFE }, false],
      ["last activity at the first use", { first_used_at: C + 5, last_activity_at: C + 5, expires_at: C + LIFE }, true],
      ["last activity 1 ms before the first use", { first_used_at: C + 5, last_activity_at: C + 4, expires_at: C + LIFE }, false],
      ["last activity 1 ms before expiry", { first_used_at: C, last_activity_at: C + LIFE - 1, expires_at: C + LIFE }, true],
      ["last activity at expiry", { first_used_at: C, last_activity_at: C + LIFE, expires_at: C + LIFE }, false],
      ["expiry at the lifetime", { first_used_at: C, last_activity_at: C, expires_at: C + LIFE }, true],
      ["expiry 1 ms past the lifetime", { first_used_at: C, last_activity_at: C, expires_at: C + LIFE + 1 }, false],
      ["used, expiry shorter than the first-use deadline", { first_used_at: C, last_activity_at: C, expires_at: C + 1 }, true],
      ["first use without last activity", { first_used_at: C, expires_at: C + LIFE }, false],
      ["last activity without first use", { last_activity_at: C, expires_at: C + LIFE }, false],
      ["first use without last activity, unused expiry", { first_used_at: C }, false],
      // Closed: both close columns, the close in [created, expires) and from the last activity, the receipt exactly 120 s.
      ["unused, closed at creation", { closed_at: C, retain_until: C + R }, true],
      ["unused, closed 1 ms before creation", { closed_at: C - 1, retain_until: C - 1 + R }, false],
      ["unused, closed 1 ms before expiry", { closed_at: C + F - 1, retain_until: C + F - 1 + R }, true],
      ["unused, closed at expiry", { closed_at: C + F, retain_until: C + F + R }, false],
      ["used, closed at the last activity", { first_used_at: C, last_activity_at: C + 10, expires_at: C + LIFE, closed_at: C + 10, retain_until: C + 10 + R }, true],
      ["used, closed 1 ms before the last activity", { first_used_at: C, last_activity_at: C + 10, expires_at: C + LIFE, closed_at: C + 9, retain_until: C + 9 + R }, false],
      ["receipt 1 ms short", { closed_at: C, retain_until: C + R - 1 }, false],
      ["receipt 1 ms long", { closed_at: C, retain_until: C + R + 1 }, false],
      ["close without receipt", { closed_at: C }, false],
      ["receipt without close", { retain_until: C + R }, false],
    ];
    for (const [name, overrides, expected] of cases) {
      const outcome = insert(database, session("agent_token", overrides));
      if (expected) expect(outcome, name).toBe("accepted"); else expect(outcome, name).toMatch(CHECK);
    }
    expect(coordinationSessionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 59)).not.toThrow();
  });

  it("guards a session against a second insert, a changed binding, a second first use and any change after close; deletion stays allowed", () => {
    const database = at();
    const row = session("agent_token");
    expect(insert(database, row)).toBe("accepted");
    const stored = () => database.prepare("SELECT * FROM coordination_sessions WHERE id=?").get(row.id);
    const original = stored();
    // A second row with the ID, by every verb: refused before any conflict resolution.
    for (const verb of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE", "REPLACE", "INSERT OR ROLLBACK", "INSERT OR FAIL"]) {
      expect(insert(database, { ...row, generation: 2 }, verb), verb).toBe(M.insert);
    }
    expect(refusal(() => database.prepare(`${INSERT} ON CONFLICT(id) DO UPDATE SET generation=2`).run({ ...row }))).toBe(M.insert);
    expect(stored()).toEqual(original);
    // Every immutable column, set to another value.
    const others: Row = {
      id: sessionId(), generation: 2, verifier: "c".repeat(64), installation_id: "d".repeat(64), mode: "open", policy_generation: 1, listener: "api",
      actor_kind: "human", account_id: "agent-2", path: "provider_session", credential_id: AGENT_TOKEN.replace("0", "1"), credential_generation: 4, created_at: T0 + 1,
    };
    expect(Object.keys(others)).toEqual([...COORDINATION_SESSION_IMMUTABLE_COLUMNS]);
    for (const [column, value] of Object.entries(others)) {
      expect(run(database, `UPDATE coordination_sessions SET ${column}=? WHERE id=?`, value, row.id), column).toBe(M.binding);
    }
    expect(run(database, "UPDATE coordination_sessions SET account_id=NULL WHERE id=?", row.id)).toBe(M.binding);
    expect(stored()).toEqual(original);
    // The lifecycle the session queries write: first use, renewal, close.
    expect(run(database, "UPDATE coordination_sessions SET first_used_at=?,last_activity_at=?,expires_at=? WHERE id=?", T0 + 5, T0 + 5, T0 + 3_600_000, row.id)).toBe("accepted");
    expect(run(database, "UPDATE coordination_sessions SET last_activity_at=?,expires_at=? WHERE id=?", T0 + 60_000, T0 + 7_200_000, row.id)).toBe("accepted");
    for (const value of [T0 + 6, T0 + 4, null]) {
      expect(run(database, "UPDATE coordination_sessions SET first_used_at=? WHERE id=?", value, row.id), String(value)).toBe(M.firstUse);
    }
    expect(run(database, "UPDATE coordination_sessions SET closed_at=?,retain_until=? WHERE id=?", T0 + 70_000, T0 + 70_000 + L.closeRetention, row.id)).toBe("accepted");
    const closed = stored();
    for (const [column, value] of [["last_activity_at", T0 + 70_000], ["expires_at", T0 + 8_000_000], ["closed_at", T0 + 70_001], ["retain_until", T0 + 70_000 + L.closeRetention], ["closed_at", null]] as const) {
      expect(run(database, `UPDATE coordination_sessions SET ${column}=? WHERE id=?`, value, row.id), column).toBe(M.closed);
    }
    expect(stored()).toEqual(closed);
    // Invalidation is deletion, of an open, a used and a closed row; a deleted ID can be inserted again only as a new row.
    const open = session("operator_unix"), live = used("provider_session");
    expect(insert(database, open)).toBe("accepted");
    expect(insert(database, live)).toBe("accepted");
    for (const id of [row.id, open.id, live.id]) expect(database.prepare("DELETE FROM coordination_sessions WHERE id=?").run(id).changes).toBe(1);
    expect(count(database)).toBe(0);
    expect(() => validateDatabase(database, 59)).not.toThrow();
  });

  it("is fenced: every insert, update and deletion calls the transaction's epoch, and fails without it", () => {
    let calls = 0, allow = true;
    const observed: unknown[] = [];
    const database = new Database(":memory:");
    database.function("worktree_security_pending", () => 0);
    database.function("worktree_security_epoch", (epoch: unknown) => {
      calls++; observed.push(epoch);
      if (!allow) throw new Error("no fence owner");
      return randomBytes(32).toString("hex");
    });
    at(59, database);
    const row = session("installation_token");
    const epoch = () => database.prepare("SELECT epoch FROM security_checkpoint").pluck().get();
    calls = 0; const first = epoch(); insert(database, row); expect(calls).toBe(1); expect(epoch()).not.toBe(first);
    calls = 0; database.prepare("UPDATE coordination_sessions SET first_used_at=?,last_activity_at=?,expires_at=? WHERE id=?").run(T0, T0, T0 + 60_000, row.id); expect(calls).toBe(1);
    calls = 0; database.prepare("DELETE FROM coordination_sessions WHERE id=?").run(row.id); expect(calls).toBe(1);
    for (const value of observed) expect(value).toMatch(/^[0-9a-f]{64}$/);
    // A statement that changes no row does not advance the fence.
    calls = 0; database.prepare("DELETE FROM coordination_sessions").run(); expect(calls).toBe(0);
    const kept = session("operator_unix");
    insert(database, kept);
    allow = false;
    const before = epoch();
    expect(insert(database, session("operator_unix"))).toMatch(/no fence owner/);
    expect(run(database, "UPDATE coordination_sessions SET first_used_at=?,last_activity_at=? WHERE id=?", T0, T0, kept.id)).toMatch(/no fence owner/);
    expect(run(database, "DELETE FROM coordination_sessions WHERE id=?", kept.id)).toMatch(/no fence owner/);
    expect(epoch()).toBe(before);
    expect(database.prepare("SELECT id,first_used_at FROM coordination_sessions").all()).toEqual([{ id: kept.id, first_used_at: null }]);
  });

  it("rolls back a step interrupted by its schema transaction, and a session write with its transaction", () => {
    const database = at(58);
    const objects = () => database.prepare("SELECT type,name FROM sqlite_master WHERE tbl_name='coordination_sessions' OR name LIKE '%coordination_sessions%' ORDER BY name").all();
    expect(() => initializeSchema(database, false, () => { throw new Error("fixture structure fault"); }, { target: 59 })).toThrow("fixture structure fault");
    expect(inspectSchema(database)).toEqual({ version: 58, fresh: false });
    expect(objects()).toEqual([]);
    expect(database.prepare("SELECT 1 FROM schema_migrations WHERE version=59").get()).toBeUndefined();
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(58).map(trigger => [trigger.name, trigger.sql])));
    initializeSchema(database, false, current => { inspectSchema(current, 59); }, { target: 59 });
    expect(inspectSchema(database)).toEqual({ version: 59, fresh: false });
    const epoch = database.prepare("SELECT epoch FROM security_checkpoint").pluck().get();
    expect(refusal(() => database.transaction(() => { insert(database, session("operator_unix")); throw new Error("fixture write fault"); })())).toBe("fixture write fault");
    expect(count(database)).toBe(0);
    expect(database.prepare("SELECT epoch FROM security_checkpoint").pluck().get()).toBe(epoch);
  });

  describe("in the quarantine of auth fence resume", () => {
    const RECEIPT = "00000000-0000-4000-8000-000000000000";
    const quarantine = (database: Database.Database, target = 59, acts?: (database: Database.Database) => void) =>
      initializeSchema(database, false, current => { inspectSchema(current, target); }, { target, acts: current => { quarantineAuthority(current, RECEIPT, "token", target); acts?.(current); } });
    const everyPath = (database: Database.Database) => {
      for (const path of PATHS) { expect(insert(database, session(path)), path).toBe("accepted"); expect(insert(database, used(path)), path).toBe("accepted"); }
      expect(insert(database, session("operator_unix", { closed_at: T0, retain_until: T0 + L.closeRetention }))).toBe("accepted");
      return count(database);
    };

    it("deletes every session, the operator's included, in the quarantine's one transaction, and rolls back with it", () => {
      const database = at();
      expect(everyPath(database)).toBe(11);
      expect(() => quarantine(database, 59, current => { expect(count(current)).toBe(0); throw new Error("fixture quarantine fault"); })).toThrow("fixture quarantine fault");
      expect(count(database)).toBe(11);
      quarantine(database);
      expect(count(database)).toBe(0);
      expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(inspectSchema(database)).toEqual({ version: 59, fresh: false });
      expect(() => validateDatabase(database, 59)).not.toThrow();
      // A direct call deletes every row as well, through the fence.
      everyPath(database);
      clearCoordinationSessions(database);
      expect(count(database)).toBe(0);
    });

    it("migrates to 59 and quarantines in one transaction from 58, and keeps the quarantine at 58 free of step 59", () => {
      const from58 = at(58);
      quarantine(from58);
      expect(inspectSchema(from58)).toEqual({ version: 59, fresh: false });
      expect(count(from58)).toBe(0);
      const at58 = at(58);
      quarantine(at58, 58);
      expect(inspectSchema(at58)).toEqual({ version: 58, fresh: false });
      expect(at58.prepare("SELECT 1 FROM sqlite_master WHERE name='coordination_sessions'").get()).toBeUndefined();
    });
  });

  it("refuses in validation a row outside its shape and more rows than the capacity", () => {
    const corruptions: Array<[string, string]> = [
      ["an unknown mode", "UPDATE coordination_sessions SET mode='worker'"],
      ["an unaccepted listener", "UPDATE coordination_sessions SET listener='unix'"],
      ["a missing account", "UPDATE coordination_sessions SET account_id=NULL"],
      ["an upper-case session ID", "UPDATE coordination_sessions SET id=upper(id)"],
      ["generation 0", "UPDATE coordination_sessions SET generation=0"],
      ["a real time", "UPDATE coordination_sessions SET created_at=created_at+0.5"],
      ["an expiry past the lifetime", `UPDATE coordination_sessions SET expires_at=created_at+${L.lifetime + 1}`],
      ["a first use without last activity", "UPDATE coordination_sessions SET last_activity_at=NULL"],
      ["a close without receipt", "UPDATE coordination_sessions SET closed_at=last_activity_at"],
      ["a blob credential", "UPDATE coordination_sessions SET credential_id=CAST(credential_id AS BLOB)"],
      ["a NUL in the verifier", `UPDATE coordination_sessions SET verifier=CAST(X'00${"61".repeat(63)}' AS TEXT)`],
      ["a non-ASCII byte in the verifier", `UPDATE coordination_sessions SET verifier=CAST(X'FF${"61".repeat(63)}' AS TEXT)`],
      ["a non-ASCII byte in the account ID", "UPDATE coordination_sessions SET account_id=CAST(X'61FF' AS TEXT)"],
    ];
    for (const [name, sql] of corruptions) {
      const database = at();
      insert(database, used("agent_token"));
      database.exec(`DROP TRIGGER coordination_sessions_update; PRAGMA ignore_check_constraints=ON; ${sql}; PRAGMA ignore_check_constraints=OFF`);
      expect(coordinationSessionViolation(database), name).toBe("coordination session shape");
      // A row against its CHECKs may already fail the integrity check, which runs first.
      expect(refusal(() => validateDatabase(database, 59)), name).not.toBe("accepted");
    }
    // The capacity: 512 rows, closed receipts included, are valid; the 513th is refused in validation, not by the table.
    const full = at();
    for (let index = 0; index < COORDINATION_SESSION_CAPACITY; index++) {
      expect(insert(full, index % 2 ? session("operator_unix") : session("agent_token", { closed_at: T0, retain_until: T0 + L.closeRetention }))).toBe("accepted");
    }
    expect(coordinationSessionViolation(full)).toBeNull();
    expect(() => validateDatabase(full, 59)).not.toThrow();
    expect(insert(full, session("operator_unix"))).toBe("accepted");
    expect(coordinationSessionViolation(full)).toBe("coordination session capacity");
    expect(refusal(() => validateDatabase(full, 59))).toBe(invariant("coordination session capacity"));
    // Below 59 the rules do not apply.
    expect(() => validateDatabase(full, 58)).not.toThrow();
  });

  it("refuses a missing, altered or extra trigger, an extra index, an altered table, a mis-recorded step and the table below 59", () => {
    const tampered = (change: (database: Database.Database) => void) => { const database = at(); change(database); return refusal(() => inspectSchema(database)); };
    for (const trigger of [...coordinationSessionFenceTriggers, ...coordinationSessionTriggers]) {
      expect(tampered(database => database.exec(`DROP TRIGGER ${trigger.name}`)), trigger.name).toMatch(RECOGNITION);
      expect(tampered(database => database.exec(`DROP TRIGGER ${trigger.name}; ${trigger.sql.replace(" BEGIN ", " BEGIN SELECT 1; ")}`)), `${trigger.name} altered`).toMatch(RECOGNITION);
    }
    expect(tampered(database => database.exec("CREATE TRIGGER coordination_sessions_extra BEFORE DELETE ON coordination_sessions BEGIN SELECT 1; END"))).toMatch(RECOGNITION);
    expect(tampered(database => database.exec("CREATE INDEX coordination_sessions_verifier ON coordination_sessions(verifier)"))).toMatch(RECOGNITION);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET checksum=? WHERE version=59").run("0".repeat(64)))).toMatch(/migration checksum or name/);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET name='other' WHERE version=59").run())).toMatch(/migration checksum or name/);
    // The table with one CHECK loosened, its triggers recreated as the step has them.
    expect(tampered(database => {
      const sql = database.prepare("SELECT sql FROM sqlite_master WHERE name='coordination_sessions'").pluck().get() as string;
      for (const trigger of [...coordinationSessionFenceTriggers, ...coordinationSessionTriggers]) database.exec(`DROP TRIGGER ${trigger.name}`);
      database.exec(`DROP TABLE coordination_sessions; ${sql.replace("BETWEEN 1 AND 160", "BETWEEN 1 AND 161")}`);
      for (const trigger of [...coordinationSessionFenceTriggers, ...coordinationSessionTriggers]) database.exec(trigger.sql);
    })).toMatch(RECOGNITION);
    // The table without the recorded step, at 58: it precedes its migration.
    expect(tampered(database => database.exec("DELETE FROM schema_migrations WHERE version=59"))).toMatch(RECOGNITION);
    // A step-59 database at ceiling 58 is an unknown newer schema; a 58 database is recognised at both.
    expect(refusal(() => inspectSchema(at(), 58))).toMatch(RECOGNITION);
    expect(inspectSchema(at(58), 58)).toEqual({ version: 58, fresh: false });
    expect(inspectSchema(at(58))).toEqual({ version: 58, fresh: false });
  });

  it("is rewound by the synthetic fixture to a database recognised at 58 and migrates again to an empty table", () => {
    const database = at();
    insert(database, session("operator_unix")); insert(database, used("provider_session"));
    rewindCoordinationSessions(database);
    rewindCoordinationSessions(database);
    expect(inspectSchema(database, 58)).toEqual({ version: 58, fresh: false });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(58).map(trigger => [trigger.name, trigger.sql])));
    applyStep(database);
    expect(inspectSchema(database)).toEqual({ version: 59, fresh: false });
    expect(count(database)).toBe(0);
    expect(() => validateDatabase(database, 59)).not.toThrow();
  });
});
