import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";
import {
  isUserBackupOperationId, USER_BACKUP_PAGE_MAX, USER_BACKUP_SCOPE, userBackupTargetId, userScheduleSettings, type UserBackupOperationId,
} from "./user-backup-operations";

/**
 * Release DTOs of the user export operations (D3-10). Browser-safe.
 *
 * `user_backup.artifact` alone carries content. The recovery operations
 * release execution IDs, states, sizes and times: never a path, a content, an
 * owner or a project. No result names a credential.
 */

/** Why a schedule stopped until somebody who may change it saves it again. */
export const userScheduleSuspensions = Object.freeze(["owner_unavailable", "permission_lost", "project_unavailable", "restored", "upgraded"] as const);
export type UserScheduleSuspension = (typeof userScheduleSuspensions)[number];
/** Why one due export was skipped, refused or failed. `disabled` and `forbidden` occur only in results from before D3-10. */
export const userExportReasons = Object.freeze([...userScheduleSuspensions, "policy", "limit", "busy", "changed", "failed", "interrupted", "disabled", "forbidden"] as const);
export type UserExportReason = (typeof userExportReasons)[number];
export const userExportStates = Object.freeze(["queued", "running", "succeeded", "failed", "interrupted", "denied"] as const);

/** The largest file of one export; its envelope is written and read in one piece. */
export const USER_EXPORT_ARTIFACT_BYTES = 4 * 1024 ** 2 - 4096;
/** An export of the largest size inside its response. */
export const USER_EXPORT_RESPONSE_BYTES = 4 * 1024 ** 2 + 64 * 1024;
export const USER_BACKUP_OVERVIEW_BYTES = 1024 ** 2;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const instant = z.string().max(32).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/).refine(value => Number.isFinite(Date.parse(value)));
/** Schedules from before the project ID grammar keep the ID they had. */
const projectId = z.string().min(1).max(160);
const owner = z.union([z.strictObject({ kind: z.literal("account"), accountId: z.string().min(1).max(160) }), z.strictObject({ kind: z.enum(["installation", "operator"]) })]);

const exportResult = z.strictObject({
  executionId: z.uuid(), scheduleId: z.uuid(), projectId, version, dueAt: instant, finishedAt: instant.nullable(),
  state: z.enum(userExportStates), reason: z.enum(userExportReasons).nullable(), available: z.boolean(),
});
const schedule = userScheduleSettings.extend({
  projectId, scheduleId: z.uuid(), version, owner,
  /** Whether the caller itself is the owner. Full authority also sees the schedules of others. */
  own: z.boolean(),
  nextAt: instant.nullable(), suspended: z.enum(userScheduleSuspensions).nullable(), reason: z.enum(userExportReasons).nullable(),
  retention: z.enum(["idle", "succeeded", "failed"]), lastResult: exportResult.nullable(),
});
const recoveryState = z.enum(["publication", "pending", "completed"]).nullable();
const recoverable = { executionId: z.uuid(), state: z.enum(["succeeded", "failed", "interrupted"]), recoveryState, dueAt: instant, finishedAt: instant.nullable() };
const discussion = { id: z.string().min(1).max(160), body: z.string(), revision: version, createdAt: z.string().max(64), updatedAt: z.string().max(64) };

const resultSchemas = {
  "user_backup.overview": z.strictObject({
    policy: z.strictObject({
      enabled: z.boolean(), minIntervalSeconds: count, maxSchedules: count, maxBytes: count, timeoutSeconds: count, queueLimit: count, retainCount: count, retainDays: count,
    }),
    /** Projects the operator allows and the caller may export now. */
    projects: z.array(z.strictObject({ projectId, name: z.string().min(1).max(160) })).max(256),
    /** Empty without such a project. */
    targets: z.array(userBackupTargetId).max(16),
    schedules: z.array(schedule).max(256),
    /** How many more schedules the caller may own. */
    remainingSchedules: count,
    /** New work waits: the controller is in maintenance or cannot write its records. */
    busy: z.boolean(),
  }),
  "user_backup.save": z.strictObject({ scheduleId: z.uuid(), projectId, version }),
  "user_backup.status": z.strictObject({ results: z.array(exportResult).max(USER_BACKUP_PAGE_MAX), nextCursor: z.uuid().nullable() }),
  "user_backup.artifact": z.strictObject({
    executionId: z.uuid(), scheduleId: z.uuid(), projectId, scope: z.literal(USER_BACKUP_SCOPE), version, dueAt: instant,
    data: z.strictObject({
      project: z.strictObject({ id: projectId, name: z.string().min(1).max(160) }),
      threads: z.array(z.strictObject({ ...discussion, title: z.string() })).max(1000),
      replies: z.array(z.strictObject({ ...discussion, threadId: z.string().min(1).max(160) })).max(1000),
    }),
  }),
  "user_export.recovery_list": z.strictObject({
    items: z.array(z.strictObject({ ...recoverable, bytes: count.nullable() })).max(USER_BACKUP_PAGE_MAX), nextCursor: z.uuid().nullable(),
  }),
  "user_export.recovery_preview": z.strictObject({
    ...recoverable, bytes: count, staging: z.boolean(), eligible: z.boolean(), confirmation: z.string().regex(/^[a-f0-9]{64}$/),
  }),
  "user_export.recovery_cleanup": z.strictObject({ executionId: z.uuid(), bytes: count }),
} satisfies Record<UserBackupOperationId, z.ZodType>;

type UserBackupResults = { [K in UserBackupOperationId]: z.output<(typeof resultSchemas)[K]> };
export type UserBackupResult<N extends UserBackupOperationId> = UserBackupResults[N];
export type UserScheduleDto = z.output<typeof schedule>;
export type UserExportResultDto = z.output<typeof exportResult>;

/** Return a fresh, allowlisted DTO. Callers match its target to their request. */
export function decodeUserBackupResult<N extends UserBackupOperationId>(id: N, raw: unknown): UserBackupResult<N> {
  try {
    if (isUserBackupOperationId(id)) {
      const schema: z.ZodType = resultSchemas[id];
      // An export exceeds the shared copy's text bound. Its strict schema copies every field it accepts.
      const result = schema.safeParse(id === "user_backup.artifact" ? raw : copyConfigurationData(raw, "result"));
      if (result.success) return result.data as UserBackupResult<N>;
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}
