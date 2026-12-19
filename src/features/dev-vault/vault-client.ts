import type { DevOwnerProof, DevVaultCommand } from "@/shared/contracts/dev-vault";
import { VaultClientError, vaultErrorCode } from "./vault-model";

type Fetch = typeof fetch;

/**
 * The owner session goes only as a bearer to its own endpoints. The installation token is never sent
 * here: it is not vault owner authority.
 */
export async function postDevVault(ownerToken: string, command: DevVaultCommand, proof: DevOwnerProof, send: Fetch = fetch): Promise<unknown> {
  let response: Response;
  try {
    response = await send("/api/dev-vault", {
      method: "POST", cache: "no-store", credentials: "omit", redirect: "error",
      headers: { Authorization: `Bearer ${ownerToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ command, proof }),
    });
  } catch { throw new VaultClientError("transport"); }
  let text: string;
  try { text = await response.text(); } catch { throw new VaultClientError("transport"); }
  let body: unknown;
  try { body = JSON.parse(text); } catch { throw new VaultClientError(response.ok ? "invalid_response" : "vault_unavailable"); }
  if (!response.ok) throw new VaultClientError(vaultErrorCode((body as { code?: unknown } | null)?.code));
  const result = (body as { result?: unknown } | null)?.result;
  if (result === undefined) throw new VaultClientError("invalid_response");
  return result;
}

export interface OwnerIdentity { principalId: string; credentialId: string; label: string; expiresAt: string | null; skewMs: number }

/**
 * Owner sessions were retired (D3-1a): no credential is an owner session any more, so the
 * owner flow is refused here for every token, locally, before any key is read, anything is
 * signed or a request is sent. D3-9 replaces owner authority with the `secrets` role.
 */
export function readOwnerIdentity(_ownerToken: string): Promise<OwnerIdentity> {
  void _ownerToken;
  return Promise.reject(new VaultClientError("session_invalid"));
}
