import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";

/**
 * D3-10, dispositions 3.10: export schedules of a user, their results and
 * files, and the recovery of files left in the export targets. Browser-safe.
 *
 * No input names an owner, a credential or a path. A schedule's ID comes from
 * the server: a save without `scheduleId` creates one, a save with it changes
 * the version in `expectedVersion`. The idempotency key is the runner's
 * request option, never an input field.
 */

export const USER_BACKUP_INVALID_INPUT = "invalid_user_backup_input";
export const USER_BACKUP_SCOPE = "knowledge-discussions";
export const USER_BACKUP_PAGE_MAX = 100;
export const USER_BACKUP_MIN_INTERVAL_SECONDS = 60;
export const USER_BACKUP_MAX_INTERVAL_SECONDS = 30 * 86_400;

const page = { limit: z.number().int().min(1).max(USER_BACKUP_PAGE_MAX).default(USER_BACKUP_PAGE_MAX), cursor: z.uuid().optional() };
export const userBackupTargetId = z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/);
export const userScheduleSettings = z.strictObject({
  projectId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/), scope: z.literal(USER_BACKUP_SCOPE), targetId: userBackupTargetId, enabled: z.boolean(),
  intervalSeconds: z.number().int().min(USER_BACKUP_MIN_INTERVAL_SECONDS).max(USER_BACKUP_MAX_INTERVAL_SECONDS),
  retainCount: z.number().int().min(1).max(1000), retainDays: z.number().int().min(1).max(3650),
});
export type UserScheduleSettings = z.output<typeof userScheduleSettings>;

export const userBackupSchemas = Object.freeze({
  "user_backup.overview": z.strictObject({}),
  "user_backup.save": userScheduleSettings.extend({
    scheduleId: z.uuid().optional(), expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1).optional(),
  }).refine(input => (input.scheduleId === undefined) === (input.expectedVersion === undefined)),
  /** Results of the schedules, newest first. */
  "user_backup.status": z.strictObject({ scheduleId: z.uuid().optional(), ...page }),
  "user_backup.artifact": z.strictObject({ executionId: z.uuid() }),
  /** Files of finished exports, oldest first. */
  "user_export.recovery_list": z.strictObject(page),
  "user_export.recovery_preview": z.strictObject({ executionId: z.uuid() }),
  "user_export.recovery_cleanup": z.strictObject({ executionId: z.uuid(), confirmation: z.string().regex(/^[a-f0-9]{64}$/) }),
});

export type UserBackupOperationId = keyof typeof userBackupSchemas;
export const userBackupOperationIds = Object.freeze(Object.keys(userBackupSchemas) as UserBackupOperationId[]);
export const userBackupMutationIds = Object.freeze(["user_backup.save", "user_export.recovery_cleanup"] as const satisfies readonly UserBackupOperationId[]);
export type UserBackupMutationId = (typeof userBackupMutationIds)[number];
type UserBackupInputs = { [K in UserBackupOperationId]: z.output<(typeof userBackupSchemas)[K]> };
export type UserBackupInput<N extends UserBackupOperationId> = UserBackupInputs[N];
export type UserBackupRequest = { [N in UserBackupOperationId]: { operation: N; input: UserBackupInput<N> } }[UserBackupOperationId];

export function isUserBackupOperationId(id: unknown): id is UserBackupOperationId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(userBackupSchemas, id);
}

/** Validates one input. The message is one fixed code: never the input or a Zod issue. */
export function parseUserBackupInput<N extends UserBackupOperationId>(id: N, raw: unknown): UserBackupInput<N> {
  try {
    if (isUserBackupOperationId(id)) {
      const schema: z.ZodType = userBackupSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return result.data as UserBackupInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  throw new Error(USER_BACKUP_INVALID_INPUT);
}
