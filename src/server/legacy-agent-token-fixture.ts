import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { AuthenticatedPrincipal, PrincipalCredential } from "./modules/identity";
import type { SqliteStateStore } from "./sqlite-store";
import { storedCredentials } from "../../tests/support/stored-state";

/**
 * Test-only writer for agent tokens an earlier release stored.
 *
 * In production an agent token is issued and revoked only by
 * `account.token_issue` and `account.token_revoke`, for a better-auth
 * account. Tests of stored history need agents holding several tokens at
 * once, so this writes them through the fixture class `CredentialQueries` (each in its own
 * transaction, with its audit event), never raw SQL.
 *
 * It writes only what a release could have left: a token of an active agent,
 * with a label of 1 to 120 characters and an expiry, if any, that parses and
 * lies after the clock; a revocation names an agent token of an agent. The
 * token has the stored shape `wts_<credential id>_<64 hex secret>` and its
 * verifier is the SHA-256 of the whole token. The clock is read once per
 * call, then the credential ID, then the secret, and the actor's principal is
 * the recorded author. It proves nothing about how an account token is issued
 * or accepted.
 *
 * This file sits outside every module so fixtures of any module can import it
 * without reaching into another module's internals. No production code imports
 * it; it is used only on fresh temporary stores a test owns.
 */
export interface LegacyAgentTokens {
  issue(input: { principalId: string; label: string; expiresAt?: string }): { credential: PrincipalCredential; token: string };
  revoke(credentialId: string): void;
}

export function legacyAgentTokens(
  store: SqliteStateStore,
  actor: AuthenticatedPrincipal,
  clock: () => string = () => new Date().toISOString(),
  id: () => string = randomUUID,
  secret: () => string = () => randomBytes(32).toString("hex"),
): LegacyAgentTokens {
  return {
    issue(input) {
      const principal = store.getPrincipal(input.principalId);
      if (principal?.kind !== "agent" || principal.status !== "active") {
        throw new Error("Token można wydać wyłącznie aktywnemu agentowi.");
      }
      const label = input.label.trim();
      if (!label || label.length > 120) throw new Error("Etykieta tokenu musi mieć od 1 do 120 znaków.");
      const now = clock();
      const expiresAtTimestamp = input.expiresAt === undefined ? null : Date.parse(input.expiresAt);
      if (expiresAtTimestamp !== null && !Number.isFinite(expiresAtTimestamp)) throw new Error("Nieprawidłowa data wygaśnięcia.");
      const expiresAt = expiresAtTimestamp === null ? null : new Date(expiresAtTimestamp).toISOString();
      if (expiresAt !== null && expiresAt <= now) throw new Error("Data wygaśnięcia musi być w przyszłości.");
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
      storedCredentials(store).saveCredential({ ...credential, verifierHash: createHash("sha256").update(token, "utf8").digest("hex") }, actor.principalId);
      return { credential, token };
    },
    revoke(credentialId) {
      const credential = storedCredentials(store).getCredentialForAuthentication(credentialId);
      const principal = credential ? store.getPrincipal(credential.principalId) : null;
      if (credential?.kind !== "agent_token" || principal?.kind !== "agent"
        || !storedCredentials(store).revokeCredential(credential.id, clock(), actor.principalId)) {
        throw new Error("Nie znaleziono poświadczenia.");
      }
    },
  };
}
