import { legacyAgentTokens } from "../../src/server/legacy-agent-token-fixture";
import type { PrincipalCredential } from "../../src/server/modules/identity";
import { withFixtureInstallation, withFixtureStore, type FixtureDirectories, type FixtureKind } from "./legacy-knowledge-grants";

export interface LegacyAgentTokenInput { principalId: string; label: string; expiresAt?: string }
export interface LegacyAgentToken { principalId: string; credentialId: string; token: string }
/** Public credential metadata only; the verifier never leaves the store. */
export type LegacyAgentCredential = PrincipalCredential;

/**
 * Test-only historical agent tokens for the built-controller fixtures.
 *
 * The identity administration that issued them (`issue-agent-token`,
 * `revoke-token`, `issue-runtime-credential`, `rotate-runtime-credential`)
 * was removed in D3-1c (rows 11.8, 11.10, 11.21 and 11.22) and is refused as
 * an unknown action on every transport. A supported agent token now comes only
 * from `account.token_issue` for a better-auth account, which these token-mode
 * suites do not use. The deferred token-mode consumers (Knowledge, user
 * exports, backups, remote submission) still authenticate agent tokens, so a
 * fixture writes them offline, while its controller is stopped, through the
 * shared test-only writer (`src/server/legacy-agent-token-fixture.ts`: the
 * store's own credential writer, its transaction and audit event, the removed
 * writer's checks and token shape), never raw SQL.
 *
 * - The author is the current installation actor, authenticated from the
 *   fixture's installation token by the offline CLI's own resolver, under the
 *   same rules as the legacy grants (`withFixtureInstallation`): a stale token
 *   (for example the one from before a restore), an agent token or open mode is
 *   refused before any write, and the writer asks the identity service again.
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
  return withFixtureInstallation(directories, installationToken, "issues legacy agent tokens", kind, (store, identity, actor) => {
    const writer = legacyAgentTokens(store, identity, actor);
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
  return withFixtureStore(directories, kind, store => store.listPrincipalCredentials(principalId).map(credential => ({
    id: credential.id, principalId: credential.principalId, kind: credential.kind, label: credential.label, tokenPrefix: credential.tokenPrefix,
    status: credential.status, expiresAt: credential.expiresAt, createdAt: credential.createdAt, revokedAt: credential.revokedAt, lastUsedAt: credential.lastUsedAt,
  })));
}
