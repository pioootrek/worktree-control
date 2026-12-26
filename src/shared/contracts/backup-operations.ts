import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";
import { backupIdSchema } from "./backups";

/**
 * D3-11, dispositions 9: copies of the whole installation and their encrypted
 * transfer. Browser-safe.
 *
 * A caller names a configured destination by its ID and a copy by its
 * catalogue ID. `path` and `targetConfigPath` name files of the host and are
 * accepted only from the local operator. No input names a principal or a
 * credential. The idempotency key is the runner's request option;
 * `backup.status` alone takes the key of an earlier request.
 */

export const BACKUP_INVALID_INPUT = "invalid_backup_input";
/** The one destination an installation configures (`--backup-dir`). */
export const BACKUP_DESTINATION_ID = "default";
/** Typed by whoever restores: a restore replaces every project, account and record. */
export const RESTORE_CONFIRMATION = "replace-entire-installation";

const hostPath = z.string().min(2).max(4096).refine(path => path.startsWith("/") && !/[\u0000-\u001f\u007f-\u009f]/.test(path));
const requestKey = z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/);

export const backupSchemas = Object.freeze({
  "backup.overview": z.strictObject({}),
  "backup.create": z.strictObject({ destinationId: z.literal(BACKUP_DESTINATION_ID).optional(), path: hostPath.optional() })
    .refine(input => input.destinationId === undefined || input.path === undefined),
  "backup.preview": z.strictObject({ backupId: backupIdSchema }),
  "backup.restore": z.strictObject({ backupId: backupIdSchema.optional(), path: hostPath.optional(), confirmation: z.literal(RESTORE_CONFIRMATION) })
    .refine(input => (input.backupId === undefined) !== (input.path === undefined)),
  /**
   * By the ID a request answered with, or by the caller's own key when that
   * answer was lost: `request` then says what the key was given to.
   */
  "backup.status": z.strictObject({ operationId: z.uuid().optional(), idempotencyKey: requestKey.optional(), request: z.enum(["create", "restore"]).optional() })
    .refine(input => input.operationId === undefined ? input.idempotencyKey !== undefined && input.request !== undefined : input.idempotencyKey === undefined && input.request === undefined),
  "backup.monitor": z.strictObject({}),
  "backup.remote_status": z.strictObject({}),
  "backup.remote_reupload": z.strictObject({ backupId: backupIdSchema }),
  /** `generation` is the one after the transfer's `retryGeneration`. Repeating an accepted one changes nothing. */
  "backup.remote_retry": z.strictObject({ backupId: backupIdSchema, generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
  /** Offline only. `from` is the current `destinationId`; the file is the restic configuration of the new repository. */
  "backup.remote_rebind": z.strictObject({ from: z.string().regex(/^[a-f0-9]{64}$/), targetConfigPath: hostPath, generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
});

export type BackupOperationId = keyof typeof backupSchemas;
export const backupOperationIds = Object.freeze(Object.keys(backupSchemas) as BackupOperationId[]);
export const backupMutationIds = Object.freeze(["backup.create", "backup.restore", "backup.remote_reupload", "backup.remote_retry", "backup.remote_rebind"] as const satisfies readonly BackupOperationId[]);
export type BackupMutationId = (typeof backupMutationIds)[number];
/** Needs the exclusive controller lock, so no listener serves it (OPEN-11). */
export const backupOfflineOnlyIds = Object.freeze(["backup.remote_rebind"] as const satisfies readonly BackupOperationId[]);
type BackupInputs = { [K in BackupOperationId]: z.output<(typeof backupSchemas)[K]> };
export type BackupInput<N extends BackupOperationId> = BackupInputs[N];
export type BackupRequest = { [N in BackupOperationId]: { operation: N; input: BackupInput<N> } }[BackupOperationId];

export function isBackupOperationId(id: unknown): id is BackupOperationId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(backupSchemas, id);
}

/** Validates one input. The message is one fixed code: never the input, a path or a Zod issue. */
export function parseBackupInput<N extends BackupOperationId>(id: N, raw: unknown): BackupInput<N> {
  try {
    if (isBackupOperationId(id)) {
      const schema: z.ZodType = backupSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return result.data as BackupInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  throw new Error(BACKUP_INVALID_INPUT);
}
