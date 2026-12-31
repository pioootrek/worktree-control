// test-tier: heavy (durable SQLite backups)
import { resumeFixtureSecurity } from "./infrastructure/sqlite/fixtures/protected-security";
import * as fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "./sqlite-store";
import { OwnedSqliteDatabase } from "./infrastructure/sqlite";
import { createControllerBackup, restoreControllerBackup } from "./controller-backup";
import { maintenanceBackupCategory } from "./maintenance-backup-failure";
import Database from "better-sqlite3";
import { initializeSchema } from "./infrastructure/sqlite/migrations";
import { inspectSchema } from "./infrastructure/sqlite/schema-inspection";
import { configureDurability } from "./infrastructure/sqlite/database-validation";
import { hashFile, parseManifest, validateBackup, validateSnapshot } from "./infrastructure/sqlite/backup-validation";
import { applyRegistryMigration } from "./infrastructure/sqlite/migration-registry";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { ANONYMOUS_INSTALLATION_CREDENTIAL_ID, COORDINATION_SESSION_COLUMNS, COORDINATION_SESSION_LIMITS } from "./infrastructure/sqlite/coordination-session-migration";
import { AuthenticationService } from "./modules/authentication";
import { addKnowledgeProject, addRegistration } from "../../tests/support/stored-state";
import { tokenModeIdentity } from "./infrastructure/sqlite/fixtures/token-mode-identity";
import { KnowledgeAttachmentService } from "./modules/knowledge/legacy-attachment-fixture";
import { LegacyKnowledgeContentService } from "./modules/knowledge/legacy-content-fixture";

// Spyable `node:fs`, for the host faults below.
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

const cleanups: Array<() => void> = []; afterEach(() => { vi.restoreAllMocks(); cleanups.splice(0).reverse().forEach(fn => fn()); });
function root() { const value=mkdtempSync(join(tmpdir(),"controller-backup-")); cleanups.push(()=>rmSync(value,{recursive:true,force:true})); return value; }

async function interruptedRestoreFixture(committed: boolean) {
  const directory = root(), backupPath = join(directory, "backup"), databasePath = join(directory, "restored.sqlite3");
  const source = new SqliteStateStore(join(directory, "source.sqlite3"));
  try {
    addRegistration(source, {name:"Recovered",repositoryPath:join(directory,"repo"),port:3456,executable:"pnpm",args:["dev"]});
    await createControllerBackup(source, backupPath, {applicationVersion:"test",attachmentDirectory:join(directory,"source-attachments")});
  } finally { source.close(); }
  const interrupted = new OwnedSqliteDatabase(databasePath, true);
  const marker = readFileSync(`${databasePath}.initializing`);
  interrupted.close();
  if (committed) {
    new SqliteStateStore(databasePath).close();
    // Recreate the same-inode marker left by interruption between COMMIT and cleanup.
    writeFileSync(`${databasePath}.initializing`, marker, {mode:0o600});
  }
  // A cold rollback journal still belongs to the database being replaced.
  writeFileSync(`${databasePath}-journal`, Buffer.alloc(512), {mode:0o600});
  return {directory, backupPath, databasePath, marker};
}

describe("controller backup", () => {
  it.each([false, true])("restores over interrupted initialization and reopens without stale sidecars (committed=%s)", async committed => {
    const {backupPath, databasePath} = await interruptedRestoreFixture(committed);
    restoreControllerBackup(backupPath, databasePath);
    expect(existsSync(`${databasePath}.initializing`)).toBe(false);
    expect(existsSync(`${databasePath}-journal`)).toBe(false);
    await resumeFixtureSecurity(databasePath);
    const restored = new SqliteStateStore(databasePath);
    try {
      expect(restored.listProjects().map(project => project.name)).toEqual(["Recovered"]);
      expect(restored.getAuthenticationPolicy().mode).toBe("token");
    } finally { restored.close(); }
    expect(existsSync(`${databasePath}.owner.lock`)).toBe(false);
  });

  it("preserves the original initialization marker and journal if target preflight fails", async () => {
    const {directory, backupPath, databasePath, marker} = await interruptedRestoreFixture(false);
    const original = readFileSync(databasePath), journal = readFileSync(`${databasePath}-journal`);
    writeFileSync(join(directory,"missing-parent"), "not a directory", {mode:0o600});
    expect(() => restoreControllerBackup(backupPath, databasePath, join(directory,"missing-parent","attachments"))).toThrow();
    expect(readFileSync(databasePath)).toEqual(original);
    expect(readFileSync(`${databasePath}.initializing`)).toEqual(marker);
    expect(readFileSync(`${databasePath}-journal`)).toEqual(journal);
    expect(existsSync(`${databasePath}.owner.lock`)).toBe(false);
    const retried = new SqliteStateStore(databasePath);
    try { expect(retried.getAuthenticationPolicy().mode).toBe("token"); }
    finally { retried.close(); }
  });

  it("creates a verified SQLite snapshot and restores it only after validating the manifest", async () => {
    const directory=root(), databasePath=join(directory,"state.sqlite3"), backupPath=join(directory,"backup");
    const store=new SqliteStateStore(databasePath); addRegistration(store, {name:"Before",repositoryPath:join(directory,"repo"),port:3456,executable:"pnpm",args:["dev"]});
    const manifest=await createControllerBackup(store, backupPath, { applicationVersion:"test-version", attachmentDirectory:join(directory,"attachments") });
    expect(manifest).toMatchObject({formatVersion:1,applicationVersion:"test-version",database:{file:"state.sqlite3",schemaVersion:64}});
    expect(existsSync(join(backupPath,"state.sqlite3"))).toBe(true); store.close();
    const changed=new SqliteStateStore(databasePath); addRegistration(changed, {name:"After",repositoryPath:join(directory,"repo-2"),port:3457,executable:"pnpm",args:["dev"]}); changed.close();
    restoreControllerBackup(backupPath,databasePath);
    await resumeFixtureSecurity(databasePath); const restored=new SqliteStateStore(databasePath); expect(restored.listProjects().map(p=>p.name)).toEqual(["Before"]); restored.close();
    const manifestPath=join(backupPath,"manifest.json"); const source=readFileSync(manifestPath,"utf8"); writeFileSync(manifestPath,source.replace(/"sha256":\s*"[a-f0-9]+"/, '"sha256":"'+"0".repeat(64)+'"'));
    expect(()=>restoreControllerBackup(backupPath,databasePath)).toThrow(/integrity/i);
  });

  it("refuses a snapshot above the ceiling it names, and accepts it at the default ceiling, the supported schema", async () => {
    const directory=root(), databasePath=join(directory,"state.sqlite3");
    const source=new Database(databasePath); cleanups.push(()=>source.close());
    chmodSync(databasePath,0o600); configureDurability(source);
    initializeSchema(source,true,current=>{inspectSchema(current,64);},{target:64});
    const snapshots={backup:async(destination:string)=>{await source.backup(destination);}};
    const options={applicationVersion:"test-version",attachmentDirectory:join(directory,"attachments")};
    // At ceiling 49: refused at the snapshot's inspection, and the staging tree is removed.
    await expect(createControllerBackup(snapshots,join(directory,"at-49"),{...options,schemaCeiling:49})).rejects.toThrow();
    expect(readdirSync(directory).filter(name=>name.includes("at-49"))).toEqual([]);
    // At the default ceiling (64) it is accepted and validates; a lower ceiling, the historical 60 included, refuses its manifest.
    const manifest=await createControllerBackup(snapshots,join(directory,"default"),options);
    expect(manifest).toMatchObject({formatVersion:1,database:{file:"state.sqlite3",schemaVersion:64}});
    expect(()=>validateBackup(join(directory,"default"),parseManifest(manifest),true)).not.toThrow();
    expect(()=>parseManifest(manifest,63)).toThrow(/Unsupported or invalid backup manifest/);
    expect(()=>parseManifest(manifest,61)).toThrow(/Unsupported or invalid backup manifest/);
    expect(()=>parseManifest(manifest,60)).toThrow(/Unsupported or invalid backup manifest/);
    expect(()=>parseManifest(manifest,59)).toThrow(/Unsupported or invalid backup manifest/);
    expect(()=>parseManifest(manifest,58)).toThrow(/Unsupported or invalid backup manifest/);
    expect(()=>parseManifest(manifest,57)).toThrow(/Unsupported or invalid backup manifest/);
    expect(()=>parseManifest(manifest,56)).toThrow(/Unsupported or invalid backup manifest/);
    // A store of this release backs up at 64 whether or not the ceiling is named.
    const supported=new SqliteStateStore(join(directory,"supported.sqlite3")); cleanups.push(()=>supported.close());
    expect(await createControllerBackup(supported,join(directory,"supported"),{...options,schemaCeiling:64})).toMatchObject({database:{schemaVersion:64}});
  }, 30_000);

  /** A database at `version`: the public 0.1.1 baseline (28), the released 49, or 50 to 64 migrated from 49 with the marker pending. */
  function versioned(path: string, version: number): void {
    const database = unmanagedFixtureDatabase(path);
    try {
      if (version === 28) {
        database.exec(readFileSync(new URL("./infrastructure/sqlite/fixtures/schema-v26.sql", import.meta.url), "utf8"));
        database.exec(`CREATE INDEX IF NOT EXISTS knowledge_import_sources_target ON knowledge_import_sources(project_id,target_kind,target_id);
          INSERT INTO schema_migrations(version,applied_at) VALUES(27,'2026-11-01T00:00:00.000Z')`);
        applyRegistryMigration(database);
      } else {
        initializeSchema(database, true, current => { inspectSchema(current, 49); }, { target: 49 });
        if (version > 49) initializeSchema(database, false, current => { inspectSchema(current, version); }, { target: version });
      }
    } finally { database.close(); }
    chmodSync(path, 0o600);
  }
  it.each([28, 49, 64])("verifies and restores a schema-%i snapshot at the default ceiling, without requiring a witness or a complete marker", async version => {
    const directory = root(), source = join(directory, "source.sqlite3"), backup = join(directory, "backup"), target = join(directory, "restored", "state.sqlite3");
    versioned(source, version);
    const reader = new Database(source, { readonly: true, fileMustExist: true }); cleanups.push(() => reader.close());
    const manifest = await createControllerBackup({ backup: async destination => { await reader.backup(destination); } }, backup, { applicationVersion: "test", attachmentDirectory: join(directory, "attachments") });
    expect(manifest.database.schemaVersion).toBe(version);
    expect(() => validateBackup(backup, parseManifest(manifest), true)).not.toThrow();
    if (version >= 50) {
      const copy = new Database(join(backup, "state.sqlite3"), { readonly: true, fileMustExist: true });
      try { expect(copy.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending"); } finally { copy.close(); }
    }
    restoreControllerBackup(backup, target);
    const restored = new Database(target, { readonly: true, fileMustExist: true });
    try { expect(inspectSchema(restored).version).toBe(version); } finally { restored.close(); }
  }, 30_000);
  it.each([50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63])("backs up a schema-%i snapshot only at a lower ceiling: the default and an explicit 64 neither create, verify nor restore one", async version => {
    const directory = root(), source = join(directory, "source.sqlite3"), backup = join(directory, "backup"), target = join(directory, "restored", "state.sqlite3");
    versioned(source, version);
    const reader = new Database(source, { readonly: true, fileMustExist: true }); cleanups.push(() => reader.close());
    const create = (destination: string, schemaCeiling?: number) => createControllerBackup({ backup: async file => { await reader.backup(file); } }, destination,
      { applicationVersion: "test", attachmentDirectory: join(directory, "attachments"), schemaCeiling });
    const refusal = new RegExp(`^Unsupported backup database: schema ${version} is an unreleased intermediate schema`);
    // At its own step the snapshot is recognised and validated, with its marker pending.
    const manifest = await create(backup, version), snapshot = join(backup, "state.sqlite3");
    expect(manifest.database.schemaVersion).toBe(version);
    expect(() => validateBackup(backup, parseManifest(manifest, version), true, version)).not.toThrow();
    const copy = new Database(snapshot, { readonly: true, fileMustExist: true });
    try {
      expect(inspectSchema(copy, version)).toEqual({ version, fresh: false });
      expect(copy.prepare("SELECT state FROM upgrade_marker").pluck().get()).toBe("pending");
    } finally { copy.close(); }
    for (const ceiling of [undefined, 64]) {
      const failed = await create(join(directory, "refused"), ceiling).then(() => undefined, (error: unknown) => error as Error);
      expect(failed?.message).toMatch(refusal);
      expect(maintenanceBackupCategory(failed)).toBe("validation");
      // The manifest is judged by its structure alone; its snapshot is what is refused.
      const parsed = parseManifest(manifest, ceiling);
      expect(parsed.database.schemaVersion).toBe(version);
      expect(() => validateSnapshot(snapshot, parsed, ceiling)).toThrow(refusal);
      expect(() => validateBackup(backup, parsed, true, ceiling)).toThrow(refusal);
    }
    expect(readdirSync(directory).filter(name => name.includes("refused"))).toEqual([]);
    // Nothing of the copy is installed or staged, and the copy stays as it was taken.
    expect(() => restoreControllerBackup(backup, target)).toThrow(refusal);
    expect(existsSync(dirname(target)) ? readdirSync(dirname(target)).filter(name => name.includes("state.sqlite3")) : []).toEqual([]);
    expect(hashFile(snapshot)).toEqual({ size: manifest.database.size, sha256: manifest.database.sha256 });
  }, 30_000);
  describe("at schema 64, with coordination sessions", () => {
    const INSERT_SESSION = `INSERT INTO coordination_sessions(${COORDINATION_SESSION_COLUMNS.join(",")}) VALUES(${COORDINATION_SESSION_COLUMNS.map(column => `@${column}`).join(",")})`;
    const L = COORDINATION_SESSION_LIMITS, T0 = Date.now();
    const sessions = (database: Database.Database) => database.prepare("SELECT * FROM coordination_sessions ORDER BY id").all();
    /** A valid row of every accepted path, as the table's CHECKs require: unused unless overridden. */
    function rows(installation: string, policyGeneration: number, tokenId: string): Array<Record<string, unknown>> {
      const base = (n: number, binding: Record<string, unknown>, deadlines: Record<string, unknown> = {}) => ({
        id: `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`, generation: 1, verifier: n.toString(16).repeat(64).slice(0, 64), installation_id: installation,
        policy_generation: policyGeneration, ...binding, created_at: T0, first_used_at: null, last_activity_at: null, expires_at: T0 + L.firstUse, closed_at: null, retain_until: null, ...deadlines,
      });
      return [
        base(1, { mode: "open", listener: "api", actor_kind: "installation", account_id: null, path: "anonymous_installation", credential_id: ANONYMOUS_INSTALLATION_CREDENTIAL_ID, credential_generation: 0 }),
        // The active credential: the installation's current token, used and open, unexpired at the backup.
        base(2, { mode: "token", listener: "mcp", actor_kind: "installation", account_id: null, path: "installation_token", credential_id: tokenId, credential_generation: 1 },
          { first_used_at: T0, last_activity_at: T0 + 10, expires_at: T0 + 3_600_000 }),
        base(3, { mode: "better-auth", listener: "api", actor_kind: "human", account_id: "alice", path: "provider_session", credential_id: "provider-session-1", credential_generation: 2 }),
        base(4, { mode: "better-auth", listener: "mcp", actor_kind: "agent", account_id: "agent-1", path: "agent_token", credential_id: "0123456789abcdef-0123456789abcdef-01", credential_generation: 3 }),
        // The unix operator's close receipt, retained exactly the close retention.
        base(5, { mode: "token", listener: "unix", actor_kind: "operator", account_id: null, path: "operator_unix", credential_id: null, credential_generation: null },
          { closed_at: T0 + 1, retain_until: T0 + 1 + L.closeRetention }),
      ];
    }

    it("backs up a session of every path, the active credential and the operator's close receipt included, and the restore with the protected resume quarantines them all", async () => {
      const directory = root(), databasePath = join(directory, "state.sqlite3"), backupPath = join(directory, "backup"), target = join(directory, "restored", "state.sqlite3");
      const store = new SqliteStateStore(databasePath);
      let seeded: Array<Record<string, unknown>> = [];
      try {
        addRegistration(store, {name:"Kept",repositoryPath:join(directory,"repo"),port:3456,executable:"pnpm",args:["dev"]});
        new AuthenticationService(store).generateToken("local-cli");
        const policy = store.getAuthenticationPolicy(), database = ownedFixtureDatabase(store);
        const installation = database.prepare("SELECT installation FROM security_checkpoint").pluck().get() as string;
        seeded = rows(installation, policy.generation, policy.token!.id);
        for (const row of seeded) database.prepare(INSERT_SESSION).run(row);
        expect(sessions(database)).toEqual(seeded);
        const manifest = await createControllerBackup(store, backupPath, { applicationVersion: "test", attachmentDirectory: join(directory, "attachments") });
        expect(manifest.database.schemaVersion).toBe(64);
        expect(() => validateBackup(backupPath, parseManifest(manifest), true)).not.toThrow();
      } finally { store.close(); }
      // The snapshot holds every session as it was written.
      const snapshot = new Database(join(backupPath, "state.sqlite3"), { readonly: true, fileMustExist: true });
      try { expect(sessions(snapshot)).toEqual(seeded); } finally { snapshot.close(); }
      restoreControllerBackup(backupPath, target);
      const restoredRaw = new Database(target, { readonly: true, fileMustExist: true });
      try { expect(sessions(restoredRaw)).toEqual(seeded); } finally { restoredRaw.close(); }
      await resumeFixtureSecurity(target);
      const restored = new SqliteStateStore(target);
      try {
        expect(restored.schemaVersion()).toBe(64);
        expect(restored.listProjects().map(project => project.name)).toEqual(["Kept"]);
        expect(sessions(ownedFixtureDatabase(restored))).toEqual([]);
      } finally { restored.close(); }
      const reopened = new Database(target, { readonly: true, fileMustExist: true });
      try { expect(inspectSchema(reopened).version).toBe(64); } finally { reopened.close(); }
    }, 30_000);

    it("refuses a snapshot whose session the CHECK admits but validation does not (257 astral characters, 514 UTF-16 units), and restores nothing", async () => {
      const directory = root(), backupPath = join(directory, "backup"), target = join(directory, "restored", "state.sqlite3");
      const store = new SqliteStateStore(join(directory, "state.sqlite3"));
      const manifest = await createControllerBackup(store, backupPath, { applicationVersion: "test", attachmentDirectory: join(directory, "attachments") }).finally(() => store.close());
      const snapshotPath = join(backupPath, "state.sqlite3"), snapshot = unmanagedFixtureDatabase(snapshotPath);
      try {
        const [, , provider] = rows("b".repeat(64), 0, "11111111-2222-4333-8444-555555555555");
        snapshot.prepare(INSERT_SESSION).run({ ...provider, credential_id: "\u{1F600}".repeat(257) });
        expect(snapshot.prepare("SELECT length(credential_id) AS points,length(CAST(credential_id AS BLOB)) AS bytes FROM coordination_sessions").all()).toEqual([{ points: 257, bytes: 1028 }]);
      } finally { snapshot.close(); }
      // The manifest names the changed snapshot, so only the session's shape is wrong.
      const updated = { ...manifest, database: { ...manifest.database, ...hashFile(snapshotPath) } };
      writeFileSync(join(backupPath, "manifest.json"), JSON.stringify(updated));
      const shape = "SQLite application invariant failed (coordination session shape); startup stopped.";
      expect(() => validateSnapshot(snapshotPath, parseManifest(updated))).toThrow(shape);
      expect(() => validateBackup(backupPath, parseManifest(updated))).toThrow(shape);
      expect(() => restoreControllerBackup(backupPath, target)).toThrow(/coordination session shape/);
      const restoredDirectory = dirname(target);
      expect(existsSync(restoredDirectory) ? readdirSync(restoredDirectory).filter(name => name.includes("state.sqlite3")) : []).toEqual([]);
    }, 30_000);
  });

  it("refuses a schema-65 manifest and snapshot at the default ceiling", async () => {
    const directory = root(), source = join(directory, "source.sqlite3"), backup = join(directory, "backup");
    versioned(source, 64);
    const reader = new Database(source, { readonly: true, fileMustExist: true }); cleanups.push(() => reader.close());
    const manifest = await createControllerBackup({ backup: async destination => { await reader.backup(destination); } }, backup, { applicationVersion: "test", attachmentDirectory: join(directory, "attachments") });
    expect(() => parseManifest({ ...manifest, database: { ...manifest.database, schemaVersion: 65 } })).toThrow(/Unsupported or invalid backup manifest/);
    const snapshot = unmanagedFixtureDatabase(join(backup, "state.sqlite3"));
    try { snapshot.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(65,'2026-11-16T00:00:00.000Z','future','future')").run(); } finally { snapshot.close(); }
    expect(() => validateSnapshot(join(backup, "state.sqlite3"), { ...manifest, database: { ...manifest.database } })).toThrow(/Unsupported or unrecognized database schema/);
    expect(() => restoreControllerBackup(backup, join(directory, "restored", "state.sqlite3"))).toThrow();
  }, 30_000);

  describe("the category of a failure", () => {
    /** A store, its options and a private backup directory; `failed` returns what a backup to `name` throws. */
    function fixture() {
      const directory = root(), backups = join(directory, "backups"), attachments = join(directory, "attachments");
      mkdirSync(backups, { mode: 0o700 });
      const store = new SqliteStateStore(join(directory, "state.sqlite3")); cleanups.push(() => store.close());
      const options = { applicationVersion: "test", attachmentDirectory: attachments };
      const backup = (destination: string, source: { backup(file: string): Promise<void> } = store, more = {}) => createControllerBackup(source, destination, { ...options, ...more });
      const failed = async (...args: Parameters<typeof backup>): Promise<unknown> => { try { await backup(...args); } catch (error) { return error; } throw new Error("expected a failure"); };
      return { directory, backups, attachments, store, backup, failed };
    }
    const coded = (code: string) => Object.assign(new Error(`${code}: fixture fault`), { code });

    it("is the destination for an open directory, a file in its place, a path below a file and an existing entry, and changes none of them", async () => {
      const { directory, backups, backup, failed } = fixture(), file = join(directory, "file");
      writeFileSync(file, "operator file", { mode: 0o600 });
      chmodSync(backups, 0o755);
      const open = await failed(join(backups, "backup"));
      expect(open).toMatchObject({ message: expect.stringContaining("Unsafe data path or permissions") });
      expect(maintenanceBackupCategory(open)).toBe("destination");
      expect(statSync(backups).mode & 0o777).toBe(0o755);
      for (const destination of [join(file, "backup"), join(file, "below", "backup"), file]) expect(maintenanceBackupCategory(await failed(destination)), destination).toBe("destination");
      expect(readFileSync(file, "utf8")).toBe("operator file");
      expect(readdirSync(backups)).toEqual([]);
      // The required mode is enough.
      chmodSync(backups, 0o700);
      expect(await backup(join(backups, "backup"))).toMatchObject({ formatVersion: 1 });
      expect(maintenanceBackupCategory(await failed(join(backups, "backup")))).toBe("destination");
      expect(readdirSync(backups)).toEqual(["backup"]);
    }, 30_000);

    it("is capacity or io by the host's code, unknown without evidence and validation for a refused snapshot, with the failure thrown as it was", async () => {
      const { backups, backup, failed } = fixture(), destination = join(backups, "backup");
      for (const [error, category] of [[coded("SQLITE_FULL"), "capacity"], [coded("EIO"), "io"], [new Error("ENOSPC in a message only"), "unknown"]] as const) {
        const thrown = await failed(destination, { backup: async () => { throw error; } });
        expect(thrown).toBe(error);
        expect(maintenanceBackupCategory(thrown)).toBe(category);
      }
      expect(maintenanceBackupCategory(await failed(destination, { backup: async file => { writeFileSync(file, "not a database".repeat(100)); } }))).toBe("validation");
      // The installation's schema is above this ceiling.
      expect(maintenanceBackupCategory(await failed(destination, undefined, { schemaCeiling: 49 }))).toBe("validation");
      // A host fault while the manifest is made durable or the tree is synchronised is not a verdict on the backup.
      const fault = coded("EIO");
      vi.spyOn(fs, "fsyncSync").mockImplementation(() => { throw fault; });
      const thrown = await failed(destination);
      vi.restoreAllMocks();
      expect(thrown).toBe(fault);
      expect(maintenanceBackupCategory(thrown)).toBe("io");
      expect(readdirSync(backups)).toEqual([]);
      expect(await backup(destination)).toMatchObject({ formatVersion: 1 });
    }, 30_000);

    it("keeps the first failure as the cause when the staging directory cannot be removed", async () => {
      const { backups, backup, failed } = fixture(), destination = join(backups, "backup"), first = coded("SQLITE_FULL"), cleanup = coded("EIO"), remove = fs.rmSync;
      vi.spyOn(fs, "rmSync").mockImplementation((path, options) => { if (String(path).includes(".partial-")) throw cleanup; remove(path, options); });
      const thrown = await failed(destination, { backup: async () => { throw first; } });
      vi.restoreAllMocks();
      expect(thrown).toBeInstanceOf(AggregateError);
      expect(thrown).toMatchObject({ cause: first, errors: [first, cleanup] });
      expect((thrown as Error).message).not.toContain("fixture fault");
      expect(maintenanceBackupCategory(thrown)).toBe("capacity");
      // What stays is a hidden partial directory; the next backup is unaffected by it.
      expect(readdirSync(backups)).toEqual([expect.stringMatching(/^\.backup\.partial-/)]);
      expect(await backup(destination)).toMatchObject({ formatVersion: 1 });
    }, 30_000);

    it("is validation for a stored attachment that is missing or changed, and io for one that cannot be read", async () => {
      const { backups, attachments, store, backup, failed } = fixture(), destination = join(backups, "backup");
      const { installation } = tokenModeIdentity(store), project = addKnowledgeProject(store, "Attachments", installation);
      const task = new LegacyKnowledgeContentService(store).createTask(project.id, { title: "Target", description: "Test" }, { idempotencyKey: "task" }, installation).value;
      const data = Buffer.from("original");
      new KnowledgeAttachmentService(store, attachments).upload(project.id, "task", task.id, { filename: "proof.txt", mediaType: "text/plain", data, idempotencyKey: "original" }, installation);
      const sha256 = String(store.exportKnowledgeProject(project.id)!.attachments[0]!.sha256), object = join(attachments, sha256.slice(0, 2), sha256);
      rmSync(object);
      expect(maintenanceBackupCategory(await failed(destination))).toBe("validation");
      writeFileSync(object, "0riginal", { mode: 0o600 });
      expect(maintenanceBackupCategory(await failed(destination))).toBe("validation");
      writeFileSync(object, data);
      const denied = coded("EACCES");
      vi.spyOn(fs, "writeSync").mockImplementation(() => { throw denied; });
      const thrown = await failed(destination);
      vi.restoreAllMocks();
      expect(thrown).toBe(denied);
      expect(maintenanceBackupCategory(thrown)).toBe("io");
      // A failure whose code cannot be read stays the one thrown.
      const unreadable = Object.defineProperty(new Error("fixture fault"), "code", { get() { throw new Error("fixture getter"); } });
      vi.spyOn(fs, "writeSync").mockImplementation(() => { throw unreadable; });
      const first = await failed(destination);
      vi.restoreAllMocks();
      expect(first).toBe(unreadable);
      expect(maintenanceBackupCategory(first)).toBe("unknown");
      expect(readdirSync(backups)).toEqual([]);
      expect(await backup(destination)).toMatchObject({ attachments: [{ sha256, size: data.length }] });
    }, 30_000);
  });
});
