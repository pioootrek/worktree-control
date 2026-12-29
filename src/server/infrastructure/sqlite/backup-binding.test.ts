// test-tier: heavy (durable SQLite backups)
import { lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { createControllerBackup } from "../../controller-backup";
import { maintenanceBackupCategory } from "../../maintenance-backup-failure";
import { bindMaintenanceBackup, type MaintenanceBackup } from "./backup-binding";
import { createFencedAt49 } from "./fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";

const cleanups: Array<() => void> = [];
afterEach(() => { for (const cleanup of cleanups.splice(0).reverse()) cleanup(); });

/** A fenced schema-49 source on a read-only connection, whose Backup API copy can be made to fail, and the composition's callback. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "backup-binding-")); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "state.sqlite3"), backups = join(root, "backups");
  createFencedAt49(path);
  const database = new Database(path, { readonly: true, fileMustExist: true }); cleanups.push(() => database.close());
  const state: { fault?: unknown; taken: number } = { taken: 0 };
  const owner = { database, backup: async (destination: string) => { if (state.fault) throw state.fault; await database.backup(destination); } };
  const create: MaintenanceBackup = async source => {
    const destination = join(backups, `backup-${++state.taken}`);
    return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: join(root, "attachments") }) };
  };
  const bind = (backup: MaintenanceBackup) => bindMaintenanceBackup(owner, path, 49, SUPPORTED_SCHEMA_VERSION, backup);
  const failure = async (backup: MaintenanceBackup): Promise<unknown> => { try { await bind(backup); } catch (error) { return error; } throw new Error("expected a refusal"); };
  return { root, backups, state, create, bind, failure };
}
const coded = (code: string) => Object.assign(new Error("fixture /home/operator/secret"), { code });

describe("the failures of the bound maintenance backup", () => {
  it("throws the callback's and the snapshot's own failure unchanged, keeps no partial tree, and binds the next backup", async () => {
    const { backups, state, create, bind, failure } = fixture();
    const unclassified = new Error("fixture backup fault");
    const thrown = await failure(async () => { throw unclassified; });
    expect(thrown).toBe(unclassified);
    expect(maintenanceBackupCategory(thrown)).toBe("unknown");
    for (const [code, category] of [["SQLITE_FULL", "capacity"], ["SQLITE_IOERR_WRITE", "io"], ["SQLITE_CORRUPT", "validation"]] as const) {
      const fault = state.fault = coded(code), error = await failure(create);
      expect(error, code).toBe(fault);
      expect(maintenanceBackupCategory(error), code).toBe(category);
      expect(readdirSync(backups), code).toEqual([]);
    }
    state.fault = undefined;
    const bound = await bind(create);
    expect(lstatSync(bound.root).isDirectory()).toBe(true);
    expect(readdirSync(backups)).toHaveLength(1);
  }, 30_000);

  it("names the snapshot's failure as the cause of its refusal when the callback hides it", async () => {
    const { root, state, failure } = fixture(), fault = state.fault = coded("ENOSPC");
    const error = await failure(async source => { await source.backup(join(root, "hidden.sqlite3")).catch(() => undefined); return { root, manifest: {} }; });
    expect(error).toMatchObject({ message: "The backup is not this run's single completed snapshot.", cause: fault });
    expect(maintenanceBackupCategory(error)).toBe("capacity");
  }, 30_000);

  it("reports every refusal of the returned tree as validation", async () => {
    const { root, create, bind, failure } = fixture();
    const variants: Array<[string, MaintenanceBackup]> = [
      ["no snapshot", async () => ({ root, manifest: {} })],
      ["a second snapshot, which the callback lets fail", async (source, context) => { const made = await create(source, context); await source.backup(join(root, "second.sqlite3")); return made; }],
      ["no tree", async (source, context) => { await create(source, context); return undefined as never; }],
      ["an invalid manifest", async (source, context) => ({ ...await create(source, context), manifest: { formatVersion: 2 } })],
      ["another manifest", async (source, context) => { const made = await create(source, context); return { ...made, manifest: { ...made.manifest as object, applicationVersion: "other" } }; }],
      ["a missing tree", async (source, context) => ({ ...await create(source, context), root: join(root, "absent") })],
      ["changed content", async (source, context) => {
        const made = await create(source, context), file = join(made.root, "state.sqlite3");
        writeFileSync(file, Buffer.concat([readFileSync(file), Buffer.alloc(1)]));
        return made;
      }],
    ];
    for (const [name, backup] of variants) expect(maintenanceBackupCategory(await failure(backup)), name).toBe("validation");
    expect(await bind(create)).toMatchObject({ root: expect.any(String) });
  }, 60_000);
});
