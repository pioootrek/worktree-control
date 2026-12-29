import { lstatSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
import { inspectSchema } from "./schema-inspection";
import { atBackupStage, backupStage, withCleanup } from "../../maintenance-backup-failure";
import { BACKUP_LIMITS, parseManifest, readBoundedJson, validateBackup, type ControllerBackupManifest } from "./backup-validation";

/**
 * The maintenance backup bound to one run: the explicit offline upgrade's
 * pre-upgrade backup, fence establishment's pre-establishment backup and the
 * offline project ID repair's pre-project-id-repair backup. All three run
 * under both singleton locks, on the owner's read-only connection, before
 * anything is written.
 */

/**
 * What the injected backup may use: a read-only Backup API copy of the owned
 * connection. `backup` takes exactly one snapshot; a second call is refused.
 */
export interface MaintenanceBackupSource { backup(destination: string, options?: { progress: () => number }): Promise<void>; schemaVersion(): number }
/**
 * Writes the backup (the composition passes `createControllerBackup` with its
 * destination) and returns its root and manifest. The caller accepts the tree
 * only as a copy of this source made in this run (see {@link takeBoundBackup}).
 */
export type MaintenanceBackup = (source: MaintenanceBackupSource, context: { database: string; schemaVersion: number }) => Promise<{ root: string; manifest: unknown }>;
/**
 * What the binding uses of the run's `OwnedSqliteDatabase`: its Backup API copy
 * and its connection. Not that class, because its module depends on the fence,
 * and the fence on the scratch database that claims a bound backup. The shape
 * proves no ownership: that rests on the only three callers, the establishment,
 * the upgrade and the project ID repair, which `schema-entry-points.test.ts`
 * pins and which pass the owner they opened under both locks.
 */
interface MaintenanceOwner extends Pick<MaintenanceBackupSource, "backup"> { readonly database: Database.Database }

/** A backup this module accepted as this run's bound copy. Only {@link bindMaintenanceBackup} makes one; its shape alone is no proof. */
export interface BoundBackup { readonly root: string }
/** The accepted database file: where it is, which file it is, and the size and digest of the accepted manifest. */
export interface BoundSnapshot {
  readonly file: string;
  readonly identity: { readonly device: number; readonly inode: number };
  readonly database: Readonly<ControllerBackupManifest["database"]>;
}
const accepted = new WeakMap<BoundBackup, BoundSnapshot>();
/** The snapshot of a backup accepted here, handed out once; anything else is refused. */
export function claimBoundSnapshot(backup: BoundBackup): BoundSnapshot {
  const snapshot = accepted.get(backup);
  if (!snapshot) throw new Error("The backup is not an unused bound backup of this run.");
  accepted.delete(backup);
  return snapshot;
}

/** The checkpoint row, or "absent" when the database has no `security_checkpoint` table (a pre-fence database). */
function checkpoint(database: Database.Database): { installation: string; epoch: string } | undefined | "absent" {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='security_checkpoint'").get()) return "absent";
  return database.prepare("SELECT installation,epoch FROM security_checkpoint WHERE singleton=1").get() as { installation: string; epoch: string } | undefined;
}
function sameCheckpoint(copy: ReturnType<typeof checkpoint>, live: ReturnType<typeof checkpoint>): boolean {
  if (live === "absent") return copy === "absent";
  return typeof copy === "object" && typeof live === "object" && copy.installation === live.installation && copy.epoch === live.epoch;
}

/**
 * Runs the injected backup and returns the root of the tree it accepted. The
 * callback gets a Backup API source that takes exactly one snapshot and records
 * the device and inode of the file the snapshot was written to once the copy
 * completed. `createControllerBackup` switches that file's journal mode in
 * place and renames its staging directory to the destination, so the file
 * keeps its identity but not its path or bytes. The returned tree is accepted
 * only if the snapshot completed before the callback returned; its database
 * file is that file (same device and inode); its manifest is its own and valid
 * at `ceiling`; the tree validates; and the copy holds the live source's schema
 * version.
 *
 * When the source has a `security_checkpoint` (a fenced database, as the
 * upgrade's and the project ID repair's always are), the copy must also hold its installation and epoch, so
 * no authority write separates the two and an older state of the same
 * installation written into this run's file is refused.
 *
 * A pre-fence source has no checkpoint, and the copy must have none either.
 * What binds its snapshot is its provenance alone: it was written through this
 * owner's connection in this run, under both locks, into the file the tree
 * holds, and the caller proves with a second preflight that the source did not
 * move meanwhile. This binding does not check the content of that file after
 * the snapshot: the callback could overwrite it in place (same device and
 * inode) with an older state of the same database at the same schema version
 * and a manifest that matches, and the checks here would not detect it. A
 * digest of the snapshot's logical content, taken before control of the
 * snapshot returns to the callback and compared with the returned tree, would;
 * that is possible later work, not part of this binding.
 */
export async function takeBoundBackup(owner: MaintenanceOwner, path: string, source: number, ceiling: number, backup: MaintenanceBackup): Promise<string> {
  return (await bindMaintenanceBackup(owner, path, source, ceiling, backup)).root;
}
/**
 * {@link takeBoundBackup}, returning the accepted backup itself, which one
 * rehearsal may copy. A failure of the callback is thrown as it is; a refusal
 * here is recorded as `validation` for `maintenanceBackupCategory`, which the
 * three callers use to name the category of the failed backup.
 */
export async function bindMaintenanceBackup(owner: MaintenanceOwner, path: string, source: number, ceiling: number, backup: MaintenanceBackup): Promise<BoundBackup> {
  const taken: { calls: number; settled: boolean; snapshot?: { device: number; inode: number }; failure?: { error: unknown }; running?: Promise<void> } = { calls: 0, settled: false };
  const api: MaintenanceBackupSource = {
    backup: (destination, options) => {
      if (++taken.calls > 1) return Promise.reject(atBackupStage("validation", new Error("The maintenance backup takes exactly one snapshot.")));
      const running = (async () => {
        if (typeof destination !== "string") throw new Error("Invalid backup destination.");
        await owner.backup(destination, options);
        const stat = backupStage("validation", () => {
          const written = lstatSync(destination);
          if (!written.isFile()) throw new Error("The snapshot is not a regular file.");
          return written;
        });
        taken.snapshot = { device: stat.dev, inode: stat.ino };
      })().finally(() => { taken.settled = true; });
      // Also handled here, so a rejection the callback ignores is never unhandled, and stays the cause of the refusal below.
      running.catch((error: unknown) => { taken.failure = { error }; });
      taken.running = running;
      return running;
    },
    schemaVersion: () => source,
  };
  let created: Awaited<ReturnType<MaintenanceBackup>>, unfinished: boolean;
  try {
    created = await backup(api, { database: path, schemaVersion: source });
    unfinished = !taken.settled;
  } finally {
    // Never leave a Backup API copy running on the connection the caller closes.
    await taken.running?.catch(() => undefined);
  }
  return backupStage("validation", () => {
    const snapshot = taken.snapshot;
    if (taken.calls !== 1 || unfinished || !snapshot) {
      throw new Error("The backup is not this run's single completed snapshot.", taken.failure && { cause: taken.failure.error });
    }
    if (!created || typeof created.root !== "string") throw new Error("Backup returned no tree.");
    const manifest = parseManifest(created.manifest, ceiling);
    if (manifest.database.schemaVersion !== source) throw new Error("Backup schema version differs from the database.");
    // The tree's own manifest is the one returned, and the tree matches it.
    const stored = parseManifest(readBoundedJson(join(created.root, "manifest.json"), BACKUP_LIMITS.manifestBytes, true), ceiling);
    if (JSON.stringify(stored) !== JSON.stringify(manifest)) throw new Error("Backup manifest differs from the returned one.");
    const file = join(created.root, "state.sqlite3"), stat = lstatSync(file);
    if (!stat.isFile() || stat.dev !== snapshot.device || stat.ino !== snapshot.inode) throw new Error("The backup's database is not this run's snapshot.");
    validateBackup(created.root, manifest, true, ceiling);
    const copy = new Database(file, { readonly: true, fileMustExist: true });
    withCleanup(() => {
      if (inspectSchema(copy, ceiling).version !== source || !sameCheckpoint(checkpoint(copy), checkpoint(owner.database))) throw new Error("The snapshot is not of this source's current state.");
    }, () => { copy.close(); });
    const bound: BoundBackup = Object.freeze({ root: created.root });
    accepted.set(bound, { file, identity: snapshot, database: manifest.database });
    return bound;
  });
}
