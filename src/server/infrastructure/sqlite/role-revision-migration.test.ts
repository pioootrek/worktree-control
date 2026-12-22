import { createHash, randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { clearAccountGrants } from "./account-grants-migration";
import { validateDatabase } from "./database-validation";
import { SUPPORTED_SCHEMA_VERSION, schemaTarget } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  applyRoleRevisionMigration, ROLE_REVISION_ABSENT, ROLE_REVISION_GUARD_MESSAGES, ROLE_REVISION_PATTERN, ROLE_REVISION_SECURITY_TABLES, ROLE_REVISION_VERSION,
  roleRevisionChecksum, roleRevisionFenceTriggers, roleRevisionMigration, roleRevisionTriggers, roleRevisionViolation, type RoleRevisionScope,
} from "./role-revision-migration";
import { inspectSchema } from "./schema-inspection";
import { schemaTriggersAt, securityTriggersAt, SECURITY_COVERAGE, STEP_TRIGGERS } from "./security-coverage";
import { structuralSteps, upgradeTarget } from "./upgrade-plan";
import { rewindRoleRevisions } from "./fixtures/schema-rewind";
import { schemaAt49 } from "./fixtures/released-schema";

/**
 * Step 58 (D3-1b): the durable, ABA-safe revision of every role set. The
 * step's metadata and coverage, the fresh structure, the triggers on every
 * grant and revocation (the quarantine's deletion included), the guards
 * against every direct writer, the backfill of historical grants from 57 and
 * from the released 49, validation, recognition, the fence on the table and
 * the synthetic rewind. The role administration's compare-and-set on these
 * revisions is tested with its queries.
 */
const databases: Database.Database[] = [];
afterEach(() => { for (const database of databases.splice(0)) database.close(); });
const AT = "2026-12-18T00:00:00.000Z";
const RECOGNITION = /Unsupported or unrecognized database schema/;
const M = ROLE_REVISION_GUARD_MESSAGES;
const invariant = (rule: string) => `SQLite application invariant failed (${rule}); startup stopped.`;
const refusal = (operation: () => unknown) => { try { operation(); } catch (error) { return (error as Error).message; } return "accepted"; };
const run = (database: Database.Database, sql: string, ...parameters: unknown[]) => refusal(() => database.prepare(sql).run(...parameters));
const triggers = (database: Database.Database) => new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' ORDER BY name").all() as Array<{ name: string; sql: string }>)
  .map(row => [row.name, row.sql]));

/** A database at `target` (default: step 58), with stand-ins for the fence's functions so covered rows can be written outside an owner. */
const at = (target: number = ROLE_REVISION_VERSION, database = unmanagedFixtureDatabase(":memory:")) => {
  databases.push(database);
  initializeSchema(database, true, current => { inspectSchema(current, target); }, { target });
  return database;
};
/** The revision the role administration reads: the row's, or `'0'` without one. */
const revision = (database: Database.Database, scope: RoleRevisionScope, subject: string) =>
  (database.prepare("SELECT revision FROM role_revisions WHERE scope_kind=? AND subject_id=?").pluck().get(scope, subject) as string | undefined) ?? ROLE_REVISION_ABSENT;
const rows = (database: Database.Database) => database.prepare("SELECT scope_kind,subject_id,revision FROM role_revisions ORDER BY scope_kind,subject_id").all() as Array<{ scope_kind: string; subject_id: string; revision: string }>;
const account = (database: Database.Database, id: string, kind = "human") => database.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,?,'active')").run(id, kind);
const project = (database: Database.Database, id: string) => database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,?,'active',1,?,?)").run(id, id, AT, AT);
const grant = (database: Database.Database, accountId: string, role: string, projectId: string | null, verb = "INSERT") =>
  database.prepare(`${verb} INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)`).run(accountId, role, projectId === null ? "installation" : "project", projectId, AT);
const revoke = (database: Database.Database, accountId: string, role: string, projectId: string | null) =>
  database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=? AND project_id IS ?").run(accountId, role, projectId).changes;
/** Applies step 58 directly in the ordered schema transaction (foreign keys off), as initializeSchema does. */
const applyStep = (database: Database.Database) => {
  database.pragma("foreign_keys=OFF");
  try { database.transaction(() => applyRoleRevisionMigration(database)).immediate(); } finally { database.pragma("foreign_keys=ON"); }
};
/** Accounts `a` and `b`, projects `p` and `q`, at `target`. */
const seeded = (target?: number) => {
  const database = at(target);
  for (const id of ["a", "b"]) account(database, id);
  for (const id of ["p", "q"]) project(database, id);
  return database;
};

/** A valid revision with letters, so that its upper case differs (a random revision may have none). */
const VALID = "0123456789abcdef0123456789abcdef";
/** Valid revisions: the shape alone, nothing derived from a set. */
const VALID_REVISIONS = [VALID, "0".repeat(32), "f".repeat(32), "9876543210fedcba9876543210fedcba"] as const;
const hexOf = (value: string) => Buffer.from(value, "utf8").toString("hex");
/** `VALID` with its byte at `index` replaced by a NUL: still 32 bytes, and GLOB stops at the NUL. */
const withNul = (index: number) => `${VALID.slice(0, index)}\0${VALID.slice(index + 1)}`;
const NUL_POSITIONS = [["a leading NUL", 0], ["a middle NUL", 16], ["a trailing NUL", 31]] as const;
/** Invalid revisions of exactly 32 bytes, as their bytes in hex: NUL at each position, then other bytes. */
const INVALID_BYTES: ReadonlyArray<readonly [string, string]> = [
  ...NUL_POSITIONS.map(([name, index]) => [name, hexOf(withNul(index))] as const),
  ["upper-case hex", hexOf(VALID.toUpperCase())],
  ["a non-hex ASCII letter", hexOf(`g${VALID.slice(1)}`)],
  ["a space", hexOf(` ${VALID.slice(1)}`)],
  ["a trailing line feed", hexOf(`${VALID.slice(0, 31)}\n`)],
  ["a DEL", hexOf(`${VALID.slice(0, 31)}\x7f`)],
  ["a two-byte character", hexOf(`é${VALID.slice(2)}`)],
  ["a full-width digit", hexOf(`０${VALID.slice(3)}`)],
  ["an invalid UTF-8 byte", `ff${hexOf(VALID.slice(1))}`],
  ["an overlong '0'", `c0b0${hexOf(VALID.slice(2))}`],
];
/**
 * The ways a test writes the value of `hex`: built in SQL from its bytes, and
 * bound from JavaScript when the bytes are valid UTF-8 (a JavaScript string
 * cannot carry invalid bytes). Each is an SQL expression and its parameters.
 */
const forms = (hex: string) => {
  const text = Buffer.from(hex, "hex").toString("utf8");
  const all: Array<[form: string, expression: string, parameters: string[]]> = [["built in SQL", `CAST(X'${hex}' AS TEXT)`, []]];
  if (hexOf(text) === hex) all.push(["bound", "?", [text]]);
  return all;
};
/** The stored bytes of an expression: their length and the 1-based position of the first NUL (0 without one). */
const bytes = (database: Database.Database, expression: string, parameters: string[]) =>
  database.prepare(`SELECT typeof(v) AS type,length(CAST(v AS BLOB)) AS length,instr(CAST(v AS BLOB),X'00') AS nul FROM (SELECT ${expression} AS v)`).get(...parameters);
/** The step's former revision CHECK, a byte count and GLOB alone, which a NUL slips past. */
const formerCheck = (database: Database.Database, expression: string, parameters: string[]) =>
  database.prepare(`SELECT typeof(v)='text' AND length(CAST(v AS BLOB))=32 AND NOT v GLOB '*[^0-9a-f]*' FROM (SELECT ${expression} AS v)`).pluck().get(...parameters);

describe("schema step 58: role-set revisions", () => {
  it("is an explicit target below the supported 60, with its name, checksum, structural step and the explicit upgrade target", () => {
    expect(ROLE_REVISION_VERSION).toBe(58);
    // Step 60 is the supported version; it is pinned in registration-claim-slot-migration.test.ts.
    expect(SUPPORTED_SCHEMA_VERSION).toBe(60);
    expect(schemaTarget(58)).toBe(58);
    expect(upgradeTarget(58)).toBe(58);
    expect(() => schemaTarget(61)).toThrow("Unsupported schema target.");
    expect(roleRevisionMigration.name).toBe("role-set-revisions");
    expect(roleRevisionChecksum).toBe(createHash("sha256").update(`58\0role-set-revisions\0${roleRevisionMigration.sql}`).digest("hex"));
    expect(structuralSteps(57, 58)).toEqual([{ version: 58, name: roleRevisionMigration.name, checksum: roleRevisionChecksum }]);
    expect(structuralSteps(49, 58).map(step => step.version)).toEqual([50, 51, 52, 53, 54, 55, 56, 57, 58]);
    expect(ROLE_REVISION_ABSENT).toBe("0");
    expect(ROLE_REVISION_PATTERN.test(ROLE_REVISION_ABSENT)).toBe(false);
    expect(Object.isFrozen(ROLE_REVISION_GUARD_MESSAGES)).toBe(true);
  });

  it("fences its table from the start, adds its guards and grant triggers as the step's own and changes no trigger below 58", () => {
    expect(ROLE_REVISION_SECURITY_TABLES).toEqual(["role_revisions"]);
    expect(SECURITY_COVERAGE.find(step => step.version === 58)).toEqual({ version: 58, tables: ROLE_REVISION_SECURITY_TABLES, triggers: roleRevisionFenceTriggers });
    expect(STEP_TRIGGERS.find(step => step.version === 58)).toEqual({ version: 58, triggers: roleRevisionTriggers });
    expect(roleRevisionFenceTriggers.map(trigger => trigger.name)).toEqual(["security_role_revisions_insert", "security_role_revisions_update", "security_role_revisions_delete"]);
    expect(securityTriggersAt(58)).toEqual([...securityTriggersAt(57), ...roleRevisionFenceTriggers]);
    const at58 = schemaTriggersAt(58);
    expect(at58.filter(trigger => trigger.step === 58)).toEqual([...roleRevisionFenceTriggers, ...roleRevisionTriggers].map(trigger => ({ ...trigger, step: 58 })));
    expect(at58.filter(trigger => trigger.step !== 58)).toEqual(schemaTriggersAt(57));
    const names = new Set([...roleRevisionFenceTriggers, ...roleRevisionTriggers].map(trigger => trigger.name));
    for (const version of [49, 50, 51, 52, 53, 54, 55, 56, 57]) expect(schemaTriggersAt(version).some(trigger => names.has(trigger.name)), String(version)).toBe(false);
    expect(roleRevisionTriggers.map(trigger => trigger.name)).toEqual([
      "role_revisions_insert", "role_revisions_update", "role_revisions_delete", "role_revisions_grant_insert", "role_revisions_grant_delete",
    ]);
    // The text: the table, the backfill, the fence triggers and the step's own, in order.
    expect(roleRevisionMigration.sql.startsWith("CREATE TABLE role_revisions (")).toBe(true);
    expect(roleRevisionMigration.sql).toContain(") WITHOUT ROWID;\nINSERT INTO role_revisions(scope_kind,subject_id,revision) SELECT ");
    expect(roleRevisionMigration.sql).toContain(`${roleRevisionFenceTriggers.at(-1)!.sql};\n${roleRevisionTriggers[0].sql};`);
    expect(roleRevisionMigration.sql.endsWith(`${roleRevisionTriggers.at(-1)!.sql};`)).toBe(true);
  });

  it("gives a fresh installation the empty table and the effective triggers, and reads every subject as '0'", () => {
    const database = at();
    expect(inspectSchema(database)).toEqual({ version: 58, fresh: false });
    expect(rows(database)).toEqual([]);
    expect(database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=58").get()).toEqual({ name: roleRevisionMigration.name, checksum: roleRevisionChecksum });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(58).map(trigger => [trigger.name, trigger.sql])));
    expect(database.prepare("SELECT state,plan_hash FROM upgrade_marker").get()).toEqual({ state: "complete", plan_hash: null });
    expect(revision(database, "project", "p")).toBe("0");
    expect(revision(database, "installation", "a")).toBe("0");
    expect(roleRevisionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 58)).not.toThrow();
    // A direct call outside the schema transaction is refused; a second application is a no-op.
    const older = at(57);
    expect(() => applyRoleRevisionMigration(older)).toThrow("Migration 58 requires the ordered schema transaction.");
    applyStep(older);
    applyStep(older);
    expect(older.prepare("SELECT count(*) FROM schema_migrations WHERE version=58").pluck().get()).toBe(1);
    expect(inspectSchema(older)).toEqual({ version: 58, fresh: false });
  });

  it("advances a project's revision on every grant and revocation of any account in it, and no other subject's", () => {
    const database = seeded();
    expect(revision(database, "project", "p")).toBe("0");
    grant(database, "a", "reader", "p");
    const first = revision(database, "project", "p");
    expect(first).toMatch(ROLE_REVISION_PATTERN);
    grant(database, "b", "operator", "p");
    const second = revision(database, "project", "p");
    expect(second).toMatch(ROLE_REVISION_PATTERN);
    expect(second).not.toBe(first);
    // Another project, and the accounts' installation sets, are untouched.
    expect(revision(database, "project", "q")).toBe("0");
    expect(revision(database, "installation", "a")).toBe("0");
    grant(database, "a", "reader", "q");
    expect(revision(database, "project", "p")).toBe(second);
    expect(revision(database, "project", "q")).toMatch(ROLE_REVISION_PATTERN);
    // An installation grant advances only that account's installation set.
    grant(database, "a", "admin", null);
    expect(revision(database, "installation", "a")).toMatch(ROLE_REVISION_PATTERN);
    expect(revision(database, "installation", "b")).toBe("0");
    expect(revision(database, "project", "p")).toBe(second);
    expect(rows(database).map(row => [row.scope_kind, row.subject_id])).toEqual([["installation", "a"], ["project", "p"], ["project", "q"]]);
    expect(() => validateDatabase(database, 58)).not.toThrow();
  });

  it.each([
    ["a project set", "project", "p", "reader", "p"],
    ["an installation set", "installation", "a", "admin", null],
  ] as const)("detects a grant and its revocation (ABA) on %s: the set comes back, its revision never does", (_name, scope, subject, role, projectId) => {
    const database = seeded();
    const seen = new Set<string>();
    const read = () => { const value = revision(database, scope, subject); expect(seen.has(value), value).toBe(false); seen.add(value); return value; };
    const start = read();
    expect(start).toBe("0");
    for (let round = 0; round < 3; round++) {
      grant(database, "a", role, projectId);
      read();
      expect(revoke(database, "a", role, projectId)).toBe(1);
      // The same (empty) set as at the start, under a revision never read before.
      expect(database.prepare("SELECT count(*) FROM account_grants").pluck().get()).toBe(0);
      read();
    }
    expect(seen.size).toBe(7);
    // The row stays: a subject whose set was emptied never reads '0' again.
    expect(revision(database, scope, subject)).not.toBe("0");
    expect(() => validateDatabase(database, 58)).not.toThrow();
  });

  it("advances every subject in one statement and in one transaction, and inside a rolled-back transaction leaves nothing", () => {
    const database = seeded();
    grant(database, "a", "reader", "p"); grant(database, "b", "reader", "p"); grant(database, "a", "admin", null); grant(database, "b", "admin", null);
    const before = rows(database);
    // A failing transaction rolls the revisions back with the grants.
    expect(refusal(() => database.transaction(() => { revoke(database, "a", "reader", "p"); throw new Error("rolled back"); })())).toBe("rolled back");
    expect(rows(database)).toEqual(before);
    // One statement deleting several grants advances each subject once per deleted row; all differ from before.
    expect(database.prepare("DELETE FROM account_grants WHERE account_id='a'").run().changes).toBe(2);
    const after = rows(database);
    expect(after.map(row => [row.scope_kind, row.subject_id])).toEqual(before.map(row => [row.scope_kind, row.subject_id]));
    for (const [index, row] of after.entries()) {
      if (row.subject_id === "b") expect(row.revision).toBe(before[index].revision);
      else expect(row.revision).not.toBe(before[index].revision);
    }
  });

  it("advances through the quarantine's deletion of every grant, keeping every row", () => {
    const database = seeded();
    grant(database, "a", "reader", "p"); grant(database, "a", "admin", null);
    const before = rows(database);
    database.transaction(() => clearAccountGrants(database))();
    expect(database.prepare("SELECT count(*) FROM account_grants").pluck().get()).toBe(0);
    const after = rows(database);
    expect(after.map(row => [row.scope_kind, row.subject_id])).toEqual([["installation", "a"], ["project", "p"]]);
    for (const [index, row] of after.entries()) { expect(row.revision).toMatch(ROLE_REVISION_PATTERN); expect(row.revision).not.toBe(before[index].revision); }
    // Subjects that never had a grant stay absent.
    expect(revision(database, "project", "q")).toBe("0");
    expect(() => validateDatabase(database, 58)).not.toThrow();
  });

  it("advances whatever conflict clause the grant's statement carries, and never on a refused grant", () => {
    const database = seeded();
    grant(database, "a", "reader", "p", "INSERT OR REPLACE");
    const first = revision(database, "project", "p");
    expect(first).toMatch(ROLE_REVISION_PATTERN);
    // The grant's own guard refuses a duplicate before conflict resolution; the revision stays.
    for (const verb of ["INSERT", "INSERT OR IGNORE", "INSERT OR REPLACE", "REPLACE"]) {
      expect(refusal(() => grant(database, "a", "reader", "p", verb)), verb).toBe("account grant already exists");
      expect(revision(database, "project", "p"), verb).toBe(first);
    }
    grant(database, "b", "reader", "p", "INSERT OR IGNORE");
    expect(revision(database, "project", "p")).not.toBe(first);
    // Grants stay immutable: an update is refused and moves nothing.
    const now = revision(database, "project", "p");
    expect(run(database, "UPDATE account_grants SET role='operator' WHERE account_id='a'")).toBe("account grants are immutable; revocation is deletion");
    expect(revision(database, "project", "p")).toBe(now);
  });

  it("refuses every direct write that would rewind, move, repeat or remove a revision", () => {
    const database = seeded();
    grant(database, "a", "reader", "p");
    const stored = revision(database, "project", "p");
    const other = randomBytes(16).toString("hex");
    for (const verb of ["INSERT", "INSERT OR REPLACE", "INSERT OR IGNORE", "REPLACE"]) {
      expect(run(database, `${verb} INTO role_revisions(scope_kind,subject_id,revision) VALUES('project','p',?)`, other), verb).toBe(M.insert);
    }
    expect(run(database, "INSERT INTO role_revisions(scope_kind,subject_id,revision) VALUES('project','p',?) ON CONFLICT DO UPDATE SET revision=excluded.revision", other)).toBe(M.insert);
    expect(run(database, "UPDATE role_revisions SET revision=revision")).toBe(M.update);
    expect(run(database, "UPDATE role_revisions SET subject_id='q'")).toBe(M.update);
    expect(run(database, "UPDATE role_revisions SET scope_kind='installation'")).toBe(M.update);
    expect(run(database, "DELETE FROM role_revisions")).toBe(M.delete);
    expect(revision(database, "project", "p")).toBe(stored);
    // The table's CHECKs: no '0', no upper case, no other length or type, no unknown scope, no empty subject.
    for (const [scope, subject, value] of [["project", "x", "0"], ["project", "x", VALID.toUpperCase()], ["project", "x", VALID.slice(1)], ["project", "x", `${stored}0`],
      ["project", "x", Buffer.from(stored)], ["other", "x", stored], ["project", "", stored], ["project", "x".repeat(161), stored]] as const) {
      expect(run(database, "INSERT INTO role_revisions(scope_kind,subject_id,revision) VALUES(?,?,?)", scope, subject, value), `${scope} ${String(subject).length} ${String(value)}`).toMatch(/CHECK constraint failed/);
    }
  });

  it("refuses in the table's CHECK anything but 32 lower-case hex ASCII digits, a NUL anywhere included, and accepts every valid revision", () => {
    const database = seeded();
    grant(database, "a", "reader", "p");
    const stored = revision(database, "project", "p");
    for (const [name, hex] of INVALID_BYTES) {
      for (const [form, expression, parameters] of forms(hex)) {
        const label = `${name}, ${form}`;
        // The value really is 32 bytes of text, so only the content can refuse it.
        expect(bytes(database, expression, parameters), label).toMatchObject({ type: "text", length: 32 });
        expect(run(database, `INSERT INTO role_revisions(scope_kind,subject_id,revision) VALUES('project','x',${expression})`, ...parameters), label).toMatch(/CHECK constraint failed/);
        expect(run(database, `UPDATE role_revisions SET revision=${expression} WHERE scope_kind='project' AND subject_id='p'`, ...parameters), label).toMatch(/CHECK constraint failed/);
      }
    }
    // Every NUL position, in both forms, is stored where it was put and passes the former byte count and GLOB.
    for (const [name, index] of NUL_POSITIONS) {
      for (const [form, expression, parameters] of forms(hexOf(withNul(index)))) {
        expect(bytes(database, expression, parameters), `${name}, ${form}`).toEqual({ type: "text", length: 32, nul: index + 1 });
        expect(formerCheck(database, expression, parameters), `${name}, ${form}`).toBe(1);
      }
    }
    expect(revision(database, "project", "p")).toBe(stored);
    expect(rows(database).map(row => row.subject_id)).toEqual(["p"]);
    // Positive controls: every valid revision, in both forms, as a new row and as an advance.
    for (const [index, value] of VALID_REVISIONS.entries()) {
      for (const [form, expression, parameters] of forms(hexOf(value))) {
        expect(run(database, `INSERT INTO role_revisions(scope_kind,subject_id,revision) VALUES('project',?,${expression})`, `x${index} ${form}`, ...parameters), `${value}, ${form}`).toBe("accepted");
      }
      expect(run(database, "UPDATE role_revisions SET revision=? WHERE scope_kind='project' AND subject_id='p'", value), value).toBe("accepted");
      expect(revision(database, "project", "p")).toBe(value);
    }
    expect(roleRevisionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 58)).not.toThrow();
  });

  it("is fenced: a write of a revision calls the transaction's epoch once more than the grant alone, and fails without it", () => {
    let calls = 0, allow = true;
    const observed: unknown[] = [];
    const counted = (target: number) => {
      const database = new Database(":memory:");
      database.function("worktree_security_pending", () => 0);
      // One argument, as the step-54 triggers call it (`worktree_security_epoch(epoch)`); better-sqlite3 takes the arity from the callback.
      database.function("worktree_security_epoch", (epoch: unknown) => {
        calls++; observed.push(epoch);
        if (!allow) throw new Error("no fence owner");
        return randomBytes(32).toString("hex");
      });
      at(target, database);
      account(database, "a"); project(database, "p");
      calls = 0; grant(database, "a", "reader", "p");
      const granted = calls;
      calls = 0; revoke(database, "a", "reader", "p");
      return { database, granted, revoked: calls };
    };
    const before = counted(57), database = counted(58).database, after = { granted: 0, revoked: 0 };
    calls = 0; grant(database, "a", "reader", "p"); after.granted = calls;
    calls = 0; revoke(database, "a", "reader", "p"); after.revoked = calls;
    // The grant's own fence trigger as at 57, plus the revision's: its first INSERT, then each UPDATE.
    expect(before.granted).toBeGreaterThan(0);
    expect(after).toEqual({ granted: before.granted + 1, revoked: before.revoked + 1 });
    // Every call received the checkpoint's current epoch.
    expect(observed.length).toBeGreaterThan(0);
    for (const epoch of observed) expect(epoch).toMatch(/^[0-9a-f]{64}$/);
    allow = false;
    const value = revision(database, "project", "p");
    expect(run(database, "UPDATE role_revisions SET revision=? WHERE subject_id='p'", randomBytes(16).toString("hex"))).toMatch(/no fence owner/);
    expect(refusal(() => grant(database, "a", "reader", "p"))).toMatch(/no fence owner/);
    expect(revision(database, "project", "p")).toBe(value);
  });

  it("migrates a schema-57 database with historical grants: one new revision per subject, any supported ID, validated", () => {
    const database = at(57);
    // IDs the grants table has accepted since step 52: quotes, spaces, non-ASCII, 160 characters, 640 bytes.
    const accounts = ["a", "o'brien", "with space", "Zażółć", "x".repeat(160), "\u{1F600}".repeat(160)];
    const projects = ["p", "gęślą jaźń", "'; DROP TABLE x; --", "y".repeat(160)];
    for (const id of accounts) account(database, id);
    for (const id of projects) project(database, id);
    for (const [index, id] of accounts.entries()) {
      grant(database, id, "reader", projects[index % projects.length]);
      grant(database, id, "operator", projects[(index + 1) % projects.length]);
      if (index % 2 === 0) grant(database, id, "admin", null);
    }
    const grantCount = database.prepare("SELECT count(*) FROM account_grants").pluck().get();
    applyStep(database);
    expect(inspectSchema(database)).toEqual({ version: 58, fresh: false });
    expect(database.prepare("SELECT count(*) FROM account_grants").pluck().get()).toBe(grantCount);
    const migrated = rows(database);
    const key = (pair: readonly string[]) => JSON.stringify(pair);
    const expected = [...accounts.filter((_, index) => index % 2 === 0).map(id => ["installation", id]), ...projects.map(id => ["project", id])].map(key).sort();
    expect(migrated.map(row => key([row.scope_kind, row.subject_id])).sort()).toEqual(expected);
    for (const row of migrated) expect(row.revision).toMatch(ROLE_REVISION_PATTERN);
    expect(new Set(migrated.map(row => row.revision)).size).toBe(migrated.length);
    expect(roleRevisionViolation(database)).toBeNull();
    expect(() => validateDatabase(database, 58)).not.toThrow();
    // After the step, a revocation of a historical grant advances it as any other.
    const before = revision(database, "project", projects[2]);
    expect(revoke(database, accounts[2], "reader", projects[2])).toBe(1);
    expect(revision(database, "project", projects[2])).not.toBe(before);
    // A subject without a grant at the step stays absent.
    expect(revision(database, "installation", accounts[1])).toBe("0");
  });

  it("migrates the released schema 49 (pending marker) and a fresh 57 to an empty, valid table", () => {
    const released = schemaAt49(unmanagedFixtureDatabase(":memory:"));
    databases.push(released);
    initializeSchema(released, false, current => { inspectSchema(current, 58); }, { target: 58 });
    expect(inspectSchema(released)).toEqual({ version: 58, fresh: false });
    expect(rows(released)).toEqual([]);
    expect(triggers(released)).toEqual(new Map(schemaTriggersAt(58).map(trigger => [trigger.name, trigger.sql])));
    expect(released.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending");
    const fresh57 = at(57);
    initializeSchema(fresh57, false, current => { inspectSchema(current, 58); }, { target: 58 });
    expect(inspectSchema(fresh57)).toEqual({ version: 58, fresh: false });
    expect(rows(fresh57)).toEqual([]);
  });

  it("refuses in validation a row outside its shape and a subject that holds a grant without a row", () => {
    const missing = seeded();
    grant(missing, "a", "reader", "p");
    missing.exec("DROP TRIGGER role_revisions_delete; DELETE FROM role_revisions");
    expect(roleRevisionViolation(missing)).toBe("role revision missing");
    expect(refusal(() => validateDatabase(missing, 58))).toBe(invariant("role revision missing"));
    // Below 58 the rule does not apply.
    expect(() => validateDatabase(missing, 57)).not.toThrow();
    for (const [name, sql] of [
      ["an upper-case revision", `UPDATE role_revisions SET revision='${VALID.toUpperCase()}'`],
      ["a short revision", "UPDATE role_revisions SET revision='abc'"],
      ["a blob revision", "UPDATE role_revisions SET revision=CAST(revision AS BLOB)"],
      ["an unknown scope", "UPDATE role_revisions SET scope_kind='other'"],
      ["a blob subject", "UPDATE role_revisions SET subject_id=CAST(subject_id AS BLOB)"],
    ] as const) {
      const database = seeded();
      grant(database, "a", "reader", "p");
      database.exec(`DROP TRIGGER role_revisions_update; PRAGMA ignore_check_constraints=ON; ${sql}; PRAGMA ignore_check_constraints=OFF`);
      expect(roleRevisionViolation(database), name).toBe("role revision shape");
      expect(refusal(() => validateDatabase(database, 58)), name).not.toBe("accepted");
    }
    // A row for a subject without a grant is ordinary: its set was emptied.
    const emptied = seeded();
    grant(emptied, "a", "reader", "p"); revoke(emptied, "a", "reader", "p");
    expect(roleRevisionViolation(emptied)).toBeNull();
  });

  it("refuses in validation a stored revision with a NUL anywhere or any byte outside lower-case hex, and accepts every valid one", () => {
    // Corrupted synthetic rows: the CHECKs ignored, and the guard that refuses a repeated value dropped (each value is written in two forms).
    const corrupted = seeded();
    grant(corrupted, "a", "reader", "p");
    corrupted.exec("DROP TRIGGER role_revisions_update");
    const stored = (expression: string, parameters: string[]) => {
      corrupted.pragma("ignore_check_constraints=ON");
      try { corrupted.prepare(`UPDATE role_revisions SET revision=${expression} WHERE scope_kind='project' AND subject_id='p'`).run(...parameters); }
      finally { corrupted.pragma("ignore_check_constraints=OFF"); }
      return corrupted.prepare("SELECT typeof(revision) AS type,length(CAST(revision AS BLOB)) AS length,instr(CAST(revision AS BLOB),X'00') AS nul FROM role_revisions WHERE subject_id='p'").get();
    };
    for (const [name, hex] of INVALID_BYTES) {
      for (const [form, expression, parameters] of forms(hex)) {
        const label = `${name}, ${form}`;
        expect(stored(expression, parameters), label).toMatchObject({ type: "text", length: 32 });
        expect(corrupted.prepare("SELECT hex(revision) FROM role_revisions WHERE subject_id='p'").pluck().get(), label).toBe(hex.toUpperCase());
        expect(roleRevisionViolation(corrupted), label).toBe("role revision shape");
        expect(refusal(() => validateDatabase(corrupted, 58)), label).not.toBe("accepted");
      }
    }
    for (const [name, index] of NUL_POSITIONS) {
      for (const [form, expression, parameters] of forms(hexOf(withNul(index)))) {
        expect(stored(expression, parameters), `${name}, ${form}`).toEqual({ type: "text", length: 32, nul: index + 1 });
        expect(roleRevisionViolation(corrupted), `${name}, ${form}`).toBe("role revision shape");
      }
    }
    // Positive controls, written the same corrupting way: the rule refuses the content, not the path.
    for (const value of VALID_REVISIONS) {
      for (const [form, expression, parameters] of forms(hexOf(value))) {
        expect(stored(expression, parameters), `${value}, ${form}`).toEqual({ type: "text", length: 32, nul: 0 });
        expect(roleRevisionViolation(corrupted), `${value}, ${form}`).toBeNull();
      }
    }
    // And through the intact table and guards, where validation accepts the whole database.
    const intact = seeded();
    grant(intact, "a", "reader", "p");
    for (const value of VALID_REVISIONS) {
      expect(run(intact, "UPDATE role_revisions SET revision=? WHERE subject_id='p'", value), value).toBe("accepted");
      expect(roleRevisionViolation(intact), value).toBeNull();
      expect(() => validateDatabase(intact, 58), value).not.toThrow();
    }
  });

  it("refuses a missing or altered trigger, an extra one, a mis-recorded step and the table below 58", () => {
    const tampered = (change: (database: Database.Database) => void) => { const database = at(); change(database); return refusal(() => inspectSchema(database)); };
    for (const trigger of [...roleRevisionFenceTriggers, ...roleRevisionTriggers]) expect(tampered(database => database.exec(`DROP TRIGGER ${trigger.name}`)), trigger.name).toMatch(RECOGNITION);
    const grantInsert = roleRevisionTriggers.find(trigger => trigger.name === "role_revisions_grant_insert")!;
    expect(tampered(database => database.exec(`DROP TRIGGER ${grantInsert.name}; CREATE TRIGGER ${grantInsert.name} AFTER INSERT ON account_grants BEGIN SELECT 1; END`))).toMatch(RECOGNITION);
    expect(tampered(database => database.exec("CREATE TRIGGER role_revisions_extra BEFORE INSERT ON role_revisions BEGIN SELECT 1; END"))).toMatch(RECOGNITION);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET checksum=? WHERE version=58").run("0".repeat(64)))).toMatch(/migration checksum or name/);
    expect(tampered(database => database.prepare("UPDATE schema_migrations SET name='other' WHERE version=58").run())).toMatch(/migration checksum or name/);
    expect(tampered(database => database.exec("CREATE INDEX role_revisions_extra ON role_revisions(revision)"))).toMatch(RECOGNITION);
    // The table without the recorded step, at 57: it precedes its migration.
    expect(tampered(database => database.exec("DELETE FROM schema_migrations WHERE version=58"))).toMatch(RECOGNITION);
    // A step-58 database at ceiling 57 is an unknown newer schema; a 57 database is recognised at both.
    expect(refusal(() => inspectSchema(at(), 57))).toMatch(RECOGNITION);
    expect(inspectSchema(at(57), 57)).toEqual({ version: 57, fresh: false });
    expect(inspectSchema(at(57))).toEqual({ version: 57, fresh: false });
  });

  it("is rewound by the synthetic fixture to a database recognised at 57, keeping the grants, and migrates again", () => {
    const database = seeded();
    grant(database, "a", "reader", "p"); grant(database, "b", "admin", null);
    const first = rows(database);
    rewindRoleRevisions(database);
    rewindRoleRevisions(database);
    expect(inspectSchema(database, 57)).toEqual({ version: 57, fresh: false });
    expect(triggers(database)).toEqual(new Map(schemaTriggersAt(57).map(trigger => [trigger.name, trigger.sql])));
    expect(database.prepare("SELECT count(*) FROM account_grants").pluck().get()).toBe(2);
    applyStep(database);
    const again = rows(database);
    expect(again.map(row => [row.scope_kind, row.subject_id])).toEqual(first.map(row => [row.scope_kind, row.subject_id]));
    for (const [index, row] of again.entries()) expect(row.revision).not.toBe(first[index].revision);
    expect(() => validateDatabase(database, 58)).not.toThrow();
  });
});
