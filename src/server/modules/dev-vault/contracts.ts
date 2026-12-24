/** Only encrypted state crosses the persistence boundary. `projectId` is the registration's ID, as in the AAD. */
export interface DevVaultSnapshot { version: number; ciphertext: string }
export interface DevVaultReplacement { projectId: string; expectedVersion: number; ciphertext: string }
export interface DevVaultStore {
  load(projectId: string): DevVaultSnapshot | null;
  /** Atomic compare-and-swap of one vault. The stored version becomes `expectedVersion + 1`. */
  commit(projectId: string, expectedVersion: number, ciphertext: string): boolean;
  /** The registrations that have a vault. */
  registrations(): string[];
  /** The compare-and-swap of `commit` for every vault given, in one transaction: all of them or none. */
  replace(replacements: readonly DevVaultReplacement[]): boolean;
}
export interface DevVaultKeyProvider { key(): Buffer }
export type DevVaultErrorCode =
  /** No usable key file, or the store refused. */
  | "vault_unavailable"
  /** The key is usable and does not open the stored vault. */
  | "vault_unreadable"
  | "vault_recovery_key_unavailable" | "vault_recovery_key_unchanged"
  | "vault_entry_not_found" | "vault_revision_conflict" | "vault_name_taken" | "vault_limit" | "vault_conflict";
export class DevVaultError extends Error {
  constructor(readonly code: DevVaultErrorCode) { super(code); }
}
