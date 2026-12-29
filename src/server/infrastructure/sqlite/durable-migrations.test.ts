// test-tier: heavy (durable SQLite migrations, child processes)
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { establishFixtureSecurity, resumeFixtureSecurity } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { orderedRows } from "./fixtures/exact-rows";
import { initializeSchema } from "./migrations";
import { configureDurability } from "./database-validation";
import { inspectSchema } from "./schema-inspection";
import { fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerBackup } from "@/server/controller-backup";
import { OwnedSqliteDatabase, SqliteStateStore } from "./index";
import { assertDurability } from "./database-validation";
import { readStoredPolicy } from "./authentication-policy-record";
import { registryChecksum, registryMigration, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(version?: 12 | 24 | 26) {
  const root = mkdtempSync(join(tmpdir(), "sqlite-durability-")); roots.push(root);
  const path = join(root, "data", "state.sqlite3");
  if (version) {
    mkdirSync(join(root, "data"), { mode: 0o700 });
    const db = unmanagedFixtureDatabase(path);
    try { db.exec(readFileSync(new URL(`./fixtures/schema-v${version}.sql`, import.meta.url), "utf8")); }
    finally { db.close(); }
  }
  return { root, path };
}
function raw(path: string, operation: (db: Database.Database) => void) {
  const db = unmanagedFixtureDatabase(path); try { operation(db); } finally { db.close(); }
}
function released(path: string) { expect(existsSync(`${path}.owner.lock`)).toBe(false); }
function historicalLeaseFixture(constraint = "(kind = 'human' AND expires_at IS NULL) OR (kind = 'agent' AND expires_at IS NOT NULL)", additionalCheck = "") {
  const f = fixture(24);
  raw(f.path, db => db.exec(`
    DROP TABLE reservations;
    CREATE TABLE reservations (
      id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
      worktree_path TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('human', 'agent')),
      owner TEXT NOT NULL, reason TEXT, created_at TEXT NOT NULL, expires_at TEXT,
      released_at TEXT, released_by TEXT, maximum_expires_at TEXT, token_hash TEXT, idempotency_key TEXT,
      CHECK(${constraint})${additionalCheck ? `, CHECK(${additionalCheck})` : ""}
    );
    CREATE UNIQUE INDEX one_active_reservation_per_project ON reservations(project_id) WHERE released_at IS NULL;
    CREATE UNIQUE INDEX active_agent_idempotency_key ON reservations(owner,idempotency_key) WHERE released_at IS NULL AND kind='agent';
    INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
      VALUES('kept','Kept','/code/kept',3214,'pnpm','["run","dev"]','/',45000,'now','now');
  `));
  return f;
}

describe("durable SQLite initialization and migration", () => {
  it("upgrades and reopens the historical expiry-only lease constraint while preserving released lease history", () => {
    const f = historicalLeaseFixture();
    raw(f.path, db => db.exec(`
      INSERT INTO reservations(id,project_id,worktree_path,kind,owner,created_at,expires_at,released_at)
        VALUES('released','kept','/code/kept','agent','legacy-agent','now','later','released');
      INSERT INTO reservations(id,project_id,worktree_path,kind,owner,created_at,expires_at,maximum_expires_at,token_hash,idempotency_key)
        VALUES('active','kept','/code/kept','agent','agent','now','later','maximum',printf('%064d',0),'request');
    `));
    establishFixtureSecurity(f.path);
    const store = openStoreAt49(f.path);
    try { expect(store.schemaVersion()).toBe(49); expect(store.getProject("kept")?.name).toBe("Kept"); }
    finally { store.close(); }
    openStoreAt49(f.path).close();
    raw(f.path, db => {
      expect(db.prepare("SELECT id,released_at FROM reservations ORDER BY id").all()).toEqual([
        { id: "active", released_at: null }, { id: "released", released_at: "released" },
      ]);
    });
    released(f.path);
  });

  it.each(["maximum_expires_at", "token_hash", "idempotency_key"])("still rejects active historical leases missing %s before migration", field => {
    const f = historicalLeaseFixture();
    raw(f.path, db => db.exec(`
      INSERT INTO reservations(id,project_id,worktree_path,kind,owner,created_at,expires_at,maximum_expires_at,token_hash,idempotency_key)
        VALUES('invalid','kept','/code/kept','agent','agent','now','later','maximum',printf('%064d',0),'request');
      UPDATE reservations SET ${field}=NULL WHERE id='invalid';
    `));
    const before = readFileSync(f.path);
    expect(() => new SqliteStateStore(f.path)).toThrow(/application invariant failed \(active lease\)/);
    expect(readFileSync(f.path)).toEqual(before); released(f.path);
  });

  it("refuses a different parenthesized lease constraint instead of recognizing it as historical", () => {
    const f = historicalLeaseFixture("(kind = 'human' AND expires_at IS NULL) OR (kind = 'agent' AND expires_at IS NULL)");
    const before = readFileSync(f.path);
    expect(() => new SqliteStateStore(f.path)).toThrow(/constraint in reservations: lease/);
    expect(readFileSync(f.path)).toEqual(before); released(f.path);
  });

  it.each(["(owner <> 'blocked')", "owner <> 'blocked'"])("refuses historical expiry CHECK plus an additional unknown CHECK %s before migration", additionalCheck => {
    const f = historicalLeaseFixture(undefined, additionalCheck);
    const before = readFileSync(f.path);
    expect(() => new SqliteStateStore(f.path)).toThrow(/constraint in reservations: lease/);
    expect(readFileSync(f.path)).toEqual(before); released(f.path);
  });

  it.each([undefined, 12, 24, 26] as const)("initializes/upgrades %s with verified FULL and honest provenance", version => {
    const f = fixture(version);
    // A fresh database is created at the supported version; an older one is established at the released 49 and opened there.
    if(version)establishFixtureSecurity(f.path);
    const owned = new OwnedSqliteDatabase(f.path, true, version ? 49 : undefined, { ordinary: true });
    const store = new SqliteStateStore(f.path, owned);
    try {
      assertDurability(owned.database);
      expect(store.schemaVersion()).toBe(version ? 49 : 63);
      expect(readStoredPolicy(owned.database).mode).toBe(version && version < 25 ? "legacy" : "token");
      expect(owned.database.prepare("SELECT name,checksum FROM schema_migrations WHERE version<28").all()).toEqual(Array.from({length:27},()=>({name:null,checksum:null})));
      expect(owned.database.prepare("SELECT name,checksum FROM schema_migrations WHERE version=28").get()).toEqual({name:registryMigration.name,checksum:registryChecksum});
    } finally { store.close(); }
    expect(existsSync(`${f.path}.initializing`)).toBe(false);
    (version ? openStoreAt49(f.path) : new SqliteStateStore(f.path)).close();
    released(f.path);
  });

  it.each(["checksum", "name", "gap", "legacy-provenance", "missing-policy", "future"])("rejects inconsistent %s without resetting auth or data", variant => {
    const f=fixture(); new SqliteStateStore(f.path).close();
    raw(f.path,db=>{
      if(variant==="future") db.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(?,'future','unknown','unknown')").run(SUPPORTED_SCHEMA_VERSION + 1);
      if(variant==="checksum") db.exec("UPDATE schema_migrations SET checksum='wrong' WHERE version=28");
      if(variant==="name") db.exec("UPDATE schema_migrations SET name='wrong' WHERE version=28");
      if(variant==="gap") db.exec("DELETE FROM schema_migrations WHERE version=7");
      if(variant==="legacy-provenance") db.exec("UPDATE schema_migrations SET checksum='invented' WHERE version=27");
      if(variant==="missing-policy") db.exec("DELETE FROM controller_settings WHERE key='authentication'");
    });
    const before=readFileSync(f.path);
    expect(()=>new SqliteStateStore(f.path)).toThrow();
    expect(readFileSync(f.path)).toEqual(before); released(f.path);
  });

  it("rejects an unmarked empty file and partial DDL, preserving them",()=>{
    const f=fixture();mkdirSync(join(f.root,"data"),{mode:0o700});writeFileSync(f.path,"",{mode:0o600});
    expect(()=>new SqliteStateStore(f.path)).toThrow(/empty database/);
    raw(f.path,db=>db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)"));
    const before=readFileSync(f.path);expect(()=>new SqliteStateStore(f.path)).toThrow(/unrecognized/);
    expect(readFileSync(f.path)).toEqual(before);released(f.path);
  });

  it.each([false,true])("rolls back all DDL and migration records after a late failure (fresh=%s) and retries",fresh=>{
    const f=fixture(fresh?undefined:26),owned=new OwnedSqliteDatabase(f.path,true);
    const original=Database.prototype.exec;
    const spy=vi.spyOn(Database.prototype,"exec").mockImplementation(function(this: Database.Database, sql){
      const result=original.call(this,sql);if(sql.includes("ADD COLUMN checksum"))throw Error("injected failure after new DDL");return result;
    });
    const db=owned.enableWrites();configureDurability(db);
    expect(()=>initializeSchema(db,owned.inspection.fresh,inspectSchema)).toThrow(/injected failure/);owned.close();
    spy.mockRestore();released(f.path);
    raw(f.path,db=>{
      if(fresh) expect(db.prepare("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").all()).toEqual([]);
      else {expect(db.prepare("SELECT max(version) version FROM schema_migrations").get()).toEqual({version:26});expect(db.prepare("PRAGMA table_info(schema_migrations)").all()).toHaveLength(2);}
    });
    if(!fresh)establishFixtureSecurity(f.path);
    // A fresh retry creates this release's schema; the older source is established at 49 and opened there.
    const retried=fresh?new SqliteStateStore(f.path):openStoreAt49(f.path);expect(retried.getAuthenticationPolicy().mode).toBe("token");retried.close();
  });

  it.each(["fresh","migration"])("recovers a real SIGKILL during uncommitted %s without auth downgrade",async stage=>{
    const f=fixture(stage==="fresh"?undefined:26);
    const child=fork(fileURLToPath(new URL("./fixtures/initialization-crash-worker.ts",import.meta.url)),[f.path,stage],{execArgv:["--import","tsx"],stdio:["ignore","ignore","pipe","ipc"]});
    try {
      const [message]=await once(child,"message",{signal:AbortSignal.timeout(5000)});expect(message).toEqual({interrupted:true});
    } finally { const ended=once(child,"exit");child.kill("SIGKILL");await ended; }
    if(stage!=="fresh")establishFixtureSecurity(f.path);
    const retry=stage==="fresh"?new SqliteStateStore(f.path):openStoreAt49(f.path);try{expect(retry.schemaVersion()).toBe(stage==="fresh"?63:49);expect(retry.getAuthenticationPolicy().mode).toBe("token");}finally{retry.close();}
    released(f.path);
  },10000);

  it.each(["fk","integrity","policy","reply-project"])("rejects %s failures and releases resources",async kind=>{
    const f=fixture();new SqliteStateStore(f.path).close();
    raw(f.path,db=>{
      if(kind==="fk") db.exec("PRAGMA foreign_keys=OFF; INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,created_at) VALUES('bad','missing','agent_token','x','x',printf('%064d',0),'active','now')");
      if(kind==="integrity") db.exec("PRAGMA ignore_check_constraints=ON; UPDATE remote_principals SET status='broken' WHERE id<>'operator'");
      if(kind==="policy") db.exec("UPDATE controller_settings SET value_json='{}' WHERE key='authentication'");
      if(kind==="reply-project") db.exec("INSERT INTO knowledge_projects VALUES('k','K','active',1,'now','now'); INSERT INTO knowledge_projects VALUES('other','Other','active',1,'now','now'); INSERT INTO knowledge_threads VALUES('t','other','T','B',1,'installation','now','now'); INSERT INTO knowledge_replies VALUES('r','k','t','B',1,'installation','now','now')");
    });
    const before=readFileSync(f.path);expect(()=>new SqliteStateStore(f.path)).toThrow();expect(readFileSync(f.path)).toEqual(before);released(f.path);
    raw(f.path,db=>{db.exec("DELETE FROM principal_credentials; DELETE FROM knowledge_relations; DELETE FROM knowledge_replies; UPDATE remote_principals SET status='active' WHERE id<>'operator'; UPDATE controller_settings SET value_json='{\"mode\":\"token\",\"token\":null,\"generation\":0}' WHERE key='authentication'");});
    await resumeFixtureSecurity(f.path);new SqliteStateStore(f.path).close();
  });

  it.each(["foreign-key", "integrity"])("rolls back a %s failure detected after migration DDL", kind => {
    const f = fixture(26), owned = new OwnedSqliteDatabase(f.path);
    const original = Database.prototype.exec;
    const spy = vi.spyOn(Database.prototype, "exec").mockImplementation(function(this: Database.Database, sql) {
      const result = original.call(this, sql);
      // Inject after the final parent rebuild so integrity_check, rather than
      // the table-copy CHECK, remains the boundary under test. Step 56 copies
      // remote_principals again, so the CHECK breach goes in after that copy.
      const finalRebuild = kind === "foreign-key"
        ? "ALTER TABLE remote_principals_rebuild RENAME TO remote_principals"
        : "ALTER TABLE remote_principals_s56 RENAME TO remote_principals";
      if (sql.includes(finalRebuild)) {
        if (kind === "foreign-key") original.call(this, "INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,created_at) VALUES('bad','missing','agent_token','x','x',printf('%064d',0),'active','now')");
        else original.call(this, "PRAGMA ignore_check_constraints=ON; UPDATE remote_principals SET status='broken'; PRAGMA ignore_check_constraints=OFF");
      }
      return result;
    });
    const writable=owned.enableWrites();configureDurability(writable);
    expect(() => initializeSchema(writable,false,inspectSchema)).toThrow(/check failed/);owned.close();
    spy.mockRestore();
    expect(owned.database.open).toBe(false);
    released(f.path);
    raw(f.path, db => expect(db.prepare("SELECT max(version) version FROM schema_migrations").get()).toEqual({version:26}));
    establishFixtureSecurity(f.path);openStoreAt49(f.path).close();
  });

  it("refuses mismatched effective PRAGMA settings and closes the connection", () => {
    // An admitted ordinary owner, so that the store reaches its durability check.
    const f=fixture(), owned=new OwnedSqliteDatabase(f.path,true,undefined,{ordinary:true});
    const pragma=Database.prototype.pragma;
    vi.spyOn(Database.prototype,"pragma").mockImplementation(function(this: Database.Database, source, options) {
      if(source==="synchronous" && options?.simple) return 1;
      return pragma.call(this,source,options);
    });
    expect(()=>new SqliteStateStore(f.path,owned)).toThrow(/effective durability settings/);
    expect(owned.database.open).toBe(false);released(f.path);
  });

  it.each(["invalid", "inode", "partial"])("preserves a failed creation with %s marker/state for operator inspection", kind => {
    const f=fixture(), owned=new OwnedSqliteDatabase(f.path,true);owned.close();
    if(kind==="invalid")writeFileSync(`${f.path}.initializing`,"incomplete");
    if(kind==="inode")writeFileSync(`${f.path}.initializing`,JSON.stringify({format:1,device:0,inode:0}));
    if(kind==="partial")raw(f.path,db=>db.exec("CREATE TABLE unknown(id TEXT)"));
    const before=readFileSync(f.path), marker=readFileSync(`${f.path}.initializing`);
    expect(()=>new SqliteStateStore(f.path)).toThrow();released(f.path);
    expect(readFileSync(f.path)).toEqual(before);expect(readFileSync(`${f.path}.initializing`)).toEqual(marker);
  });

  it("recognizes a committed initialization if marker cleanup failed, its witness already published",()=>{
    const f=fixture();
    const cleanup=vi.spyOn(OwnedSqliteDatabase.prototype,"completeInitialization").mockImplementation(()=>{throw Error("injected marker cleanup failure");});
    expect(()=>new SqliteStateStore(f.path)).toThrow(/marker cleanup/);released(f.path);
    cleanup.mockRestore();
    // The creation completes only after the fence published its witness, so the retry needs no recovery.
    expect(existsSync(`${f.path}.initializing`)).toBe(true);
    const retry=new SqliteStateStore(f.path);expect(retry.getAuthenticationPolicy().mode).toBe("token");retry.close();
    expect(existsSync(`${f.path}.initializing`)).toBe(false);
  });

  it("does not change data permissions while another owner holds the database",()=>{
    const f=fixture(26), owner=new OwnedSqliteDatabase(f.path);
    try {
      chmodSync(f.path,0o644);
      expect(()=>new OwnedSqliteDatabase(f.path)).toThrow(/already running/);
      expect(lstatSync(f.path).mode&0o777).toBe(0o644);
    } finally {owner.close();}
  });

  it("refuses foreign ownership without changing permissions",()=>{
    if(!process.getuid)return;
    const f=fixture(26), uid=process.getuid();
    const before=lstatSync(f.path).mode;
    vi.spyOn(process,"getuid").mockReturnValue(uid+1);
    expect(()=>new SqliteStateStore(f.path)).toThrow(/Unsafe/);
    expect(lstatSync(f.path).mode).toBe(before);released(f.path);
  });

  it("creates database, WAL/SHM and backup privately with umask 000 without changing unrelated files",async()=>{
    const f=fixture();const other=join(f.root,"unrelated");writeFileSync(other,"keep",{mode:0o644});chmodSync(other,0o644);const mask=process.umask(0);
    let store:SqliteStateStore|undefined;
    try {
      store=new SqliteStateStore(f.path);
      for(const path of [f.path,`${f.path}-wal`,`${f.path}-shm`]) expect(lstatSync(path).mode&0o777).toBe(0o600);
      expect(lstatSync(join(f.root,"data")).mode&0o777).toBe(0o700);
      const backup=join(f.root,"copies","copy");await createControllerBackup(store,backup,{applicationVersion:"test",attachmentDirectory:join(f.root,"attachments")});
      for(const path of [join(backup,"state.sqlite3"),join(backup,"manifest.json")]) expect(lstatSync(path).mode&0o777).toBe(0o600);
      expect(lstatSync(join(f.root,"copies")).mode&0o777).toBe(0o700);expect(lstatSync(other).mode&0o777).toBe(0o644);
    } finally {store?.close();process.umask(mask);}
  });

  it.each(["wal-link","shm-hardlink","public-directory","untrusted-ancestor"])("rejects unsafe %s before accessing the database",kind=>{
    const f=fixture(26);const other=join(f.root,"other");writeFileSync(other,"keep",{mode:0o644});chmodSync(other,0o644);
    if(kind==="wal-link")symlinkSync(other,`${f.path}-wal`);
    if(kind==="shm-hardlink")linkSync(other,`${f.path}-shm`);
    if(kind==="public-directory")chmodSync(join(f.root,"data"),0o755);
    if(kind==="untrusted-ancestor")chmodSync(f.root,0o777);
    expect(()=>new SqliteStateStore(f.path)).toThrow(/Unsafe|aliases/);expect(readFileSync(other,"utf8")).toBe("keep");expect(lstatSync(other).mode&0o777).toBe(0o644);released(f.path);
  });
});

/**
 * Every table row and the whole catalogue, independent of WAL/header bytes.
 * Rows are read in {@link orderedRows} order: by rowid, or by primary key in a
 * `WITHOUT ROWID` table (role_revisions, coordination_sessions and registration_claim_slots at the current version), which has no rowid.
 */
function contents(db: Database.Database, except: string[] = []) {
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all() as Array<{ name: string }>).map(({ name }) => name).filter(name => !except.includes(name));
  return { catalogue: db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all(),
    rows: Object.fromEntries(tables.map(name => [name, orderedRows(db, name)])) };
}
function snapshot(path: string) { let result: ReturnType<typeof contents> | undefined; raw(path, db => { result = contents(db); }); return result!; }
const version = (db: Database.Database) => (db.prepare("SELECT max(version) AS version FROM schema_migrations").get() as { version: number }).version;
const audit = (db: Database.Database, type: string) => db.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES(?,'fixture','{}','2026-11-15T00:00:00.000Z')").run(type);
/** Stand-ins for the fence on covered rows: the historical no-op observer, and a fresh epoch per row for the step-54 triggers. */
function writable(path: string) {
  const owned = new OwnedSqliteDatabase(path), db = owned.enableWrites(); configureDurability(db);
  db.function("worktree_security_pending", () => 0);
  // One argument, as the step-54 triggers call it (`worktree_security_epoch(epoch)`); better-sqlite3 takes the arity from the callback.
  db.function("worktree_security_epoch", (_observed: unknown) => randomBytes(32).toString("hex")); return { owned, db };
}

describe("schema initialization data acts", () => {
  it("rolls back the schema steps with a throwing act and leaves the database as before", () => {
    const f = fixture(26), before = snapshot(f.path), { owned, db } = writable(f.path), seen: string[] = [];
    expect(() => initializeSchema(db, false, () => { seen.push("structure"); }, { acts: current => {
      seen.push(`acts:${version(current)}:${current.inTransaction}`); audit(current, "fixture.act"); throw new Error("fixture act fault");
    } })).toThrow("fixture act fault");
    // Acts saw every step applied in the open transaction; validation never ran.
    expect(seen).toEqual([`acts:${SUPPORTED_SCHEMA_VERSION}:true`]);
    expect(db.inTransaction).toBe(false); expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    owned.close(); released(f.path);
    expect(snapshot(f.path)).toEqual(before);
    raw(f.path, check => {
      expect(version(check)).toBe(26);
      // Step 28 adds provenance columns; step 49 creates the security checkpoint.
      expect(check.prepare("PRAGMA table_info(schema_migrations)").all()).toHaveLength(2);
      expect(check.prepare("SELECT 1 FROM sqlite_master WHERE name='security_checkpoint'").get()).toBeUndefined();
      expect(check.prepare("SELECT 1 FROM controller_audit_events WHERE event_type='fixture.act'").get()).toBeUndefined();
    });
  });

  it("commits acts with the schema steps after them and before validation; no acts changes nothing", () => {
    const f = fixture(26), { owned, db } = writable(f.path), seen: string[] = [];
    initializeSchema(db, false, current => { seen.push(`structure:${current.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type='fixture.act'").pluck().get()}`); inspectSchema(current); },
      { acts: current => { seen.push("acts"); audit(current, "fixture.act"); } });
    expect(seen).toEqual(["acts", "structure:1"]); expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    const committed = contents(db);
    // A caller without acts at the current version commits no change.
    initializeSchema(db, false, inspectSchema); initializeSchema(db, false, inspectSchema, {});
    expect(contents(db)).toEqual(committed);
    owned.close();
    raw(f.path, check => { expect(version(check)).toBe(SUPPORTED_SCHEMA_VERSION); expect(check.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type='fixture.act'").pluck().get()).toBe(1); });
  });

  it.each(["structure", "foreign-key"] as const)("rolls back successful acts and the steps when %s validation fails after them", kind => {
    const f = fixture(26), before = snapshot(f.path), { owned, db } = writable(f.path);
    let acted = false;
    expect(() => initializeSchema(db, false, current => { inspectSchema(current); if (kind === "structure") throw new Error("fixture late validation"); }, { acts: current => {
      audit(current, "fixture.act"); acted = true;
      // Enforcement is off in the transaction; the final foreign-key check refuses this row.
      if (kind === "foreign-key") current.exec("INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,created_at) VALUES('orphan','missing','agent_token','x','x',printf('%064d',0),'active','now')");
    } })).toThrow(kind === "structure" ? "fixture late validation" : /foreign key check failed/);
    expect(acted).toBe(true); owned.close(); released(f.path);
    expect(snapshot(f.path)).toEqual(before);
  });

  it("refuses an open outer transaction with or without acts and runs nothing", () => {
    const db = unmanagedFixtureDatabase(":memory:"); let acted = false;
    try {
      db.exec("BEGIN");
      expect(() => initializeSchema(db, true, undefined, { acts: () => { acted = true; } })).toThrow(/own transaction/);
      expect(() => initializeSchema(db, true)).toThrow(/own transaction/);
      expect(acted).toBe(false); expect(db.inTransaction).toBe(true);
      db.exec("ROLLBACK");
      expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'").get()).toBeUndefined();
    } finally { db.close(); }
  });

  it("refuses acts on a database that already violates a foreign key, before running them", () => {
    const f = fixture(26), { owned, db } = writable(f.path);
    initializeSchema(db, false, inspectSchema);
    db.pragma("foreign_keys = OFF");
    db.exec("INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES('missing','fixture','fixture','{}','now')");
    db.pragma("foreign_keys = ON");
    let acted = false;
    expect(() => initializeSchema(db, false, inspectSchema, { acts: () => { acted = true; } })).toThrow(/foreign key check failed/);
    expect(acted).toBe(false);
    // Acts never start from a violation, and the pre-existing orphan is left as found.
    expect(db.prepare("SELECT count(*) FROM audit_events WHERE project_id='missing'").pluck().get()).toBe(1);
    owned.close();
  });

  // Acts run with enforcement off and nothing repairs them: each violation an act
  // leaves fails the check before commit, and steps and acts roll back together.
  it.each([
    ["inserts a child without a parent", "INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES('missing','fixture','fixture','{}','now')"],
    ["points a child at a missing parent", "UPDATE audit_events SET project_id='missing' WHERE project_id='kept'"],
    ["deletes a parent and leaves its child", "DELETE FROM projects WHERE id='kept'"],
  ] as const)("rolls back the steps and acts when an act %s; nothing is repaired", (_, statement) => {
    const f = fixture(26);
    raw(f.path, db => db.exec(`INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
        VALUES('kept','Kept','/code/kept',3214,'pnpm','["run","dev"]','/',45000,'now','now');
      INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES('kept','fixture','fixture','{}','now');`));
    const before = snapshot(f.path), { owned, db } = writable(f.path);
    let acted = false;
    expect(() => initializeSchema(db, false, inspectSchema, { acts: current => {
      audit(current, "fixture.act"); current.exec(statement); acted = true;
    } })).toThrow(/foreign key check failed/);
    expect(acted).toBe(true); expect(db.inTransaction).toBe(false); expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    owned.close(); released(f.path);
    // The schema stays at 26, the parent and child are as seeded, and no row was deleted or nulled for the act.
    expect(snapshot(f.path)).toEqual(before);
    raw(f.path, check => {
      expect(version(check)).toBe(26);
      expect(check.prepare("SELECT project_id FROM audit_events").pluck().all()).toEqual(["kept"]);
      expect(check.prepare("SELECT id FROM projects").pluck().all()).toEqual(["kept"]);
    });
  });
});
