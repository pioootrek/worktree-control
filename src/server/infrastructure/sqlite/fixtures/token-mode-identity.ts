import { AuthenticationService } from "../../../modules/authentication";
import { IdentityService, type CredentialAuthenticatedPrincipal, type KnowledgePermission } from "../../../modules/identity";
import { legacyKnowledgeAccess, type LegacyKnowledgeAccess } from "../../../legacy-knowledge-access-fixture";
import { legacyAgentTokens, type LegacyAgentTokens } from "../../../legacy-agent-token-fixture";
import type { SqliteStateStore } from "../sqlite-state-store";

/** Re-exported for the Knowledge and attachment fixtures; the writers live in the shared test-only fixture. */
export { legacyKnowledgeAccess, type LegacyKnowledgeAccess };
export { legacyAgentTokens, type LegacyAgentTokens };

/**
 * Test-only identity for Knowledge and attachment fixtures at the current
 * schema (D3-1a). Owners and owner sessions are historical, so the authority a
 * fixture uses is the one a fresh installation really has: token mode (the
 * default of a new database) and its installation token, generated once and
 * authenticated through the authentication service. Nothing here writes
 * authority rows directly.
 */
export interface TokenModeIdentity {
  authentication: AuthenticationService;
  identity: IdentityService;
  /** The current installation actor (`installation_token`). */
  installation: CredentialAuthenticatedPrincipal;
  installationToken: string;
  /** The legacy Knowledge grant and role rows, written by {@link installation} through the store writers. */
  legacy: LegacyKnowledgeAccess;
  /**
   * Historical agent tokens, written by {@link installation} through the store
   * writers with the same clock, ID and secret generators as {@link identity}.
   */
  agentTokens: LegacyAgentTokens;
}

export function tokenModeIdentity(
  store: SqliteStateStore,
  clock?: () => string,
  id?: () => string,
  secret?: () => string,
): TokenModeIdentity {
  const authentication = new AuthenticationService(store);
  const installationToken = authentication.generateToken("fixture").token;
  const identity = new IdentityService(store, clock, id, secret, authentication);
  const installation = authentication.authenticateInstallation(installationToken);
  if (!installation) throw new Error("The fixture database is not in token mode.");
  return {
    authentication, identity, installation, installationToken,
    legacy: legacyKnowledgeAccess(store, identity, installation, clock),
    agentTokens: legacyAgentTokens(store, identity, installation, clock, id, secret),
  };
}

export interface ScopedAgentInput {
  /** The agent principal ID. */
  id: string;
  /** The project and permissions of the grant; omit both for an agent with no grant. */
  projectId?: string;
  permissions?: KnowledgePermission[];
  label?: string;
  expiresAt?: string;
}

/**
 * A scoped agent: the principal is established through the store (no
 * supported writer creates agents in this cut), its legacy grant is written
 * by the installation actor through {@link legacyKnowledgeAccess} and its
 * historical token by the same actor through {@link legacyAgentTokens}: the
 * fixture's own writer when it has one (sharing its generators), otherwise one
 * with the default clock and generators.
 */
export function scopedAgent(
  store: SqliteStateStore,
  fixture: Pick<TokenModeIdentity, "identity" | "installation"> & Partial<Pick<TokenModeIdentity, "agentTokens">>,
  input: ScopedAgentInput,
) {
  store.savePrincipal({ id: input.id, kind: "agent", status: "active" }, "fixture");
  if (input.projectId !== undefined || input.permissions !== undefined) {
    legacyKnowledgeAccess(store, fixture.identity, fixture.installation).grant(input.id, input.projectId!, input.permissions!);
  }
  const tokens = fixture.agentTokens ?? legacyAgentTokens(store, fixture.identity, fixture.installation);
  const issued = tokens.issue({ principalId: input.id, label: input.label ?? "fixture", ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}) });
  return { id: input.id, token: issued.token, credential: issued.credential, actor: fixture.identity.authenticateBearer(issued.token) };
}
