import { AuthenticationService } from "../../../modules/authentication";
import { IdentityService, type CredentialAuthenticatedPrincipal, type KnowledgePermission } from "../../../modules/identity";
import { legacyKnowledgeAccess, type LegacyKnowledgeAccess } from "../../../legacy-knowledge-access-fixture";
import type { SqliteStateStore } from "../sqlite-state-store";

/** Re-exported for the Knowledge and attachment fixtures; the writers live in the shared test-only fixture. */
export { legacyKnowledgeAccess, type LegacyKnowledgeAccess };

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
  return { authentication, identity, installation, installationToken, legacy: legacyKnowledgeAccess(store, identity, installation, clock) };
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
 * token issued through the identity service by the same actor.
 */
export function scopedAgent(store: SqliteStateStore, fixture: Pick<TokenModeIdentity, "identity" | "installation">, input: ScopedAgentInput) {
  store.savePrincipal({ id: input.id, kind: "agent", status: "active" }, "fixture");
  if (input.projectId !== undefined || input.permissions !== undefined) {
    legacyKnowledgeAccess(store, fixture.identity, fixture.installation).grant(input.id, input.projectId!, input.permissions!);
  }
  const issued = fixture.identity.issueAgentToken({ principalId: input.id, label: input.label ?? "fixture", ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}) }, fixture.installation);
  return { id: input.id, token: issued.token, credential: issued.credential, actor: fixture.identity.authenticateBearer(issued.token) };
}
