import { humanConfigurationMutationSchema } from "@/shared/contracts/human-configuration";
import type Database from "better-sqlite3";
import { z } from "zod";
import { humanRuntimePermissionsSchema } from "@/shared/contracts/runtime-memberships";
import { createHash } from "node:crypto";
import { HUMAN_RUNTIME_LIMITS } from "@/server/modules/runtime";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const instant = z.string().datetime();
const contextSchema = z.strictObject({
  request: humanConfigurationMutationSchema,
  authority: z.strictObject({ principalId: z.string().min(1).max(160), sessionKey: digest, evidenceKey: digest,
    generation: z.number().int().nonnegative(), membershipRevision: z.number().int().positive(), deadline: instant,
    permissions: humanRuntimePermissionsSchema }),
  projectId: z.string().min(1), key: z.string().min(1).max(120), fingerprint: digest,
  reservationId: z.string().uuid().nullable(), worktreePath: z.string().min(1).max(4096).nullable(),
});
const receiptBase = { schemaVersion: z.literal(1), operationId: z.string().uuid(), projectId: z.string().uuid(),
  configurationRevision: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), outcome: z.enum(["completed", "noop"]),
  replayed: z.literal(false), observedAt: instant };
const receiptSchema = z.discriminatedUnion("operation", [
  z.strictObject({ ...receiptBase, operation: z.literal("select_environment_profile"), selectedProfile: z.string().min(1).max(40) }),
  z.strictObject({ ...receiptBase, operation: z.literal("set_test_preset_timeout"), presetId: z.string().min(1).max(160), timeoutMs: z.number().int().min(1).max(86400000).nullable() }),
]);
type IntentRow = { session_key: string; idempotency_key: string; principal_id: string; project_id: string;
  membership_revision: number; fingerprint: string; reservation_id: string | null; state: "pending" | "complete";
  configuration_bound: number; result_json: string | null; retain_until: string; configuration_context_json: string | null };
/** Schema 48 evidence remains admissible after retirement of the provider-specific writer. */
export function validateHumanConfigurationHistory(database: Database.Database): void {
  for (const row of database.prepare("SELECT * FROM human_runtime_intents WHERE configuration_bound=1 OR configuration_context_json IS NOT NULL").iterate() as Iterable<IntentRow>) {
    const context = contextSchema.parse(JSON.parse(row.configuration_context_json ?? "null"));
    const request = context.request;
    const fingerprint = createHash("sha256").update(JSON.stringify([
      "human-configuration", request, context.reservationId, context.worktreePath,
    ])).digest("hex");
    if (request.projectId !== context.projectId || request.idempotencyKey !== context.key || (request.reservationId ?? null) !== context.reservationId
      || (request.operation === "set_test_preset_timeout" && request.worktreePath !== context.worktreePath)
      || context.fingerprint !== fingerprint) throw new Error("Invalid human configuration fingerprint");
    if (row.configuration_bound !== 1 || context.authority.sessionKey !== row.session_key || context.key !== row.idempotency_key || context.authority.principalId !== row.principal_id
      || context.projectId !== row.project_id || context.authority.membershipRevision !== row.membership_revision || context.fingerprint !== row.fingerprint
      || context.reservationId !== row.reservation_id || context.authority.deadline !== row.retain_until) throw new Error("Invalid human configuration context");
    if (row.state === "complete") {
      const r = receiptSchema.parse(JSON.parse(row.result_json!));
      if (r.projectId !== context.projectId || r.operation !== request.operation || Buffer.byteLength(row.result_json!) > HUMAN_RUNTIME_LIMITS.receiptBytes
        || r.configurationRevision !== request.expectedRevision + (r.outcome === "completed" ? 1 : 0)
        || (r.operation === "select_environment_profile" && request.operation === r.operation && r.selectedProfile !== request.name)
        || (r.operation === "set_test_preset_timeout" && request.operation === r.operation && (r.presetId !== request.presetId || r.timeoutMs !== request.timeoutMs))) throw new Error("Invalid human configuration receipt");
    }
  }
}
