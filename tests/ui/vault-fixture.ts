import type { InstallationPermission, ProjectPermission } from "../../src/shared/contracts/operations";
import { isVaultOperationId, parseVaultInput, importedVaultValues, VAULT_MAX_ENTRIES, vaultMutationIds, type VaultInput, type VaultOperationId } from "../../src/shared/contracts/vault-operations";
import { decodeVaultResult, type VaultAuditEventDto, type VaultResult } from "../../src/shared/contracts/vault-results";
import { systemRefusal, type RetainedAnswers, type SystemAnswer, type SystemOutcome } from "./system-fixture";

/**
 * The fixture's DEV Vault (D3-9), one decision for both dashboards' fixtures, made as the runner does
 * (`operations/vault.ts`): the three writes carry an idempotency key and the reads none; a missing permission is
 * answered before anything of the Vault; only `vault.read` gives values. Every answer passes the shared result decoder.
 * Every value a test puts here is synthetic (`FAKE_...`).
 */

export interface FixtureVaultEntry { entryId: string; name: string; revision: number; createdAt: string; updatedAt: string; values: Record<string, string> }

export interface VaultCall {
  operation: VaultOperationId;
  body: unknown;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  coordination: string | null;
}

/** What the Vault needs to know of a registration; the system store's registrations have it. */
export interface VaultStore {
  registrations: { registrationId: string; permissions: ReadonlySet<ProjectPermission>; mappingVersion: number | null; archived: boolean }[];
  installationPermissions: ReadonlySet<InstallationPermission>;
  /** The caller signed in recently, or has no login that ages. */
  freshLogin: boolean;
}

export interface FixtureVault {
  calls: VaultCall[];
  entries: Record<string, FixtureVaultEntry[]>;
  events: Record<string, VaultAuditEventDto[]>;
  /** `missing`: no key is configured. `other`: the key does not open the stored Vaults, and the recovery key does. */
  key: "current" | "missing" | "other";
  recovery: VaultResult<"vault.recover_key">;
  actor: VaultAuditEventDto["actor"];
  /** Replaces the decision for one admitted call; null leaves it to the store. It may wait first. */
  override: ((call: VaultCall) => SystemOutcome | null | Promise<SystemOutcome | null>) | null;
}

export const createVault = (): FixtureVault => ({
  calls: [], entries: {}, events: {}, key: "current", recovery: { recovered: 1, current: 0, unreadable: 0 }, actor: { kind: "installation" }, override: null,
});

const AT = "2026-01-01T12:00:00.000Z";
export const vaultEntry = (entryId: string, name: string, values: Record<string, string>, change: Partial<FixtureVaultEntry> = {}): FixtureVaultEntry =>
  ({ entryId, name, revision: 1, createdAt: AT, updatedAt: AT, values, ...change });

export const isVaultOperation = (operation: string): operation is VaultOperationId => isVaultOperationId(operation);
const isWrite = (operation: VaultOperationId) => (vaultMutationIds as readonly string[]).includes(operation);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export async function answerVault(vault: FixtureVault, call: VaultCall, refused: SystemAnswer | null, store: () => VaultStore,
  retained: RetainedAnswers, errors: string[]): Promise<SystemAnswer | "abort"> {
  const { operation, body, idempotencyKey: key } = call;
  const write = isWrite(operation);
  if (refused) {
    const error = (refused.json as { error?: object }).error;
    return !write || refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } };
  }
  let input: VaultInput<VaultOperationId>;
  try {
    if (write ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null) throw new Error("key");
    input = parseVaultInput(operation, body);
  } catch {
    // Never the body: it may hold a value.
    errors.push(`Vault operation ${operation} request outside the contract`);
    return systemRefusal("invalid_request", 400, "invalid_vault_input", write ? "not_started" : null);
  }
  const fingerprint = JSON.stringify(body);
  const earlier = write ? retained.get(key!) : undefined;
  if (earlier) return earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : systemRefusal("conflict", 409, "idempotency_conflict");
  const decide = (): SystemAnswer => {
    const answer = decideVault(vault, operation, input, store());
    if (answer.status !== 200) return answer;
    try { decodeVaultResult(operation, answer.json); } catch {
      errors.push(`Fixture answer of ${operation} refused by the result decoder`);
      return systemRefusal("unavailable", 503, "invalid_fixture_answer", null);
    }
    const copy = structuredClone(answer);
    if (write) retained.set(key!, { operation, body: fingerprint, answer: copy });
    return copy;
  };
  const outcome = (await vault.override?.(call)) ?? null;
  if (outcome === null) return decide();
  if (outcome === "abort" || !("commit" in outcome)) return outcome;
  decide();
  return outcome.deliver;
}

function decideVault(vault: FixtureVault, operation: VaultOperationId, input: VaultInput<VaultOperationId>, store: VaultStore): SystemAnswer {
  const effect = isWrite(operation) ? "not_started" : null;
  const ok = (json: VaultResult<VaultOperationId>): SystemAnswer => ({ status: 200, json });
  const conflict = (reason: string) => systemRefusal("conflict", 409, reason);
  if (operation === "vault.recover_key") {
    if (!store.installationPermissions.has("vault:recover")) return systemRefusal("forbidden", 403, "permission_denied");
    if (!store.freshLogin) return systemRefusal("login_stale", 403, "fresh_login_required", "not_started", "reauthenticate");
    if (vault.key === "missing") return systemRefusal("unavailable", 503, "vault_unavailable");
    if (vault.key === "other") vault.key = "current";
    return ok(vault.recovery);
  }
  const { registrationId } = input as VaultInput<"vault.list">;
  const target = store.registrations.find(entry => entry.registrationId === registrationId);
  const needed: ProjectPermission = operation === "vault.audit" ? "roles:manage" : effect === null ? "secrets:read" : "secrets:write";
  if (!target || !["project:read", needed].some(permission => target.permissions.has(permission as ProjectPermission))) return systemRefusal("not_found", 404, "resource_not_found", effect);
  if (!target.permissions.has(needed)) return systemRefusal("forbidden", 403, "permission_denied", effect);
  if (effect !== null) {
    if (target.archived) return conflict("project_archived");
    const { expectedMappingVersion } = input as VaultInput<"vault.import">;
    if (expectedMappingVersion !== undefined && expectedMappingVersion !== target.mappingVersion) return conflict("mapping_version_conflict");
  }
  if (vault.key !== "current") return systemRefusal("unavailable", 503, vault.key === "missing" ? "vault_unavailable" : "vault_unreadable", effect);

  const entries = (vault.entries[registrationId] ??= []);
  const events = (vault.events[registrationId] ??= []);
  const record = (entryId: string) => events.unshift({ at: AT, operation, actor: vault.actor, entryId });
  switch (operation) {
    case "vault.list": return ok({ registrationId, entries: entries.map(({ values, ...metadata }) => ({ ...metadata, variableNames: Object.keys(values).sort() })) });
    case "vault.audit": return ok({ registrationId, events });
    case "vault.import": {
      const { name } = input as VaultInput<"vault.import">;
      if (entries.some(entry => entry.name === name)) return conflict("vault_name_taken");
      if (entries.length >= VAULT_MAX_ENTRIES) return conflict("vault_limit");
      const entry = vaultEntry(`entry-${registrationId}-${entries.length + 1}`, name, importedVaultValues(input as VaultInput<"vault.import">));
      entries.push(entry);
      record(entry.entryId);
      return ok({ registrationId, entryId: entry.entryId, name, revision: 1 });
    }
  }
  const { entryId } = input as VaultInput<"vault.read">;
  const entry = entries.find(candidate => candidate.entryId === entryId);
  if (!entry) return systemRefusal("not_found", 404, "vault_entry_not_found", effect);
  if (operation === "vault.read") return ok({ registrationId, ...entry });
  const { expectedRevision, name, values } = input as VaultInput<"vault.update">;
  if (expectedRevision !== entry.revision) return conflict("vault_revision_conflict");
  if (name !== undefined && entries.some(other => other !== entry && other.name === name)) return conflict("vault_name_taken");
  entry.name = name ?? entry.name;
  entry.values = Object.fromEntries(Object.entries({ ...entry.values, ...values }).filter((pair): pair is [string, string] => pair[1] !== null));
  entry.revision += 1;
  record(entryId);
  return ok({ registrationId, entryId, name: entry.name, revision: entry.revision });
}
