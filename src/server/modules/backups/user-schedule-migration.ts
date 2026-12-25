import { z } from "zod";
import { recordHash } from "./records";
import { legacyOwner } from "./user-export-artifact";
import type { ScheduleLedger } from "./user-schedule-ledger";

/** Formats 1 and 2, read exactly as they were written: a default would change the checksum of a record. */
const reason = z.enum(["disabled", "forbidden", "policy", "limit", "busy", "changed", "failed", "interrupted"]).nullable();
const schedule = z.strictObject({
  projectId: z.string().min(1).max(120), scope: z.literal("knowledge-discussions"), targetId: z.string(), enabled: z.boolean(),
  intervalSeconds: z.number().int().min(60).max(30 * 86400), retainCount: z.number().int().min(1).max(1000), retainDays: z.number().int().min(1).max(3650),
  id: z.uuid(), ownerId: z.string(), version: z.number().int().positive(), nextAt: z.number().nullable(),
  actor: z.strictObject({
    principalId: z.string(), principalKind: z.enum(["owner", "agent", "worker", "installation"]), credentialId: z.string(),
    authenticationMethod: z.enum(["owner_session", "agent_token", "worker_token", "installation_token", "none"]),
  }),
  restoreGeneration: z.string(), reason, retention: z.enum(["idle", "succeeded", "failed"]),
});
const execution = z.strictObject({
  executionId: z.uuid(), configuration: schedule, dueAt: z.number(), deadline: z.number().nullable(), state: z.enum(["queued", "running", "succeeded", "failed", "interrupted", "denied"]),
  reason, finishedAt: z.string().nullable(), destination: z.string(), hash: z.string().nullable(), bytes: z.number().nonnegative(),
});
const ledger = z.strictObject({
  format: z.literal(1), schedules: z.array(schedule).max(256), executions: z.array(execution).max(2048),
  mutations: z.array(z.strictObject({ ownerId: z.string(), key: z.string(), hash: z.string(), response: schedule })).max(1024),
});
export const legacyLedgerSchemas = [ledger, ledger.extend({ format: z.literal(2), mutationGeneration: z.string() })] as const;
type LegacyLedger = z.infer<(typeof legacyLedgerSchemas)[number]>;

/**
 * A schedule of an earlier format was authorized by a credential, which is
 * dropped here and never read as a permission. Settings, versions, results
 * and files stay with the same owner. An enabled schedule stops
 * until somebody who may change it saves it again.
 */
export function migrateUserSchedules(legacy: LegacyLedger): ScheduleLedger {
  const job = ({ projectId, scope, targetId, enabled, intervalSeconds, retainCount, retainDays, id, ownerId, version, restoreGeneration }: LegacyLedger["schedules"][number]) =>
    ({ projectId, scope, targetId, enabled, intervalSeconds, retainCount, retainDays, id, version, restoreGeneration, owner: legacyOwner(ownerId) });
  return {
    format: 3,
    schedules: legacy.schedules.map(value => ({ ...job(value), nextAt: null, suspended: value.enabled ? "upgraded" as const : null, reason: null, retention: value.retention })),
    executions: legacy.executions.map(value => ({ ...value, configuration: job(value.configuration),
      // The recovery journal pins a file by this hash of the run as it was recorded then.
      binding: recordHash({ executionId: value.executionId, configuration: value.configuration, dueAt: value.dueAt, destination: value.destination, deadline: value.deadline }) })),
  };
}
