import { legacyAgentTokens } from "../../src/server/legacy-agent-token-fixture";
import type { PrincipalCredential } from "../../src/server/modules/identity";
import { withFixtureInstallation, withFixtureStore, type FixtureDirectories, type FixtureKind } from "./legacy-knowledge-grants";
import { storedCredentials } from "./stored-state";

export interface LegacyAgentTokenInput { principalId: string; label: string; expiresAt?: string }
export interface LegacyAgentToken { principalId: string; credentialId: string; token: string }
/** Public credential metadata only; the verifier never leaves the store. */
export type LegacyAgentCredential = PrincipalCredential;

/**
 * Test-only agent tokens of an earlier release for the built-controller
 * fixtures. A supported agent token comes only from `account.token_issue` for
 * a better-auth account, which these token-mode suites do not use, so a
 * fixture writes them offline, while its controller is stopped, through the
 * shared test-only writer (`src/server/legacy-agent-token-fixture.ts`), never
 * raw SQL.
 *
 * - The author is the installation, under the same rules as the legacy grants
 *   (`withFixtureInstallation`): a stale installation token, an agent token or
 *   open mode is refused before any write.
 * - It opens only a synthetic fixture's own fresh temporary directories of the
 *   given kind and holds the controller lock for the whole call, so it refuses
 *   while a controller runs.
 * - A token goes only to an active agent principal; the caller further limits
 *   it to the agents it seeded itself.
 * - It proves nothing about how an account token is issued, replaced or
 *   revoked; every request with the token is checked by the running controller.
 */
export function issueLegacyAgentTokens(
  directories: FixtureDirectories,
  installationToken: string,
  requests: readonly LegacyAgentTokenInput[],
  kind: FixtureKind = "integration",
): LegacyAgentToken[] {
  if (!requests.length) throw new Error("No legacy agent token to issue.");
  return withFixtureInstallation(directories, installationToken, "issues legacy agent tokens", kind, (store, actor) => {
    const writer = legacyAgentTokens(store, actor);
    return requests.map(request => {
      const { credential, token } = writer.issue(request);
      if (credential.principalId !== request.principalId || credential.kind !== "agent_token" || credential.status !== "active") {
        throw new Error("The legacy agent token does not belong to the requested agent.");
      }
      return { principalId: credential.principalId, credentialId: credential.id, token };
    });
  });
}

/** The stored public credential metadata of one principal, read under the same lock; never a verifier. */
export function readLegacyAgentCredentials(directories: FixtureDirectories, principalId: string, kind: FixtureKind = "integration"): LegacyAgentCredential[] {
  return withFixtureStore(directories, kind, store => storedCredentials(store).listPrincipalCredentials(principalId).map(credential => ({
    id: credential.id, principalId: credential.principalId, kind: credential.kind, label: credential.label, tokenPrefix: credential.tokenPrefix,
    status: credential.status, expiresAt: credential.expiresAt, createdAt: credential.createdAt, revokedAt: credential.revokedAt, lastUsedAt: credential.lastUsedAt,
  })));
}
