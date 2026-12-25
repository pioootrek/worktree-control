import { z } from "zod";
import type { UserExportResultDto } from "@/shared/contracts/user-backup-results";
import type { UserScheduleSettings } from "@/shared/contracts/user-backup-operations";

export const ownerSchema = z.union([z.strictObject({ kind: z.literal("account"), accountId: z.string().min(1) }), z.strictObject({ kind: z.enum(["installation", "operator"]) })]);

/** The durable owner of a schedule: never a credential or a session. */
export type ScheduleOwner = z.infer<typeof ownerSchema>;

const artifact = z.strictObject({
  source: z.literal("user-schedule"), scope: z.literal("knowledge-discussions"), projectId: z.string(), targetId: z.string(), scheduleId: z.uuid(),
  version: z.number(), executionId: z.uuid(), dueAt: z.string(), data: z.record(z.string(), z.unknown()),
});
/** Format 1, written before D3-10, names its owner by a principal ID (`legacyOwner`). */
export const artifactSchema = z.discriminatedUnion("format", [
  artifact.extend({ format: z.literal(1), ownerId: z.string() }),
  artifact.extend({ format: z.literal(2), owner: ownerSchema }),
]);
export type UserExportArtifact = z.infer<typeof artifactSchema>;

/** One accepted run of a schedule: what it exports, for whom and where, fixed when it was queued. */
export interface UserExportExecution {
  executionId: string;
  configuration: UserScheduleSettings & { id: string; owner: ScheduleOwner; version: number };
  dueAt: number;
  deadline: number | null;
  state: UserExportResultDto["state"];
  finishedAt: string | null;
  destination: string;
  hash: string | null;
  /** The recovery binding of a run recorded before D3-10. Its configuration had other fields. */
  binding: string | null;
}

/** A principal of an earlier release: the installation itself, or the account that has kept its ID since the upgrade. */
export function legacyOwner(principalId: string): ScheduleOwner {
  return principalId === "installation" ? { kind: "installation" } : { kind: "account", accountId: principalId };
}

export function sameOwner(left: ScheduleOwner, right: ScheduleOwner): boolean {
  return left.kind === right.kind && (left.kind !== "account" || (right.kind === "account" && left.accountId === right.accountId));
}

/** Whether a file is the export of exactly this run. */
export function describesExecution(value: UserExportArtifact, execution: UserExportExecution): boolean {
  const config = execution.configuration;
  return sameOwner(value.format === 2 ? value.owner : legacyOwner(value.ownerId), config.owner) && value.scope === config.scope && value.projectId === config.projectId && value.targetId === config.targetId && value.scheduleId === config.id
    && value.version === config.version && value.executionId === execution.executionId && value.dueAt === new Date(execution.dueAt).toISOString();
}
