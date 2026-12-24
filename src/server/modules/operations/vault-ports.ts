import type { VaultInput, VaultRequest } from "@/shared/contracts/vault-operations";
import type { ReleaseContext } from "./release";
import type { StoredPrincipal } from "./requirements";

export type VaultReadRequest = Extract<VaultRequest, { operation: "vault.list" | "vault.read" | "vault.audit" }>;
export type VaultWriteRequest = Extract<VaultRequest, { operation: "vault.import" | "vault.update" }>;

/**
 * D3-9. Every port is synchronous inside the admitted phase that took the
 * decision, and refuses with an `OperationError` whose reason is a fixed code.
 * A write calls `commit` once, immediately before the store's transaction.
 */
export interface VaultOperationPorts {
  read(request: VaultReadRequest): unknown;
  write(request: VaultWriteRequest, by: StoredPrincipal, release: ReleaseContext, commit: () => void): unknown;
  recoverKey(input: VaultInput<"vault.recover_key">, by: StoredPrincipal, commit: () => void): unknown;
}
