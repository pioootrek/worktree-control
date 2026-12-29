import { attachmentObjectPath, InvalidAttachmentObject, publishAttachmentObject } from "./attachment-objects";
import { afterCleanup, backupStage, withCleanup } from "./maintenance-backup-failure";
import { durableJson, privateDirectory, syncDirectory } from "./private-storage";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { acquireDatabaseOwnership, inspectSchema, snapshotAttachments } from "./infrastructure/sqlite";

import { hashFile, parseManifest, syncTree, validateBackup, type ControllerBackupManifest } from "./infrastructure/sqlite";
import { prepareOwnedRestore, recoverOwnedRestore, type RestoreActor } from "./infrastructure/sqlite";
export type { ControllerBackupManifest } from "./infrastructure/sqlite";
interface BackupSource { backup(destination: string, options?: { progress: () => number }): Promise<void>; schemaVersion?(): number }

/** A stored object that is refused or missing; any other failure of its copy is left to its own code. */
const objectRefused = (error: unknown) => error instanceof InvalidAttachmentObject || (error as NodeJS.ErrnoException | null)?.code === "ENOENT";

/**
 * Writes one private backup tree and publishes it by renaming its staging
 * directory. A failure is thrown as it happened; its stage is recorded beside
 * it for `maintenanceBackupCategory`. When the staging directory cannot be
 * removed either, both failures are thrown in one error, the first as `cause`.
 */
export async function createControllerBackup(source: BackupSource, destination: string, options: {applicationVersion:string;attachmentDirectory:string;clock?:()=>string;maxBytes?:number;deadline?:number;now?:()=>number;schemaCeiling?:number}): Promise<ControllerBackupManifest> {
  const check = (bytes = 0) => {
    if ((options.now ?? Date.now)() > (options.deadline ?? Infinity) || bytes > (options.maxBytes ?? Infinity)) throw new Error("Backup execution limit exceeded.");
  };
  check();
  const staging = backupStage("destination", () => {
    try {
      lstatSync(destination);
      throw new Error("Backup destination already exists.");
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    privateDirectory(dirname(destination)); const created=mkdtempSync(join(dirname(destination),`.${basename(destination)}.partial-`)); mkdirSync(join(created,"attachments"),{recursive:true,mode:0o700});
    return created;
  });
  try {
    // The owner keeps every published object immutable and retained through this
    // await and the copy below. SQL deletion/rollback never unlinks live objects;
    // offline restore is excluded by the existing database ownership lock.
    const databaseFile=join(staging,"state.sqlite3"); closeSync(openSync(databaseFile,"wx",0o600)); await source.backup(databaseFile, { progress: () => { check(); return 200; } });
    chmodSync(databaseFile, 0o600);
    const { schemaVersion, required } = backupStage("validation", () => {
      const snapshot=new Database(databaseFile,{fileMustExist:true});
      return withCleanup(() => {
        if (snapshot.pragma("journal_mode = DELETE", { simple: true }) !== "delete") throw new Error("Backup snapshot could not become self-contained.");
        return { schemaVersion: inspectSchema(snapshot, options.schemaCeiling).version, required: snapshotAttachments(snapshot) };
      }, () => { snapshot.close(); });
    });
    check(lstatSync(databaseFile).size + required.reduce((sum, item) => sum + item.size, 0));
    const attachments=required.map(({sha256,size})=>{ check(); const file=join(sha256.slice(0,2),sha256);
      const from = backupStage("validation", () => {
        if (!/^[a-f0-9]{64}$/.test(sha256) || !Number.isSafeInteger(size) || size < 0) throw new Error("Invalid attachment metadata.");
        return attachmentObjectPath(options.attachmentDirectory, { sha256, size });
      });
      backupStage("validation", () => publishAttachmentObject(join(staging, "attachments"), { sha256, size }, { path: from }), objectRefused);
      return {file,size,sha256};
    });
    const manifest = backupStage("validation", () => {
      const built: ControllerBackupManifest={formatVersion:1,applicationVersion:options.applicationVersion,createdAt:(options.clock??(()=>new Date().toISOString()))(),database:{file:"state.sqlite3",size:lstatSync(databaseFile).size,sha256:hashFile(databaseFile).sha256,schemaVersion},attachments};
      parseManifest(built, options.schemaCeiling);
      return built;
    });
    durableJson(join(staging,"manifest.json"), manifest);
    backupStage("validation", () => { validateBackup(staging, manifest, true, options.schemaCeiling); syncTree(staging); });
    check(); backupStage("destination", () => { renameSync(staging,destination); syncDirectory(dirname(destination)); }); return manifest;
  } catch(error) { throw afterCleanup(error, () => { rmSync(staging,{recursive:true,force:true}); }); }
}

export function restoreControllerBackup(source: string, databasePath: string, attachmentDirectory?: string, actor?: RestoreActor): void {
  const ownership = acquireDatabaseOwnership(databasePath);
  try {
    prepareOwnedRestore(source, ownership.path, attachmentDirectory ?? join(dirname(ownership.path), "knowledge-attachments"), actor ?? {
      actorId: `local-uid:${process.getuid?.() ?? "unknown"}`, backupId: "offline-cli", idempotencyKey: randomUUID(),
    });
    recoverOwnedRestore(ownership.path);
  } finally { ownership.lock.release(); }
}
