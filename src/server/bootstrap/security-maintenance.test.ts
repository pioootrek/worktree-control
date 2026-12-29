import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths, type AppPaths } from "../paths";
import { unmanagedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { providerAdminErrorBody } from "../modules/authentication";
import { securityFenceRoot } from "../infrastructure/sqlite/security-fence";
import { inspectSchema } from "../infrastructure/sqlite/schema-inspection";
import { parseManifest, readBoundedJson, validateBackup, BACKUP_LIMITS } from "../infrastructure/sqlite/backup-validation";
import { establishSecurityFenceWithBackup, maintainSecurityFence } from "./security-maintenance";

/*
 * Establishment with a pre-establishment backup through its bootstrap
 * composition, at the supported target, as `auth fence establish --backup-dir`
 * runs it (only that command calls it: schema-entry-points.test.ts). Each test
 * migrates a schema-40 store and flushes files several times: explicit 30 s
 * timeouts, since the hosted runner is about twice as slow as a workstation.
 */
const CYCLE = 30_000;
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const temporary = () => { const root = mkdtempSync(join(tmpdir(), "bootstrap-establish-")); roots.push(root); return root; };
const sha = (path: string) => existsSync(path) ? createHash("sha256").update(readFileSync(path)).digest("hex") : "missing";
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");

/** A schema-40 installation that never had a fence; `from` copies an existing one's database. */
function preFence(from?: AppPaths) {
  const paths = resolveAppPaths(join(temporary(), "data")); mkdirSync(paths.dataDirectory, { mode: 0o700 });
  if (from) copyFileSync(from.databasePath, paths.databasePath);
  else {
    const database = unmanagedFixtureDatabase(paths.databasePath);
    try { database.exec(readFileSync(new URL("../infrastructure/sqlite/fixtures/schema-v40.sql", import.meta.url), "utf8")); } finally { database.close(); }
  }
  chmodSync(paths.databasePath, 0o600);
  return paths;
}
/** The database, its WAL (missing and empty are the same state) and whether a fence directory exists. */
const untouched = (paths: AppPaths) => {
  const wal = `${paths.databasePath}-wal`;
  return { database: sha(paths.databasePath), wal: existsSync(wal) && lstatSync(wal).size > 0 ? sha(wal) : "empty", fence: existsSync(securityFenceRoot(canonical(paths))) };
};
/** Every file below the data directory. */
const dataFiles = (paths: AppPaths) => readdirSync(paths.dataDirectory, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => join(entry.parentPath, entry.name)).sort();
const OPTIONS = (directory: string) => ({ directory, applicationVersion: "0.0.0-fixture" });
const establish = (paths: AppPaths, directory: string) =>
  establishSecurityFenceWithBackup(paths, { action: "establish", expect: maintainSecurityFence(paths, { action: "inspect" }).preflight }, OPTIONS(directory));

describe("fence establishment with a pre-establishment backup", () => {
  it("writes a validated pre-establishment-v40 tree and reports what establish without a backup reports, plus the tree", async () => {
    const paths = preFence(), twin = preFence(paths), directory = join(temporary(), "backups");
    const result = await establish(paths, directory);
    const plain = maintainSecurityFence(twin, { action: "establish", expect: maintainSecurityFence(twin, { action: "inspect" }).preflight });
    // Only the preflight hash (it binds the database path and the new checkpoint) and the receipt are per run.
    const { backup, ...established } = result;
    const comparable = (value: Record<string, unknown>) => ({ ...value, preflight: "<preflight>", receipt: "<receipt>" });
    expect(comparable(established)).toEqual(comparable(plain));
    // At the supported target a non-fresh source reaches 64 with the upgrade marker pending: the upgrade is next.
    expect(established).toMatchObject({ code: "security_fence_current", trusted: true, changed: true, quarantined: false, schemaVersion: 64 });
    const live = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
    try { expect(live.prepare("SELECT state, plan_hash FROM upgrade_marker").get()).toEqual({ state: "pending", plan_hash: null }); } finally { live.close(); }
    const entries = readdirSync(directory);
    expect(entries).toEqual([expect.stringMatching(/^pre-establishment-v40-[0-9a-f-]{36}$/)]);
    expect(backup).toBe(join(directory, entries[0]!));
    const manifest = parseManifest(readBoundedJson(join(backup!, "manifest.json"), BACKUP_LIMITS.manifestBytes, true));
    validateBackup(backup!, manifest, true);
    expect(manifest).toMatchObject({ applicationVersion: "0.0.0-fixture", database: { schemaVersion: 40 } });
    const copy = new Database(join(backup!, "state.sqlite3"), { readonly: true, fileMustExist: true });
    try { expect(inspectSchema(copy).version).toBe(40); } finally { copy.close(); }
    // The trusted no-op takes no backup.
    expect(await establish(paths, directory)).toMatchObject({ trusted: true, changed: false, backup: null });
    expect(readdirSync(directory)).toEqual(entries);
  }, CYCLE);

  it("refuses a failed backup as security_fence_backup_failed with the database and the absent witness unchanged, and establishes on the next run", async () => {
    const paths = preFence(), root = temporary(), file = join(root, "backups");
    writeFileSync(file, "operator file", { mode: 0o600 });
    const before = untouched(paths);
    expect(before.fence).toBe(false);
    let error: unknown;
    try { await establish(paths, file); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ name: "SecurityFenceBackupError", code: "security_fence_backup_failed", committed: false,
      message: "security_fence_backup_failed: The pre-establishment backup failed; nothing was changed. Run protected offline auth fence inspect, then establish again with its current preflight." });
    // The first failure stays internal: not enumerable, so in no serialised form.
    expect((error as { cause?: unknown }).cause).toBeInstanceOf(Error);
    expect(JSON.stringify(error)).not.toContain(root);
    // The operator's body is the fixed message and the category, without a path.
    expect(providerAdminErrorBody(error)).toEqual({ code: "security_fence_backup_failed",
      error: "The pre-establishment backup failed; nothing was changed. Run auth fence inspect, then establish again.", backupCategory: "destination" });
    expect(JSON.stringify(providerAdminErrorBody(error))).not.toContain(root);
    expect(untouched(paths)).toEqual(before);
    expect(readdirSync(root)).toEqual(["backups"]);
    expect(readFileSync(file, "utf8")).toBe("operator file");
    // The database still needs establishment, which inspect reports with its own code.
    expect(maintainSecurityFence(paths, { action: "inspect" })).toMatchObject({ code: "security_fence_establishment_required", establishmentAllowed: true, schemaVersion: 40 });
    expect(await establish(paths, join(root, "usable"))).toMatchObject({ trusted: true, changed: true, backup: expect.stringContaining(join(root, "usable", "pre-establishment-v40-")) });
  }, CYCLE);

  it("refuses a backup directory open to others as destination before any write, repairs nothing, and the same preflight establishes once its mode is 0700", async () => {
    const paths = preFence(), directory = join(temporary(), "backups");
    mkdirSync(directory, { mode: 0o700 }); chmodSync(directory, 0o755);
    const { preflight } = maintainSecurityFence(paths, { action: "inspect" }), before = untouched(paths), files = dataFiles(paths);
    const run = () => establishSecurityFenceWithBackup(paths, { action: "establish", expect: preflight }, OPTIONS(directory));
    let error: unknown;
    try { await run(); } catch (caught) { error = caught; }
    expect(providerAdminErrorBody(error)).toEqual({ code: "security_fence_backup_failed", error: expect.any(String), backupCategory: "destination" });
    expect(untouched(paths)).toEqual(before);
    expect(dataFiles(paths)).toEqual(files);
    expect(lstatSync(directory).mode & 0o777).toBe(0o755);
    expect(readdirSync(directory)).toEqual([]);
    chmodSync(directory, 0o700);
    expect(await run()).toMatchObject({ trusted: true, changed: true, backup: expect.stringContaining(join(directory, "pre-establishment-v40-")) });
  }, CYCLE);

  it("refuses a database the schema steps cannot migrate as security_fence_rehearsal_failed, keeps the backup, and establishes once it is repaired", async () => {
    const paths = preFence(), root = temporary(), directory = join(root, "backups");
    const edit = (sql: string) => { const database = unmanagedFixtureDatabase(paths.databasePath); try { database.exec(sql); } finally { database.close(); } };
    // Valid at schema 40; the rule on credentials and principal kinds of step 42 refuses it.
    edit(`INSERT INTO remote_principals(id,kind,status) VALUES('unmigratable-agent','agent','active');
      INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,created_at)
      VALUES('unmigratable-credential','unmigratable-agent','worker_token','fixture','fixture','${"a".repeat(64)}','active','2026-11-01T00:00:00.000Z')`);
    const inspected = maintainSecurityFence(paths, { action: "inspect" }), before = untouched(paths), files = dataFiles(paths);
    expect(inspected).toMatchObject({ establishmentAllowed: true, schemaVersion: 40 });
    let error: unknown;
    try { await establish(paths, directory); } catch (caught) { error = caught; }
    expect(error).toMatchObject({ code: "security_fence_rehearsal_failed", committed: false });
    // Neither the error nor the operator's body repeats a path, a stored value or the internal message.
    const body = providerAdminErrorBody(error);
    for (const secret of [root, paths.dataDirectory, "unmigratable", "application invariant"])
      expect(`${(error as Error).message}\n${JSON.stringify(error)}\n${JSON.stringify(body)}`, secret).not.toContain(secret);
    // The source, its absent witness and the preflight are as they were; no copy is left in the data or backup directory.
    expect(untouched(paths)).toEqual(before);
    expect(before.fence).toBe(false);
    expect(dataFiles(paths)).toEqual(files);
    expect(maintainSecurityFence(paths, { action: "inspect" })).toEqual(inspected);
    const entries = readdirSync(directory);
    expect(entries).toEqual([expect.stringMatching(/^pre-establishment-v40-[0-9a-f-]{36}$/)]);
    // The operator learns the category, what to do and the backup's name; the copy is gone, so nothing says that it remains.
    expect(body).toEqual({ code: "security_fence_rehearsal_failed", error: expect.any(String), rehearsal: { category: "transaction", guidance: expect.any(String), backup: entries[0] } });
    const backup = join(directory, entries[0]!);
    validateBackup(backup, parseManifest(readBoundedJson(join(backup, "manifest.json"), BACKUP_LIMITS.manifestBytes, true)), true);
    edit("UPDATE principal_credentials SET kind='agent_token' WHERE id='unmigratable-credential'");
    const result = await establish(paths, directory);
    expect(result).toMatchObject({ trusted: true, changed: true, quarantined: false, schemaVersion: 64 });
    expect(readdirSync(directory).sort()).toEqual([entries[0]!, result.backup!.slice(directory.length + 1)].sort());
  }, CYCLE);
});
