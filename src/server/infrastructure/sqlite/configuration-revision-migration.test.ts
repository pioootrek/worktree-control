// test-tier: heavy (durable SQLite migrations)
import { configurationFixture } from "../../configuration-fixture";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { establishFixtureSecurity, resumeFixtureSecurity } from "./fixtures/protected-security";
import { openStoreAt49 } from "./fixtures/released-schema";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "@/server/controller-backup";
import { SqliteStateStore } from "./sqlite-state-store";
import { initializeSchema } from "./migrations";
import { inspectSchema } from "./schema-inspection";
import { configurationRevisionChecksum, configurationRevisionMigration } from "./configuration-revision-migration";
import { WITHOUT_AUTHENTICATION_PROVIDER_STORAGE, rewindProviderSessionHistory } from "./fixtures/schema-rewind";
import { addRegistration } from "../../../../tests/support/stored-state";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "configuration-revision-migration-")); roots.push(root);
  const path = join(root, "state.sqlite3");
  const store = new SqliteStateStore(path);
  const project = addRegistration(store, { name: "Kept", repositoryPath: "/code/kept", port: 3502, executable: "pnpm", args: ["run", "dev"] });
  const config = configurationFixture(store, project.id);
  config.profile("staging", { KEPT: "1" });
  config.timeout("/code/kept", "node:test", 1000);
  return { root, path, store, project };
}

describe("configuration revision migration 37", () => {
  it("upgrades 36 atomically with revision 0 for every project and keeps configuration", () => {
    const f = fixture(); f.store.close();
    let db = unmanagedFixtureDatabase(f.path);
    try {
      rewindProviderSessionHistory(db); db.exec(WITHOUT_AUTHENTICATION_PROVIDER_STORAGE + "ALTER TABLE projects DROP COLUMN configuration_revision; DELETE FROM schema_migrations WHERE version=37");
      expect(inspectSchema(db).version).toBe(36);
      const before = db.prepare("SELECT * FROM projects").all();
      expect(() => initializeSchema(db, false, () => { throw new Error("late failure"); })).toThrow("late failure");
      expect(inspectSchema(db).version).toBe(36);
      expect(db.prepare("SELECT * FROM projects").all()).toEqual(before);
      db.close();establishFixtureSecurity(f.path);db=unmanagedFixtureDatabase(f.path);
      expect(inspectSchema(db).version).toBe(49);
      expect(db.prepare("SELECT * FROM projects").all()).toEqual((before as object[]).map(row => ({ ...row, configuration_revision: 0, godot_web_json: null })));
      expect(db.prepare("SELECT name, checksum FROM schema_migrations WHERE version=37").get())
        .toEqual({ name: configurationRevisionMigration.name, checksum: configurationRevisionChecksum });
    } finally { db.close(); }
    const reopened = openStoreAt49(f.path);
    try {
      expect(reopened.getProjectConfigurationRevision(f.project.id)).toBe(0);
      expect(reopened.getProject(f.project.id)).toMatchObject({ testPresetTimeouts: { "node:test": 1000 }, environmentProfiles: [{ name: "default" }, { name: "staging" }] });
      configurationFixture(reopened, f.project.id).select("staging");
      expect(reopened.getProjectConfigurationRevision(f.project.id)).toBe(1);
      expect(reopened.getProjectConfigurationRevision("missing")).toBeNull();
    } finally { reopened.close(); }
  });

  it("rejects tampered provenance and an invalid revision before writes", () => {
    const f = fixture(); f.store.close();
    const db = unmanagedFixtureDatabase(f.path);
    db.exec("UPDATE schema_migrations SET checksum='wrong' WHERE version=37"); db.close();
    const before = readFileSync(f.path);
    expect(() => new SqliteStateStore(f.path)).toThrow(/migration checksum/);
    expect(readFileSync(f.path)).toEqual(before);
    for (const invalid of ["-1", "'text'", "1.5"]) {
      const repaired = unmanagedFixtureDatabase(f.path);
      repaired.prepare("UPDATE schema_migrations SET checksum=? WHERE version=37").run(configurationRevisionChecksum);
      repaired.exec(`UPDATE projects SET configuration_revision=${invalid}`);
      repaired.close();
      expect(() => new SqliteStateStore(f.path)).toThrow(/configuration revision/);
    }
  });

  it("round-trips the revision through backup and restore", async () => {
    const f = fixture();
    const backup = join(f.root, "backup");
    try {
      expect(f.store.getProjectConfigurationRevision(f.project.id)).toBe(3);
      await createControllerBackup(f.store, backup, { applicationVersion: "test", attachmentDirectory: join(f.root, "attachments") });
    } finally { f.store.close(); }
    const path = join(f.root, "restored.sqlite3");
    restoreControllerBackup(backup, path);
    await resumeFixtureSecurity(path);
    await resumeFixtureSecurity(path);
    const restored = new SqliteStateStore(path);
    try {
      expect(restored.schemaVersion()).toBe(63);
      expect(restored.getProjectConfigurationRevision(f.project.id)).toBe(3);
    } finally { restored.close(); }
  });
});
