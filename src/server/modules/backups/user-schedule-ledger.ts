import { z } from "zod";
import { userExportReasons, userExportStates, userScheduleSuspensions } from "@/shared/contracts/user-backup-results";
import { userScheduleSettings } from "@/shared/contracts/user-backup-operations";
import { ownerSchema } from "./user-export-artifact";

const settings = userScheduleSettings.extend({ projectId: z.string().min(1).max(160) });
/** What one version of a schedule asks for. A queued run keeps the job it was accepted with. */
const jobSchema = settings.extend({ id: z.uuid(), owner: ownerSchema, version: z.number().int().positive(), restoreGeneration: z.string() });
const scheduleSchema = jobSchema.extend({
  nextAt: z.number().nullable(), suspended: z.enum(userScheduleSuspensions).nullable(), reason: z.enum(userExportReasons).nullable(), retention: z.enum(["idle", "succeeded", "failed"]),
});
const executionSchema = z.strictObject({
  executionId: z.uuid(), configuration: jobSchema, dueAt: z.number(), deadline: z.number().nullable(), state: z.enum(userExportStates),
  reason: z.enum(userExportReasons).nullable(), finishedAt: z.string().nullable(), destination: z.string(), hash: z.string().nullable(),
  bytes: z.number().nonnegative(), binding: z.string().length(64).nullable(),
});
export const ledgerSchema = z.strictObject({ format: z.literal(3), schedules: z.array(scheduleSchema).max(256), executions: z.array(executionSchema).max(2048) });
export type ScheduleLedger = z.infer<typeof ledgerSchema>;
export type StoredSchedule = z.infer<typeof scheduleSchema>;
export type StoredExecution = z.infer<typeof executionSchema>;
