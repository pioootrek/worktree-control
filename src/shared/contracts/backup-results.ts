import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";
import { backupIdSchema, backupLimitSchema } from "./backups";
import { BACKUP_DESTINATION_ID, isBackupOperationId, type BackupOperationId } from "./backup-operations";

/**
 * Release DTOs of the installation backups (D3-11). Browser-safe.
 *
 * No result carries a host path, a principal, a key or a credential, nor the
 * address of the remote repository. `backup.remote_status` alone names the
 * repository binding and snapshots by their digests; the results a mutation
 * retains do not.
 */

/** 1024 copies and 50 requests exceed the ordinary response. */
export const BACKUP_OVERVIEW_BYTES = 512 * 1024;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.string().max(32).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/).refine(value => Number.isFinite(Date.parse(value)));
const digest = z.string().regex(/^[a-f0-9]{64}$/);

const restoreJob = z.strictObject({
  operationId: z.uuid(),
  /** Null for a copy the operator named by its path. */
  backupId: backupIdSchema.nullable(),
  /** `requested`: accepted, the controller still runs. `verified`: the copy is installed. */
  state: z.enum(["requested", "maintenance", "executing", "verified", "interrupted", "failed"]), createdAt: instant,
});
/** A copy written to a path of the operator has no catalogue entry, but the same kind of ID. */
const backupJob = z.strictObject({
  operationId: z.uuid(), backupId: backupIdSchema, state: z.enum(["queued", "running", "succeeded", "failed", "interrupted"]),
  createdAt: instant, finishedAt: instant.nullable(), error: z.enum(["backup_failed", "backup_interrupted", "backup_limit"]).nullable(),
  /** Absent for an outcome whose precise limit was not recorded. */
  limit: backupLimitSchema.optional(),
});
const copy = z.strictObject({
  id: backupIdSchema, createdAt: instant.nullable(), sizeBytes: count.nullable(),
  compatibility: z.enum(["supported", "unsupported"]), verification: z.enum(["verified", "unverified", "failed"]), protected: z.boolean(),
});
const confirmation = z.strictObject({ backupId: backupIdSchema, dataAt: instant, confirmedAt: instant, snapshotId: digest });
const transfer = z.strictObject({
  backupId: backupIdSchema, dataAt: instant, sizeBytes: count, state: z.enum(["pending", "running", "confirmed", "failed"]), attempts: count,
  nextAt: count.nullable(), confirmedAt: instant.nullable(), snapshotId: digest.nullable(),
  error: z.enum(["remote_failed", "remote_interrupted", "remote_inventory_changed"]).nullable(), retryGeneration: count,
  reconciliation: z.strictObject({ passes: count, classified: count, readReservedBytes: count }).nullable(),
});
/** The transfer of one copy after a re-upload or retry was accepted. */
const acceptedTransfer = z.strictObject({ backupId: backupIdSchema, state: transfer.shape.state, retryGeneration: count });

const resultSchemas = {
  "backup.overview": z.strictObject({
    policy: z.strictObject({
      destinations: z.array(z.strictObject({ id: z.literal(BACKUP_DESTINATION_ID) })).max(1),
      intervalSeconds: count.nullable(), retainCount: count, retainDays: count, maxBytes: count, timeoutSeconds: count, queueLimit: count,
      /** What the operator allows over HTTP and MCP, beside the permission. */
      networkActions: z.array(z.enum(["create", "restore"])).max(2),
    }),
    schedule: z.strictObject({
      nextAt: instant.nullable(), lastOperation: backupJob.nullable(), error: z.enum(["backup_failed", "backup_limit"]).nullable(),
      limit: backupLimitSchema.optional(), retention: z.enum(["idle", "succeeded", "failed"]),
    }),
    /** Newest first. */
    copies: z.array(copy).max(1024),
    operations: z.array(backupJob).max(50),
  }),
  "backup.create": backupJob,
  "backup.preview": z.strictObject({
    backup: copy, scope: z.literal("entire-installation"),
    /** What the copy holds and which version wrote it. */
    applicationVersion: z.string().min(1).max(128), schemaVersion: count, attachments: count,
    /** Tokens, sessions, passwords and agent credentials stop working, those of the copy included. */
    invalidatesCredentials: z.literal(true), stopsManagedProcessesAndTests: z.literal(true),
    /** The controller stays stopped until the operator resumes it on the host. */
    needsOperatorOnHost: z.literal(true),
  }),
  "backup.restore": restoreJob,
  "backup.status": z.discriminatedUnion("kind", [backupJob.extend({ kind: z.literal("create") }), restoreJob.extend({ kind: z.literal("restore") })]),
  "backup.monitor": z.strictObject({
    format: z.literal(1), observedAt: instant, scheduleEnabled: z.boolean(), maintenance: z.boolean(),
    local: z.strictObject({
      dataAt: instant.nullable(),
      lastAttempt: z.strictObject({ dataAt: instant, state: backupJob.shape.state, error: backupJob.shape.error }).nullable(),
      error: z.enum(["backup_failed", "backup_limit", "retention_failed", "metadata_unavailable"]).nullable(),
    }),
    remote: z.strictObject({
      enabled: z.boolean(), dataAt: instant.nullable(), confirmedAt: instant.nullable(), pending: z.number().int().nonnegative().max(4096),
      error: z.enum(["remote_failed", "remote_limit"]).nullable(),
    }),
  }),
  "backup.remote_status": z.strictObject({
    enabled: z.boolean(), pending: count, error: z.enum(["remote_failed", "remote_limit"]).nullable(), lastConfirmed: confirmation.nullable(),
    /** A confirmed transfer proves an authenticated snapshot, not a recovery. */
    recovery: z.literal("not-measured"),
    destinationId: digest.nullable(), rebindGeneration: count,
    archives: z.array(z.strictObject({ destinationId: digest, receipts: count, pinned: count, lastConfirmed: confirmation.nullable() })).max(4),
    transfers: z.array(transfer).max(50),
  }),
  "backup.remote_reupload": acceptedTransfer,
  "backup.remote_retry": acceptedTransfer,
  "backup.remote_rebind": z.strictObject({ destinationId: digest, generation: count, archivedRepositories: count, newTargetInitiallyProtected: z.literal(false) }),
} satisfies Record<BackupOperationId, z.ZodType>;

type BackupResults = { [K in BackupOperationId]: z.output<(typeof resultSchemas)[K]> };
export type BackupResult<N extends BackupOperationId> = BackupResults[N];
export type BackupJobDto = z.output<typeof backupJob>;
export type RestoreJobDto = z.output<typeof restoreJob>;
export type BackupCopyDto = z.output<typeof copy>;

/** Return a fresh, allowlisted DTO. Callers match its target to their request. */
export function decodeBackupResult<N extends BackupOperationId>(id: N, raw: unknown): BackupResult<N> {
  try {
    if (isBackupOperationId(id)) {
      const schema: z.ZodType = resultSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "result"));
      if (result.success) return result.data as BackupResult<N>;
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}
