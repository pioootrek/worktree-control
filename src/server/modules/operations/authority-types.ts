import type { AccountId, AuthenticationMode, ListenerKind } from "@/shared/contracts/operations";
import type { AcceptedPath } from "./acceptance";
import type { CoordinationSessionRef } from "./coordination-binding";

/*
 * Type-only definitions shared by `authentication-context.ts` and
 * `coordination-authority.ts`. They live here so neither module imports the
 * other's types; `authentication-context.ts` re-exports them under the same
 * names. This file has no runtime content.
 */

/** The four actor kinds. A worker is an installation (open/token) or an agent holding `executor`. */
export type Actor =
  | { readonly kind: "installation" }
  | { readonly kind: "operator"; readonly via: "unix" | "offline" }
  | { readonly kind: "human"; readonly accountId: AccountId }
  | { readonly kind: "agent"; readonly accountId: AccountId };

/**
 * Current provider evidence for a human session, re-read on every revalidation.
 * Milliseconds since the epoch of the session's original authentication.
 */
export interface ProviderEvidence { readonly authenticatedAt: number }

/** Identity and generation of the credential a context was minted from. */
export interface CredentialIdentity { readonly path: AcceptedPath; readonly credentialId: string; readonly generation: number }

/** What one admitted phase may rely on. Obtained only through revalidation; always a fresh, deeply frozen copy. */
export interface CurrentAuthority {
  readonly actor: Actor;
  readonly mode: AuthenticationMode;
  readonly listener: ListenerKind;
  readonly evidence: ProviderEvidence | null;
  readonly coordinationSession: CoordinationSessionRef | null;
}
