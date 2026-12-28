import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { establishFixtureSecurity } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { stripMigrationProvenance } from "./fixtures/legacy-registry";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";


import { afterEach, describe, expect, it } from "vitest";

import { AuthenticationService } from "@/server/modules/authentication";
import { SqliteStateStore } from "./index";
import { readStoredPolicy } from "./authentication-policy-record";
import { AUTHENTICATION_COORDINATION_STEP, AuthenticationQueries } from "./authentication-queries";
import { holdsInstallationToken } from "../../../../tests/support/stored-state";

const directories: string[] = [];
const NOW = "2026-09-26T12:00:00.000Z";

function databasePath(): string {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-authentication-"));
  directories.push(directory);
  return join(directory, "state.sqlite3");
}

/** Restores the pre-migration-25 table definitions so the upgrade path runs against real rows. */
function downgradeToMigration24(path: string): void {
  const database = unmanagedFixtureDatabase(path);
  database.pragma("foreign_keys = OFF");
  const restore = (table: string, from: string, to: string) => {
    const { sql } = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as { sql: string };
    const indexes = database.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL")
      .all(table) as Array<{ sql: string }>;
    database.exec(sql.replace(from, to).replace(/^CREATE TABLE (?:IF NOT EXISTS )?"?\w+"?/, `CREATE TABLE ${table}_old`));
    database.exec(`INSERT INTO ${table}_old SELECT * FROM ${table}; DROP TABLE ${table}; ALTER TABLE ${table}_old RENAME TO ${table};`);
    for (const index of indexes) database.exec(index.sql);
  };
  database.exec("DELETE FROM remote_principals WHERE id = 'installation'");
  stripMigrationProvenance(database);
  restore("remote_principals", "'worker', 'installation'", "'worker'");
  restore("knowledge_history", ", 'installation_token', 'none'", "");
  database.exec(`
    DELETE FROM controller_settings WHERE key = 'authentication';
    DELETE FROM schema_migrations WHERE version >= 25;
    INSERT INTO remote_principals(id, kind, status) VALUES ('owner-1', 'owner', 'active');
    INSERT INTO knowledge_projects(id, name, status, revision, created_at, updated_at)
      VALUES ('project-1', 'Existing', 'active', 1, '${NOW}', '${NOW}');
    INSERT INTO knowledge_history(project_id, record_kind, record_id, operation, previous_json, principal_id, authentication_method, revision, created_at)
      VALUES ('project-1', 'project', 'project-1', 'created', NULL, 'owner-1', 'owner_session', 1, '${NOW}');
  `);
  database.close();
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("authentication policy SQLite persistence", () => {
  it("migrates an existing installation to the legacy policy, which ordinary access refuses, without losing principals or history", () => {
    const path = databasePath();
    new SqliteStateStore(path).close();
    downgradeToMigration24(path);

    establishFixtureSecurity(path);
    const store = openStoreAt49(path);
    expect(store.schemaVersion()).toBe(49);
    expect(store.getPrincipal("owner-1")).toEqual({ id: "owner-1", kind: "owner", status: "active" });
    expect(store.getPrincipal("installation")).toEqual({ id: "installation", kind: "installation", status: "active" });
    expect(() => store.getAuthenticationPolicy()).toThrow("retired legacy mode");
    store.close();

    const database = unmanagedFixtureDatabase(path);
    expect(readStoredPolicy(database)).toEqual({ mode: "legacy", token: null, generation: 0 });
    database.pragma("foreign_keys = ON");
    expect(database.pragma("foreign_key_check")).toEqual([]);
    expect(database.prepare("SELECT principal_id, authentication_method FROM knowledge_history").all())
      .toEqual([{ principal_id: "owner-1", authentication_method: "owner_session" }]);
    expect(database.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'knowledge_history_record'").get())
      .toEqual({ name: "knowledge_history_record" });
    database.prepare(`
      INSERT INTO knowledge_history(project_id, record_kind, record_id, operation, previous_json, principal_id, authentication_method, revision, created_at)
      VALUES ('project-1', 'project', 'project-1', 'updated', NULL, 'installation', 'none', 2, ?)
    `).run(NOW);
    expect(() => database.prepare("INSERT INTO remote_principals(id, kind, status) VALUES ('x', 'robot', 'active')").run())
      .toThrow(/CHECK constraint/);
    expect(() => database.prepare("INSERT INTO knowledge_history(project_id, record_kind, record_id, operation, previous_json, principal_id, authentication_method, revision, created_at) VALUES ('project-1', 'project', 'project-1', 'updated', NULL, 'missing', 'none', 3, ?)").run(NOW))
      .toThrow(/FOREIGN KEY/);
    database.close();
  });

  it("starts a new installation in token mode without a token", () => {
    const store = new SqliteStateStore(databasePath());
    expect(store.getAuthenticationPolicy()).toEqual({ mode: "token", token: null, generation: 0 });
    expect(() => new AuthenticationService(store).assertStartupPolicy()).toThrow("auth token generate");
    store.close();
  });

  it("persists the token verifier across restarts and audits changes without the secret", () => {
    const path = databasePath();
    const first = new SqliteStateStore(path);
    const issued = new AuthenticationService(first).generateToken("local-cli");
    first.close();

    const reopened = new SqliteStateStore(path);
    const auth = new AuthenticationService(reopened);
    expect(holdsInstallationToken(reopened, issued.token)).toBe(true);
    expect(auth.status().token?.prefix).toBe(issued.status.token?.prefix);
    reopened.close();

    const database = unmanagedFixtureDatabase(path);
    const secret = issued.token.split("_").at(-1)!;
    const stored = database.prepare("SELECT value_json FROM controller_settings WHERE key = 'authentication'").get() as { value_json: string };
    const audit = database.prepare("SELECT event_type, actor, details_json FROM controller_audit_events WHERE event_type LIKE 'authentication.%'").all();
    expect(stored.value_json).not.toContain(secret);
    expect(JSON.stringify(audit)).not.toContain(secret);
    expect(audit).toEqual([{
      event_type: "authentication.token_generated",
      actor: "local-cli",
      details_json: JSON.stringify({ mode: "token", tokenPrefix: issued.status.token?.prefix, generation: 1 }),
    }]);
    database.close();
  });

  it("fails closed on a corrupted or missing policy instead of choosing a weaker mode", () => {
    const path = databasePath();
    new SqliteStateStore(path).close();
    const database = unmanagedFixtureDatabase(path);
    database.prepare("UPDATE controller_settings SET value_json = ? WHERE key = 'authentication'").run(JSON.stringify({ mode: "anything" }));
    database.close();

    expect(() => new SqliteStateStore(path)).toThrow(/authentication policy/);

    const raw = unmanagedFixtureDatabase(path);
    raw.exec("DELETE FROM controller_settings WHERE key = 'authentication'");
    raw.close();
    expect(() => new SqliteStateStore(path)).toThrow(/authentication policy/);
  });
});


/** The tables a saved policy touches, in mode open without a token. */
function policyDatabase() {
  const db = unmanagedFixtureDatabase(":memory:");
  // A pre-59 ledger: this minimal database has no `coordination_sessions`, so its
  // migration ledger stops before AUTHENTICATION_COORDINATION_STEP.
  db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE controller_settings(key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT);
    CREATE TABLE controller_audit_events(event_type TEXT, actor TEXT, details_json TEXT, created_at TEXT);
    CREATE TABLE remote_verification_requests(id TEXT PRIMARY KEY, requested_by TEXT, phase TEXT, updated_at TEXT);
    CREATE TABLE remote_verification_attempts(id TEXT PRIMARY KEY, request_id TEXT, phase TEXT);
    CREATE TABLE remote_verification_cancellations(request_id TEXT PRIMARY KEY, requested_at TEXT);`);
  db.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(AUTHENTICATION_COORDINATION_STEP - 1, NOW);
  db.prepare("INSERT INTO controller_settings VALUES ('authentication', ?, ?)").run(JSON.stringify({ mode: "open", token: null, generation: 0 }), NOW);
  return db;
}

it("rolls back next-start configuration and its audit when the atomic audit write fails", () => {
  const db = policyDatabase();
  try {
    const queries = new AuthenticationQueries(db), auth = new AuthenticationService(queries);
    auth.generateToken("fixture");
    const before = queries.getAuthenticationPolicy();
    db.exec(`CREATE TRIGGER refuse_mode_audit BEFORE INSERT ON controller_audit_events
      WHEN NEW.event_type = 'authentication.mode_selected' BEGIN SELECT RAISE(ABORT, 'audit refused'); END;`);
    expect(() => auth.setMode("token", "fixture")).toThrow("audit refused");
    expect(queries.getAuthenticationPolicy()).toEqual(before);
    expect(db.prepare("SELECT count(*) n FROM controller_audit_events").get()).toEqual({ n: 1 });
    expect(auth.status()).toMatchObject({ activeMode: "open", configuredMode: "open", restartRequired: false });
  } finally { db.close(); }
});

it.each([
  ["the choice of another mode", (auth: AuthenticationService) => auth.setMode("token", "fixture"), true],
  ["a rotated token", (auth: AuthenticationService) => auth.rotateToken("fixture"), true],
  ["the choice of the same mode", (auth: AuthenticationService) => auth.setMode("open", "fixture"), false],
] as const)("%s decides whether the installation's unstarted remote work is cancelled", (_label, change, cancels) => {
  const db = policyDatabase();
  try {
    const auth = new AuthenticationService(new AuthenticationQueries(db));
    auth.generateToken("fixture");
    const request = db.prepare("INSERT INTO remote_verification_requests VALUES (?, ?, ?, ?)"), attempt = db.prepare("INSERT INTO remote_verification_attempts VALUES (?, ?, ?)");
    for (const by of ["installation", "operator", "account-1"]) {
      request.run(`${by}-waiting`, by, "pending", NOW);
      for (const phase of ["assigned", "running"]) { request.run(`${by}-${phase}`, by, "assigned", NOW); attempt.run(`${by}-${phase}`, `${by}-${phase}`, phase); }
    }
    change(auth);
    // Work that began goes on, and so does the work of an account or of the operator in better-auth mode.
    expect(db.prepare("SELECT id FROM remote_verification_requests WHERE phase = 'cancelled'").pluck().all()).toEqual(cancels ? ["installation-waiting"] : []);
    expect(db.prepare("SELECT request_id FROM remote_verification_cancellations ORDER BY request_id").pluck().all()).toEqual(cancels ? ["installation-assigned", "installation-waiting"] : []);
  } finally { db.close(); }
});
