import type { EventKind } from "@/shared/contracts/event-operations";
import { importedVaultValues } from "@/shared/contracts/vault-operations";
import { databaseAdmissionFailure } from "../database-admission";
import { ExternalFileDevVaultKeyProvider } from "../infrastructure/dev-vault";
import { DevVaultError, DevVaultService, type DevVaultErrorCode, type DevVaultStore } from "../modules/dev-vault";
import { OperationError, type ReleaseContext, type VaultOperationPorts } from "../modules/operations";
import type { AppPaths } from "../paths";
import type { SqliteStateStore } from "../sqlite-store";
import { claimAuditActor } from "./claims";

/**
 * The Vault of one controller. The current key is the file named by
 * `WORKTREE_CONTROL_DEV_VAULT_KEY_FILE`. During a key change the previous one
 * is named by `WORKTREE_CONTROL_DEV_VAULT_RECOVERY_KEY_FILE`, which only
 * `vault.recover_key` reads.
 */
export function createDevVault(store: DevVaultStore, paths: Pick<AppPaths, "dataDirectory" | "stateDirectory">,
  environment: Readonly<Record<string, string | undefined>> = process.env): DevVaultService {
  const file = (path: string | undefined) => new ExternalFileDevVaultKeyProvider(path, [paths.dataDirectory, paths.stateDirectory]);
  return new DevVaultService(store, file(environment.WORKTREE_CONTROL_DEV_VAULT_KEY_FILE), file(environment.WORKTREE_CONTROL_DEV_VAULT_RECOVERY_KEY_FILE));
}

const CATEGORY = {
  vault_unavailable: "unavailable", vault_unreadable: "unavailable", vault_recovery_key_unavailable: "unavailable",
  vault_entry_not_found: "not_found", vault_recovery_key_unchanged: "conflict", vault_revision_conflict: "conflict",
  vault_name_taken: "conflict", vault_limit: "conflict", vault_conflict: "conflict",
} as const satisfies Record<DevVaultErrorCode, string>;

/** Only fixed codes leave the Vault: a cipher, file or parser failure may describe what it was given. */
function answered<T>(action: () => T): T {
  try { return action(); } catch (error) {
    if (error instanceof DevVaultError) throw new OperationError(CATEGORY[error.code], error.code);
    if (error instanceof OperationError || databaseAdmissionFailure(error)) throw error;
    throw new OperationError("unavailable", "vault_unavailable");
  }
}

export function vaultPorts(store: Pick<SqliteStateStore, "projectDirectoryReader">, vault: DevVaultService,
  changed: (change: { kinds: EventKind[]; registrationIds?: string[] }) => void): VaultOperationPorts {
  const assertActive = (release: ReleaseContext) => {
    const parent = release.resources.registration.projectId;
    if (parent !== null && store.projectDirectoryReader().project(parent)?.status !== "active") throw new OperationError("conflict", "project_archived");
  };
  const announce = (registrationIds?: string[]) => {
    try { changed({ kinds: ["metadata"], ...(registrationIds ? { registrationIds } : {}) }); } catch { /* A missed refresh never changes a stored write. */ }
  };
  return {
    read: ({ operation, input }) => answered(() => {
      const { registrationId } = input;
      switch (operation) {
        case "vault.list": return { registrationId, entries: vault.list(registrationId) };
        case "vault.read": return { registrationId, ...vault.read(registrationId, input.entryId) };
        case "vault.audit": return { registrationId, events: vault.audit(registrationId).map(({ actorId, ...event }) => ({ ...event, actor: auditActor(event.operation, actorId) })) };
      }
    }),
    write({ operation, input }, by, release, commit) {
      assertActive(release);
      const { registrationId } = input, writer = { actorId: claimAuditActor(by), commit };
      const receipt = answered(() => operation === "vault.import"
        ? vault.import(registrationId, input.name, importedVaultValues(input), writer)
        : vault.update(registrationId, input.entryId, input.expectedRevision, input, writer));
      announce([registrationId]);
      return { registrationId, ...receipt };
    },
    recoverKey(_input, by, commit) {
      const counts = answered(() => vault.recoverKey({ actorId: claimAuditActor(by), commit }));
      if (counts.recovered > 0) announce();
      return counts;
    },
  };
}

/** An event from before D3-9 holds the principal's bare ID, whatever it looks like: an account's since the upgrade. */
function auditActor(operation: string, actorId: string) {
  if (!operation.startsWith("vault.")) return { kind: "account", accountId: actorId };
  if (actorId === "installation" || actorId === "operator") return { kind: actorId };
  return { kind: "account", accountId: actorId.slice("account:".length) };
}
