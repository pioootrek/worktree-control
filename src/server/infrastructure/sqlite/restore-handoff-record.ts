import { createHash } from "node:crypto";
import { z } from "zod";
import { restoreActorSchema } from "./restore-recovery";

/**
 * The backups module's durable record envelope and its restore handoff
 * schema, pure (no file access), shared by the backups module
 * (`modules/backups/records.ts`, `restore-operations.ts`) and the security
 * fence's read-only observation (`restore-handoff-observation.ts`), so both
 * accept exactly the same records.
 */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
/** The checksum of a record's payload: SHA-256 of its canonical JSON (keys sorted at every level). */
export const recordHash = (value: unknown): string => createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
/** The byte bound of one durable backup operation record. */
export const BACKUP_RECORD_LIMIT = 4 * 1024 * 1024;
/** A parsed `{ payload, sha256 }` envelope whose payload matches `schema` and its checksum; anything else throws. */
export function parseBackupRecord<T>(value: unknown, schema: z.ZodType<T>): T {
  const record = z.object({ payload: schema, sha256: z.string() }).strict().parse(value);
  if (record.sha256 !== recordHash(record.payload)) throw new Error("Corrupt backup operation record; preserve it for inspection.");
  return record.payload;
}

const authenticationSchema = z.object({ mode: z.enum(["legacy", "open", "token", "better-auth"]), generation: z.number().int().nonnegative(), token: z.object({ id: z.uuid(), prefix: z.string(), verifierHash: z.string().regex(/^[0-9a-f]{64}$/), createdAt: z.iso.datetime() }).strict().nullable() }).strict();
const handoffFields = {
  actor: restoreActorSchema, operationId: z.uuid(), createdAt: z.iso.datetime(),
  state: z.enum(["requested", "maintenance", "executing", "verified", "interrupted", "failed"]),
  authentication: authenticationSchema.nullable(), local: z.boolean(),
};
/** The restore handoff (`<database>.backup-operations/handoff.json`) payload. Format 1 predates pending selections: its policy mode was also execution authority. */
export const restoreHandoffSchema = z.union([
  z.object({ format: z.literal(1), ...handoffFields }).strict(),
  z.object({ format: z.literal(2), ...handoffFields,
    executionMode: z.enum(["legacy", "open", "token", "better-auth"]),
  }).strict().superRefine((record, context) => {
    if (record.local !== (record.actor.actorId === "local-admin")
      || (record.authentication?.token && record.authentication.token.prefix !== `wsi_${record.authentication.token.id}`)
      || (["maintenance", "executing", "verified"].includes(record.state) && !record.authentication)
      || (!record.local && (record.executionMode !== "token"
        || (record.authentication !== null && record.actor.actorId !== `installation:${record.authentication?.token?.id}`)))) {
      context.addIssue({ code: "custom", message: "Invalid restore execution authority." });
    }
  }),
]);
export type RestoreHandoff = z.infer<typeof restoreHandoffSchema>;
/** The states `assertNoUnfinishedBackupHandoff` accepts as finished. */
export const FINISHED_RESTORE_HANDOFF_STATES: ReadonlySet<RestoreHandoff["state"]> = new Set(["verified", "failed", "interrupted"]);
