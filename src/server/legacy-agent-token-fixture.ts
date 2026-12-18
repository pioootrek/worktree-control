import { randomBytes, randomUUID } from "node:crypto";
import { IdentityError, type AuthenticatedPrincipal, type IdentityService, type IdentityStore, type PrincipalCredential } from "./modules/identity";

/**
 * Test-only writer for historical agent tokens (D3-1c).
 *
 * `IdentityService.issueAgentToken` and `revokeCredential` were removed
 * (D3-1c, rows 11.8 and 11.10): in production an agent token is issued and
 * revoked only by `account.token_issue` and `account.token_revoke`, for a
 * better-auth account, with atomic replacement. Tests of historical and
 * deferred token mode still need agents holding several synthetic tokens at
 * once, so this writes them through the store's own writers (each in its own
 * transaction, with its audit event), never raw SQL.
 *
 * It keeps what the removed writers checked: the actor must be the current
 * installation actor, decided by the identity service itself on every call; a
 * token goes only to an active agent, with a label of 1 to 120 characters and
 * an expiry, if any, that parses and lies after the clock; a revocation names
 * an agent token of an agent and nothing else. The token has the stored shape
 * `wts_<credential id>_<64 hex secret>`. Its verifier is the one the identity
 * service expects for an agent token under its own mode
 * (`syntheticAgentTokenVerifier`): the domain-separated synthetic verifier in
 * token mode, where the plain SHA-256 an account token stores is refused
 * (OPEN-19), and the plain SHA-256 of the whole token under a historical
 * authority or in legacy or better-auth mode, exactly as earlier releases
 * stored it. The test never chooses it. The clock is read once per
 * call, then the credential ID, then the secret, in the removed writer's
 * order, and the actor's principal is the recorded author, as it was. It
 * proves nothing about how an account token is issued.
 *
 * This file sits outside every module so fixtures of any module can import it
 * without reaching into another module's internals. It depends only on public
 * module APIs. No production code imports it; it is used only on fresh
 * temporary stores a test owns.
 */
export interface LegacyAgentTokens {
  issue(input: { principalId: string; label: string; expiresAt?: string }): { credential: PrincipalCredential; token: string };
  revoke(credentialId: string): void;
}

type LegacyAgentTokenStore = Pick<IdentityStore, "getPrincipal" | "getCredentialForAuthentication" | "saveCredential" | "revokeCredential">;

export function legacyAgentTokens(
  store: LegacyAgentTokenStore,
  identity: Pick<IdentityService, "requireOwnerSession" | "syntheticAgentTokenVerifier">,
  actor: AuthenticatedPrincipal,
  clock: () => string = () => new Date().toISOString(),
  id: () => string = randomUUID,
  secret: () => string = () => randomBytes(32).toString("hex"),
): LegacyAgentTokens {
  return {
    issue(input) {
      identity.requireOwnerSession(actor);
      const principal = store.getPrincipal(input.principalId);
      if (principal?.kind !== "agent" || principal.status !== "active") {
        throw new IdentityError("principal_forbidden", "Token można wydać wyłącznie aktywnemu agentowi.");
      }
      const label = input.label.trim();
      if (!label || label.length > 120) throw new IdentityError("invalid_request", "Etykieta tokenu musi mieć od 1 do 120 znaków.");
      const now = clock();
      const expiresAtTimestamp = input.expiresAt === undefined ? null : Date.parse(input.expiresAt);
      if (expiresAtTimestamp !== null && !Number.isFinite(expiresAtTimestamp)) throw new IdentityError("invalid_request", "Nieprawidłowa data wygaśnięcia.");
      const expiresAt = expiresAtTimestamp === null ? null : new Date(expiresAtTimestamp).toISOString();
      if (expiresAt !== null && expiresAt <= now) throw new IdentityError("invalid_request", "Data wygaśnięcia musi być w przyszłości.");
      const credentialId = id();
      const value = secret();
      if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("The synthetic token secret must be 64 lowercase hex characters.");
      const token = `wts_${credentialId}_${value}`;
      const credential: PrincipalCredential = {
        id: credentialId,
        principalId: principal.id,
        kind: "agent_token",
        label,
        tokenPrefix: `wts_${credentialId}`,
        status: "active",
        expiresAt,
        createdAt: now,
        revokedAt: null,
        lastUsedAt: null,
      };
      store.saveCredential({ ...credential, verifierHash: identity.syntheticAgentTokenVerifier(token) }, actor.principalId);
      return { credential, token };
    },
    revoke(credentialId) {
      identity.requireOwnerSession(actor);
      const credential = store.getCredentialForAuthentication(credentialId);
      const principal = credential ? store.getPrincipal(credential.principalId) : null;
      if (credential?.kind !== "agent_token" || principal?.kind !== "agent"
        || !store.revokeCredential(credential.id, clock(), actor.principalId)) {
        throw new IdentityError("invalid_request", "Nie znaleziono poświadczenia.");
      }
    },
  };
}
