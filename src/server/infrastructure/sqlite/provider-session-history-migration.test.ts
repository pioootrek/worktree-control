// test-tier: heavy (durable SQLite migrations)
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { LEGACY_INSTALLATION_ACTOR, TRUSTED_INSTALLATION, legacyOwnerActor, legacyOwnerAuthority, seedLegacyOwnerRecovery } from "./fixtures/legacy-identity";
import { establishFixtureSecurity, resumeFixtureSecurity, openProtectedUpgradeFixture } from "./fixtures/protected-security";
import { createFencedDatabase, openStoreAt, openStoreAt49 } from "./fixtures/released-schema";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { IdentityService } from "@/server/modules/identity";
import { exportKnowledgeProject, importKnowledgeProject } from "@/server/modules/knowledge";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { SqliteStateStore } from "./sqlite-state-store";
import { providerSessionHistoryChecksum, providerSessionHistoryMigration } from "./provider-session-history-migration";
import { rebuildTable } from "./verification-project-migration";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function directory() {
  const root = mkdtempSync(join(tmpdir(), "provider-history-")); roots.push(root);
  mkdirSync(join(root, "data"), { mode: 0o700 });
  return { root, path: join(root, "data", "state.sqlite3") };
}
function raw<T>(path: string, operation: (db: Database.Database) => T): T {
  const db = unmanagedFixtureDatabase(path); try { return operation(db); } finally { db.close(); }
}
function genuine38() {
  const f = directory();
  raw(f.path, db => {
    db.exec(readFileSync(new URL("./fixtures/schema-v38.sql", import.meta.url), "utf8"));
    db.exec(`INSERT INTO remote_principals VALUES('owner','owner','active'),('agent','agent','active');
      INSERT INTO knowledge_projects VALUES('kept','Kept','active',1,'2026-10-28T00:00:00.000Z','2026-10-28T00:00:00.000Z');
      INSERT INTO knowledge_project_grants VALUES('owner','kept','["knowledge:read","knowledge:write"]',NULL);
      INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at)
        VALUES('kept-task','kept','Kept','Content','open','now',1,'owner','2026-10-28T00:00:00.000Z','2026-10-28T00:00:00.000Z');`);
    for (const [id, principal, method] of [[7, "owner", "owner_session"], [19, "agent", "agent_token"], [31, "owner", "none"]]) {
      db.prepare(`INSERT INTO knowledge_history(id,project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at)
        VALUES(?,'kept','task','kept-task','created',NULL,?,?,1,'2026-10-28T00:00:00.000Z')`).run(id, principal, method);
    }
    // Preserve an advanced AUTOINCREMENT watermark, including deleted history IDs.
    db.exec("UPDATE sqlite_sequence SET seq=99 WHERE name='knowledge_history'");
  });
  return f;
}
const preserved = (db: Database.Database) => Object.fromEntries(["knowledge_history", "knowledge_tasks", "remote_principals",
  "principal_credentials", "knowledge_project_grants", "knowledge_role_bindings", "authentication_provider_subjects"]
  .map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));

describe("provider session history migration 39", () => {
  it("creates recognized fresh storage with provider storage revision 1 and honest history method", () => {
    const f = directory(), store = new SqliteStateStore(f.path);
    try {
      expect(store.schemaVersion()).toBe(60);
      expect(store.authenticationProviderStorage().storageRevision).toBe(3);
    } finally { store.close(); }
    raw(f.path, db => {
      expect(inspectSchema(db)).toEqual({ version: 60, fresh: false });
      expect(db.prepare("SELECT name,checksum FROM schema_migrations WHERE version=39").get())
        .toEqual({ name: providerSessionHistoryMigration.name, checksum: providerSessionHistoryChecksum });
      expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='knowledge_history'").get()).toMatchObject({ sql: expect.stringContaining("'provider_session'") });
      expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='knowledge_import_batches'").get()).toMatchObject({ sql: expect.not.stringContaining("'provider_session'") });
    });
  });

  it("atomically upgrades genuine 38, preserving all rows, old registry entries, indexes and the deleted-ID watermark", async () => {
    const f = genuine38();
    const before = raw(f.path, db => {
      expect(inspectSchema(db).version).toBe(38);
      return { rows: preserved(db), registry: db.prepare("SELECT * FROM schema_migrations ORDER BY version").all(),
        indexes: db.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='knowledge_history' ORDER BY name").all() };
    });
    raw(f.path, db => {
      expect(() => initializeSchema(db, false, () => { throw new Error("late failure"); })).toThrow("late failure");
      expect(inspectSchema(db).version).toBe(38);
      expect(preserved(db)).toEqual(before.rows);
      expect(db.prepare("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before.registry);
      expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_history'").get()).toEqual({ seq: 99 });
    });
    const backups = join(f.root, "backups");
    const store = await openProtectedUpgradeFixture(f.path, { backupDirectory: backups,
      applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") });
    store.close();
    const [backup] = readdirSync(backups);
    expect(backup).toMatch(/^pre-establishment-v38-/);
    expect(JSON.parse(readFileSync(join(backups, backup!, "manifest.json"), "utf8")).database.schemaVersion).toBe(38);
    raw(f.path, db => {
      expect(inspectSchema(db).version).toBe(49);
      expect(preserved(db)).toEqual(before.rows);
      expect(db.prepare("SELECT * FROM schema_migrations WHERE version<=38 ORDER BY version").all()).toEqual(before.registry);
      expect(db.prepare("SELECT name,sql FROM sqlite_master WHERE type='index' AND tbl_name='knowledge_history' ORDER BY name").all()).toEqual(before.indexes);
      const inserted = db.prepare(`INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,principal_id,authentication_method,revision,created_at)
        VALUES('kept','task','kept-task','updated','owner','provider_session',2,'2026-10-29T00:00:00.000Z')`).run();
      expect(inserted.lastInsertRowid).toBe(100);
    });
    // Restore the genuine old snapshot through the supported restore path; resume and the explicit upgrade make it current.
    const restoredPath = join(f.root, "restored38", "state.sqlite3");
    restoreControllerBackup(join(backups, backup!), restoredPath);
    await resumeFixtureSecurity(restoredPath);
    const restored = new SqliteStateStore(restoredPath);
    try { expect(restored.schemaVersion()).toBe(60); } finally { restored.close(); }
    raw(restoredPath, db => {
      const after=preserved(db);
      for(const table of ["knowledge_history","knowledge_tasks","authentication_provider_subjects"])expect(after[table]).toEqual(before.rows[table]);
      // The explicit upgrade writes the reserved operator author after every restored principal (56) and converts the owner to a human account with its ID (57).
      expect(after.remote_principals).toEqual([...(before.rows.remote_principals as Array<{kind:string}>).map(row=>row.kind==="owner"?{...row,kind:"human"}:row),{id:"operator",kind:"operator",status:"active"}]);
      expect(after.knowledge_project_grants).toEqual(before.rows.knowledge_project_grants.map((grant:unknown)=>({...grant as object,revoked_at:expect.any(String)})));
      expect(after.principal_credentials).toEqual([]);
      expect(db.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_history'").get()).toEqual({seq:99});
    });
  });

  it.each(["checksum", "constraint", "import-constraint"])("refuses malformed %s storage before writes", kind => {
    const f = directory(); new SqliteStateStore(f.path).close();
    raw(f.path, db => {
      if (kind === "checksum") db.exec("UPDATE schema_migrations SET checksum='bad' WHERE version=39");
      else {
        const table = kind === "constraint" ? "knowledge_history" : "knowledge_import_batches";
        db.pragma("foreign_keys = OFF");
        // Step 56 extends the column's list with the local provenance methods; the tamper still drops provider_session.
        if (kind === "constraint") rebuildTable(db, table,
          "CHECK(authentication_method IN ('owner_session', 'agent_token', 'worker_token', 'installation_token', 'none', 'provider_session', 'local_socket', 'local_lock'))",
          "CHECK(authentication_method IN ('owner_session', 'agent_token', 'worker_token', 'installation_token', 'none', 'local_socket', 'local_lock'))");
        else rebuildTable(db, table, "'legacy_unknown'))", "'legacy_unknown', 'provider_session'))");
      }
    });
    const bytes = readFileSync(f.path);
    expect(() => new SqliteStateStore(f.path)).toThrow(/unrecognized database schema/);
    expect(readFileSync(f.path)).toEqual(bytes);
  });

  it("retains the deleted-ID watermark even when every old history row was deleted", () => {
    const f = genuine38();
    raw(f.path, db => {
      db.exec("DELETE FROM knowledge_history");
      initializeSchema(db, false);
      const result = db.prepare(`INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,principal_id,authentication_method,revision,created_at)
        VALUES('kept','task','kept-task','updated','owner','provider_session',2,'2026-10-29T00:00:00.000Z')`).run();
      expect(result.lastInsertRowid).toBe(100);
    });
  });

  it("round-trips provider history through full backup/restore and authorized logical export/import", async () => {
    const f = genuine38();
    establishFixtureSecurity(f.path);
    // The released owner recovers a session (test-only legacy seed of the retired recovery) and writes as it, with its owner-session provenance.
    const store = openStoreAt49(f.path), session = seedLegacyOwnerRecovery(ownedFixtureDatabase(store)), actor = legacyOwnerActor(session);
    const identity = legacyOwnerAuthority(identityFor(store), session);
    const knowledge = new LegacyKnowledgeContentService(store, identity);
    const task = knowledge.createTask("kept", { title: "New", description: "Kept" }, { idempotencyKey: "new" }, actor);
    // The real-provider suite writes this method through the public application; here verify persistence formats.
    store.close();
    raw(f.path, db => db.prepare("UPDATE knowledge_history SET authentication_method='provider_session' WHERE record_id=?").run(task.value.id));
    const reopened = openStoreAt49(f.path), backup = join(f.root, "new-backup");
    const exported = join(f.root, "logical-export");
    try {
      // The owner session held every Knowledge permission, export included, without a grant row.
      exportKnowledgeProject(reopened, legacyOwnerAuthority(identityFor(reopened), session), "kept", exported, join(f.root, "attachments"), actor, { applicationVersion: "test" });
      await createControllerBackup(reopened, backup, { applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") });
    } finally { reopened.close(); }
    const restoredPath = join(f.root, "restored39", "state.sqlite3");
    restoreControllerBackup(backup, restoredPath);
    await resumeFixtureSecurity(restoredPath);
    const restored = new SqliteStateStore(restoredPath);
    try {
      expect(restored.schemaVersion()).toBe(60);
      expect(restored.listHistory("kept", "task", task.value.id, 25, 0).items[0]?.authenticationMethod).toBe("provider_session");
    } finally { restored.close(); }
    // The importing installation is at 56, the last schema whose principals may be owners (step 57 retired them); its installation actor imports.
    createFencedDatabase(join(f.root, "logical.sqlite3"), 56);
    const target = openStoreAt(join(f.root, "logical.sqlite3"), 56);
    try {
      const targetIdentity = identityFor(target);
      // Logical import requires explicit existing historical IDs and creates no identities or grants. The owner row is written as a released build left it.
      ownedFixtureDatabase(target).prepare("INSERT INTO remote_principals(id,kind,status) VALUES('owner','owner','revoked')").run();
      target.savePrincipal({ id: "agent", kind: "agent", status: "revoked" }, "fixture");
      importKnowledgeProject(target, targetIdentity, exported, join(f.root, "target-attachments"), LEGACY_INSTALLATION_ACTOR);
      expect(target.listHistory("kept", "task", task.value.id, 25, 0).items[0]?.authenticationMethod).toBe("provider_session");
    } finally { target.close(); }
  });
});
const identityFor = (store: SqliteStateStore) => new IdentityService(store, undefined, undefined, undefined, TRUSTED_INSTALLATION);
