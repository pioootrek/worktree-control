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
/** The durable principal of an accepted backup or restore: never a credential or a session. */
export const storedPrincipalSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("installation") }).strict(),
  z.object({ kind: z.literal("operator") }).strict(),
  z.object({ kind: z.literal("account"), accountId: z.string().min(1).max(160) }).strict(),
]);
/** The name a record keeps for its principal. */
export const storedPrincipalKey = (principal: z.infer<typeof storedPrincipalSchema>): string => principal.kind === "account" ? `account:${principal.accountId}` : principal.kind;
const handoffStates = z.enum(["requested", "maintenance", "executing", "verified", "interrupted", "failed"]);
const authorizedStates: ReadonlySet<z.infer<typeof handoffStates>> = new Set(["maintenance", "executing", "verified"]);
const mismatchedToken = (authentication: z.infer<typeof authenticationSchema> | null) => Boolean(authentication?.token && authentication.token.prefix !== `wsi_${authentication.token.id}`);
const handoffFields = {
  actor: restoreActorSchema, operationId: z.uuid(), createdAt: z.iso.datetime(),
  state: handoffStates,
  authentication: authenticationSchema.nullable(), local: z.boolean(),
};
/**
 * The restore handoff (`<database>.backup-operations/handoff.json`) payload.
 * Format 3 (D3-11) records the durable principal that was decided on again
 * before the drain; after the shutdown the record alone is the specification.
 * Formats 1 and 2 are read and completed, never written: they named an
 * installation token or the local socket. Format 1 predates pending
 * selections: its policy mode was also execution authority.
 */
export const restoreHandoffSchema = z.union([
  z.object({ format: z.literal(1), ...handoffFields }).strict(),
  z.object({ format: z.literal(2), ...handoffFields,
    executionMode: z.enum(["legacy", "open", "token", "better-auth"]),
  }).strict().superRefine((record, context) => {
    if (record.local !== (record.actor.actorId === "local-admin")
      || mismatchedToken(record.authentication)
      || (authorizedStates.has(record.state) && !record.authentication)
      || (!record.local && (record.executionMode !== "token"
        || (record.authentication !== null && record.actor.actorId !== `installation:${record.authentication?.token?.id}`)))) {
      context.addIssue({ code: "custom", message: "Invalid restore execution authority." });
    }
  }),
  z.object({
    format: z.literal(3), principal: storedPrincipalSchema, actor: restoreActorSchema, operationId: z.uuid(), createdAt: z.iso.datetime(),
    state: handoffStates, executionMode: z.enum(["open", "token", "better-auth"]), authentication: authenticationSchema.nullable(),
  }).strict().superRefine((record, context) => {
    if (record.actor.actorId !== storedPrincipalKey(record.principal) || mismatchedToken(record.authentication)
      || (authorizedStates.has(record.state) && !record.authentication)
      // Accounts and the operator are principals of the account mode, the installation of the other two.
      || (record.principal.kind === "installation") !== (record.executionMode !== "better-auth")) {
      context.addIssue({ code: "custom", message: "Invalid restore execution authority." });
    }
  }),
]);
export type RestoreHandoff = z.infer<typeof restoreHandoffSchema>;
/** The states `assertNoUnfinishedBackupHandoff` accepts as finished. */
export const FINISHED_RESTORE_HANDOFF_STATES: ReadonlySet<RestoreHandoff["state"]> = new Set(["verified", "failed", "interrupted"]);
