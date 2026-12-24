import { z } from "zod";
import { copyConfigurationData, name, registrationId } from "./configuration-fields";
import { VAULT_MAX_VARIABLES } from "./vault-dotenv";
import { isVaultOperationId, VAULT_MAX_ENTRIES, vaultEntryId, type VaultOperationId } from "./vault-operations";

/**
 * Release DTOs of the Vault operations (D3-9). Browser-safe.
 *
 * `vault.read` alone carries values. A receipt holds the entry's ID, name and
 * revision and is also what a replay answers. Never part of any of them:
 * ciphertext, key material, a key file's path, or anything of the requests and
 * grants an older Vault still holds inside its ciphertext.
 */

const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const instant = z.string().max(32).regex(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/).refine(value => Number.isFinite(Date.parse(value)));
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const unique = (items: readonly string[]) => new Set(items).size === items.length;
const receipt = { registrationId, entryId: vaultEntryId, name, revision };
const metadata = { entryId: vaultEntryId, name, revision, createdAt: instant, updatedAt: instant };

export const VAULT_AUDIT_MAX_EVENTS = 128;
const auditEvent = z.strictObject({
  at: instant,
  /** `vault.*` since D3-9; an older event keeps the name it was recorded under. */
  operation: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/),
  actor: z.union([z.strictObject({ kind: z.literal("account"), accountId: z.string().min(1).max(160) }), z.strictObject({ kind: z.enum(["installation", "operator"]) })]),
  entryId: vaultEntryId.nullable(),
});

const resultSchemas = {
  "vault.import": z.strictObject(receipt),
  "vault.update": z.strictObject(receipt),
  "vault.list": z.strictObject({
    registrationId,
    entries: z.array(z.strictObject({ ...metadata, variableNames: z.array(variable).max(VAULT_MAX_VARIABLES).refine(unique) })).max(VAULT_MAX_ENTRIES),
  }),
  "vault.read": z.strictObject({
    registrationId, ...metadata, values: z.record(variable, z.string()).refine(map => Object.keys(map).length <= VAULT_MAX_VARIABLES),
  }),
  /** Newest first. */
  "vault.audit": z.strictObject({ registrationId, events: z.array(auditEvent).max(VAULT_AUDIT_MAX_EVENTS) }),
  /** Vaults of the installation: encrypted again under the current key, already under it, and under neither key. */
  "vault.recover_key": z.strictObject({ recovered: count, current: count, unreadable: count }),
} satisfies Record<VaultOperationId, z.ZodType>;

type VaultResults = { [K in VaultOperationId]: z.output<(typeof resultSchemas)[K]> };
export type VaultResult<N extends VaultOperationId> = VaultResults[N];
export type VaultEntryDto = VaultResult<"vault.list">["entries"][number];
export type VaultAuditEventDto = z.output<typeof auditEvent>;

/** Return a fresh, allowlisted DTO. Callers match its target to their request. */
export function decodeVaultResult<N extends VaultOperationId>(id: N, raw: unknown): VaultResult<N> {
  try {
    if (isVaultOperationId(id)) {
      const schema: z.ZodType = resultSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "result"));
      if (result.success) return result.data as VaultResult<N>;
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}
