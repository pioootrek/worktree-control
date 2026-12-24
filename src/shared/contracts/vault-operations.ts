import { z } from "zod";
import { copyConfigurationData, name, registrationId } from "./configuration-fields";
import { parseVaultDotenv, VAULT_DOTENV_BYTES, VAULT_MAX_VARIABLES, vaultVariableProblem } from "./vault-dotenv";

/**
 * D3-9, dispositions 3.9: the DEV Vault. Browser-safe: it imports only zod and
 * other shared contracts.
 *
 * An entry belongs to a registration, and the runner resolves the parent
 * project that decides access. An unknown entry is answered only after that
 * decision, so no input is a way to learn which entries exist. No input names
 * a grant, a proof or an approval: strict schemas refuse them.
 */

export const VAULT_INVALID_INPUT = "invalid_vault_input";
/** The dotenv text of an import has a problem; `parseVaultDotenv` finds the lines. */
export const VAULT_INVALID_DOTENV = "invalid_vault_dotenv";
export const VAULT_MAX_ENTRIES = 16;
/** 48 KiB of values, with room for JSON escapes. */
export const VAULT_BODY_BYTES = 256 * 1024;

export const vaultEntryId = registrationId;
const expectedRevision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1);
const mutation = { registrationId, expectedMappingVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() };
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const bounded = (map: object) => Object.keys(map).length > 0 && Object.keys(map).length <= VAULT_MAX_VARIABLES;
const storable = (map: Readonly<Record<string, string | null>>) =>
  Object.entries(map).every(([key, value]) => value === null || vaultVariableProblem(key, value) === null);

export const vaultSchemas = Object.freeze({
  /** Exactly one source: a dotenv text or literal values. */
  "vault.import": z.strictObject({
    ...mutation, name, dotenv: z.string().min(1).max(VAULT_DOTENV_BYTES).optional(),
    values: z.record(variable, z.string()).refine(bounded).refine(storable).optional(),
  }).refine(input => (input.dotenv === undefined) !== (input.values === undefined)),
  /** An omitted variable stays as it is; null removes it. */
  "vault.update": z.strictObject({
    ...mutation, entryId: vaultEntryId, expectedRevision, name: name.optional(),
    values: z.record(variable, z.string().nullable()).refine(bounded).refine(storable).optional(),
  }).refine(input => input.name !== undefined || input.values !== undefined),
  "vault.list": z.strictObject({ registrationId }),
  "vault.read": z.strictObject({ registrationId, entryId: vaultEntryId }),
  "vault.audit": z.strictObject({ registrationId }),
  "vault.recover_key": z.strictObject({}),
});

export type VaultOperationId = keyof typeof vaultSchemas;
export const vaultOperationIds = Object.freeze(Object.keys(vaultSchemas) as VaultOperationId[]);
export const vaultMutationIds = Object.freeze(["vault.import", "vault.update", "vault.recover_key"] as const satisfies readonly VaultOperationId[]);
export type VaultMutationId = (typeof vaultMutationIds)[number];
/** The operations whose input carries values. */
export const vaultValueWrites = Object.freeze(["vault.import", "vault.update"] as const satisfies readonly VaultOperationId[]);
type VaultInputs = { [K in VaultOperationId]: z.output<(typeof vaultSchemas)[K]> };
export type VaultInput<N extends VaultOperationId> = VaultInputs[N];
export type VaultRequest = { [N in VaultOperationId]: { operation: N; input: VaultInput<N> } }[VaultOperationId];

export function isVaultOperationId(id: unknown): id is VaultOperationId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(vaultSchemas, id);
}

/** Validates one input. The message is one of two fixed codes: never the input, a name, a value or a Zod issue. */
export function parseVaultInput<N extends VaultOperationId>(id: N, raw: unknown): VaultInput<N> {
  let input: VaultInput<N> | undefined;
  try {
    if (isVaultOperationId(id)) {
      const schema: z.ZodType = vaultSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) input = result.data as VaultInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  if (input === undefined) throw new Error(VAULT_INVALID_INPUT);
  if ("dotenv" in input && input.dotenv !== undefined && !parseVaultDotenv(input.dotenv).ok) throw new Error(VAULT_INVALID_DOTENV);
  return input;
}

/** The variables of an import, whichever source it used. */
export function importedVaultValues(input: VaultInput<"vault.import">): Record<string, string> {
  if (input.values !== undefined) return { ...input.values };
  const parsed = parseVaultDotenv(input.dotenv ?? "");
  if (!parsed.ok) throw new Error(VAULT_INVALID_DOTENV);
  return parsed.values;
}
