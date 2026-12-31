import { z } from "zod";

/**
 * Maintenance backups: `pre-migration-v<n>-<uuid>` (taken by earlier releases at
 * an ordinary start), `pre-establishment-v<n>-<uuid>` (`auth fence establish
 * --backup-dir`), `pre-upgrade-v<n>-<uuid>` (`upgrade apply --backup-dir`) and
 * `pre-project-id-repair-v<n>-<uuid>` (the offline project ID repair), where
 * `n` is the source schema. They are plain trees the operator removes:
 * always protected in the catalogue, never retention candidates, and counted
 * toward catalogue capacity when they sit in the configured backup directory.
 */
export const MAINTENANCE_BACKUP_PATTERN = /^(pre-migration|pre-establishment|pre-upgrade|pre-project-id-repair)-v[0-9]+-[0-9a-f-]{36}$/;
/** Whether a catalogue ID names a maintenance backup; see {@link MAINTENANCE_BACKUP_PATTERN}. */
export function isMaintenanceBackupId(id: string): boolean { return MAINTENANCE_BACKUP_PATTERN.test(id); }
export const backupIdSchema = z.string().regex(/^(backup-[0-9a-f-]{36}|(pre-migration|pre-establishment|pre-upgrade|pre-project-id-repair)-v[0-9]+-[0-9a-f-]{36})$/);
/** Bounded admission/preflight evidence. Bytes for capacity reasons, counts otherwise. */
export const backupLimitSchema = z.object({
  reason: z.enum(["catalog_bytes", "filesystem_space", "manual_history", "service_history", "queue", "catalog_scan", "catalog_entries", "snapshot_bytes"]),
  current: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  required: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  maximum: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
}).strict();
export type BackupLimit = z.infer<typeof backupLimitSchema>;
