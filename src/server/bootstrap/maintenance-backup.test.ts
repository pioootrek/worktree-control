// test-tier: heavy (durable SQLite backups)
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { isMaintenanceBackupId } from "@/shared/contracts/backups";
import { restoreControllerBackup } from "../controller-backup";
import { bindMaintenanceBackup } from "../infrastructure/sqlite/backup-binding";
import { createFencedDatabase } from "../infrastructure/sqlite/fixtures/released-schema";
import { rehearsalReport, rehearseMaintenance } from "../infrastructure/sqlite/maintenance-rehearsal";
import { rehearsalRoot } from "../infrastructure/sqlite/maintenance-scratch";
import { SUPPORTED_SCHEMA_VERSION } from "../infrastructure/sqlite/migration-registry";
import { inspectSchema } from "../infrastructure/sqlite/schema-inspection";
import { resolveAppPaths } from "../paths";
import { controllerMaintenanceBackup, type MaintenanceBackupKind } from "./maintenance-backup";

const UUID = "3b241101-e2bb-4255-8caf-4136c566a962";
const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** A synthetic fenced installation at `schema` on a read-only connection, and the bound backup of a run that stays at that schema. */
function installation(schema: number) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "maintenance-backup-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state")), directory = join(root, "backups");
  createFencedDatabase(paths.databasePath, schema);
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true }); cleanups.push(() => database.close());
  const owner = { database, backup: async (destination: string) => { await database.backup(destination); } };
  const bind = (kind: MaintenanceBackupKind) => bindMaintenanceBackup(owner, paths.databasePath, schema, schema,
    controllerMaintenanceBackup(paths, kind, { directory, applicationVersion: "0.0.0-fixture" }, schema));
  return { root, paths, directory, database, bind };
}
const SETTING = "fixture-repair";
const write = (database: Database.Database) => database.transaction(() => {
  database.prepare("INSERT INTO controller_settings(key,value_json,updated_at) VALUES(?,'{}','2026-01-01T00:00:00.000Z')").run(SETTING);
}).immediate();
const settings = (database: Database.Database) => database.prepare("SELECT count(*) FROM controller_settings WHERE key=?").pluck().get(SETTING);

describe("the maintenance backup before a project ID repair", () => {
  it.each([49, SUPPORTED_SCHEMA_VERSION])("is written, bound and rehearsed at schema %i, and leaves the installation and itself unchanged", async schema => {
    const { paths, directory, database, bind } = installation(schema);
    const bound = await bind("pre-project-id-repair"), name = basename(bound.root);
    expect(name).toMatch(new RegExp(`^pre-project-id-repair-v${schema}-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`));
    expect(isMaintenanceBackupId(name)).toBe(true);
    expect(dirname(bound.root)).toBe(directory);
    expect(readdirSync(directory)).toEqual([name]);
    expect(lstatSync(bound.root).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(join(bound.root, "manifest.json"), "utf8"))).toMatchObject({ applicationVersion: "0.0.0-fixture", database: { schemaVersion: schema } });
    const copied = readFileSync(join(bound.root, "state.sqlite3"));
    let rehearsed: unknown;
    rehearseMaintenance(paths.databasePath, bound, schema, copy => { write(copy); rehearsed = settings(copy); });
    // The transaction ran on the private copy, which is gone.
    expect(rehearsed).toBe(1);
    expect(settings(database)).toBe(0);
    expect(existsSync(rehearsalRoot(paths.databasePath))).toBe(false);
    expect(readFileSync(join(bound.root, "state.sqlite3")).equals(copied)).toBe(true);
  }, 30_000);

  it("is named in the report of a rehearsal that stopped, and stays", async () => {
    const { paths, directory, bind } = installation(49), bound = await bind("pre-project-id-repair"), name = basename(bound.root);
    let ran = false, failure: unknown;
    try { rehearseMaintenance(paths.databasePath, bound, 49, () => { ran = true; throw new Error("fixture refusal"); }); } catch (error) { failure = error; }
    expect(ran).toBe(true);
    expect(rehearsalReport(failure, bound)).toMatchObject({ category: "transaction", scratchRemains: false, backup: name });
    expect(readdirSync(directory)).toEqual([name]);
  }, 30_000);

  it("restores offline from its directory with the schema it was taken at", async () => {
    const { root, bind } = installation(49), bound = await bind("pre-project-id-repair"), target = join(root, "restored");
    mkdirSync(target, { mode: 0o700 });
    restoreControllerBackup(bound.root, join(target, "state.sqlite3"));
    const restored = new Database(join(target, "state.sqlite3"), { readonly: true, fileMustExist: true });
    try { expect(inspectSchema(restored, 49).version).toBe(49); } finally { restored.close(); }
    expect(existsSync(bound.root)).toBe(true);
  }, 30_000);
});

describe("the backup name a stopped rehearsal reports", () => {
  it.each(["pre-upgrade", "pre-establishment", "pre-project-id-repair"])("is the generated name of a %s backup", kind => {
    expect(rehearsalReport(new Error("fixture"), { root: `/fixture/${kind}-v49-${UUID}` }).backup).toBe(`${kind}-v49-${UUID}`);
  });

  it.each([
    `pre-migration-v49-${UUID}`, `backup-${UUID}`, `pre-project-id-v49-${UUID}`, `pre-project-id-repair-extra-v49-${UUID}`, `project-id-repair-v49-${UUID}`,
    `pre-project-id-repair-v49-${"-".repeat(36)}`, `pre-project-id-repair-v49-${UUID}-operator`, `pre-project-id-repair-v12345-${UUID}`,
  ])("is withheld for %s, which no composition generates", name => {
    expect(rehearsalReport(new Error("fixture"), { root: `/fixture/${name}` }).backup).toBeNull();
  });
});
