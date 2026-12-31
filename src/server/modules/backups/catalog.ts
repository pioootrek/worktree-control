import { lstatSync, mkdtempSync, opendirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backupIdSchema, isMaintenanceBackupId } from "@/shared/contracts/backups";
import type { BackupCopyDto } from "@/shared/contracts/backup-results";
import { BACKUP_LIMITS, backupCheckUnfinished, intermediateSource, parseManifest, readBoundedJson, verifyBackupSnapshot, type ControllerBackupManifest } from "@/server/infrastructure/sqlite";
import { privateDirectory } from "@/server/private-storage";
import { BackupError } from "./policy";
import { SnapshotVerifier } from "./snapshot-verifier";
export const manifestBytes = (manifest: ControllerBackupManifest): number => manifest.database.size + manifest.attachments.reduce((sum, file) => sum + file.size, 0);
/** Catalog paths are resolved exclusively from IDs inside the CLI destination. */
export class BackupCatalog {
  private readonly verifier: SnapshotVerifier;
  readonly verifyingIds = new Set<string>();
  constructor(private readonly root: string | undefined, private readonly scratch: string, private readonly maxBytes: number = BACKUP_LIMITS.totalBytes, timeoutSeconds = 300) { this.verifier = new SnapshotVerifier(scratch, timeoutSeconds, maxBytes); }
  path(id: string): string {
    if (!backupIdSchema.safeParse(id).success || !this.root) throw new BackupError("backup_invalid");
    const path = join(privateDirectory(this.root), id), stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) throw new BackupError("backup_missing", 404);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new BackupError("backup_invalid");
    return path;
  }
  manifest(id: string): ControllerBackupManifest { return parseManifest(readBoundedJson(join(this.path(id), "manifest.json"), BACKUP_LIMITS.manifestBytes, true)); }
  /**
   * Reads manifests only, never a database. A copy whose manifest declares an
   * intermediate schema (`intermediateSource`) is unsupported, as its
   * verification and restore refuse it; its known size still counts toward the
   * catalogue's bytes.
   */
  list(): BackupCopyDto[] {
    if (!this.root) return [];
    const entries: BackupCopyDto[] = [], directory = opendirSync(privateDirectory(this.root)); let visited = 0;
    try {
      for (;;) {
        const item = directory.readSync(); if (!item) break;
        if (++visited > 4096) throw new BackupError("backup_limit", 400, { reason: "catalog_scan", current: visited - 1, required: 1, maximum: 4096 });
        if (!backupIdSchema.safeParse(item.name).success) continue;
        if (entries.length >= 1024) throw new BackupError("backup_limit", 400, { reason: "catalog_entries", current: entries.length, required: 1, maximum: 1024 });
        try {
          const manifest = this.manifest(item.name), known = { id: item.name, createdAt: manifest.createdAt, sizeBytes: manifestBytes(manifest) };
          entries.push(intermediateSource(manifest.database.schemaVersion)
            ? { ...known, compatibility: "unsupported", verification: "failed", protected: true }
            : { ...known, compatibility: "supported", verification: "unverified", protected: isMaintenanceBackupId(item.name) });
        } catch {
          entries.push({ id: item.name, createdAt: null, sizeBytes: null, compatibility: "unsupported", verification: "failed", protected: true });
        }
      }
    } finally { directory.closeSync(); }
    return entries.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
  }
  verify(id: string): ControllerBackupManifest {
    return this.verifyPath(this.path(id));
  }
  async verifyAsync(id: string, signal?: AbortSignal): Promise<ControllerBackupManifest> {
    if (this.verifyingIds.has(id)) throw new BackupError("backup_busy", 503);
    this.verifyingIds.add(id);
    try { return await this.verifyPathAsync(this.path(id), signal); }
    catch (error) { throw error instanceof BackupError ? error : backupCheckUnfinished(error) ? new BackupError("backup_failed") : new BackupError("backup_invalid", 409); }
    finally { this.verifyingIds.delete(id); }
  }
  async verifyPathAsync(source: string, signal?: AbortSignal): Promise<ControllerBackupManifest> {
    privateDirectory(source);
    const manifest = parseManifest(readBoundedJson(join(source, "manifest.json"), BACKUP_LIMITS.manifestBytes, true));
    if (manifestBytes(manifest) > this.maxBytes) throw new BackupError("backup_limit", 400, { reason: "snapshot_bytes", current: 0, required: manifestBytes(manifest), maximum: this.maxBytes });
    return this.verifier.verify(source, signal);
  }
  async close(): Promise<void> { await this.verifier.close(); }
  /** Only server-recorded destinations or catalog paths may reach this method. */
  verifyPath(source: string): ControllerBackupManifest {
    const stat = lstatSync(source);
    if (!stat.isDirectory() || (stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) throw new BackupError("backup_invalid");
    privateDirectory(source);
    const temporary = mkdtempSync(join(this.scratch, ".verify-"));
    try {
      return verifyBackupSnapshot(source, this.scratch, temporary);
    } finally { rmSync(temporary, { recursive: true, force: true }); }
  }
}
