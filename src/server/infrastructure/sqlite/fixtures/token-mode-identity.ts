import { AuthenticationService } from "../../../modules/authentication";
import type { CredentialAuthenticatedPrincipal, KnowledgePermission } from "../../../modules/identity";
import { agentActor, installationActor } from "../../../../../tests/support/stored-state";
import { legacyKnowledgeAccess, type LegacyKnowledgeAccess } from "../../../legacy-knowledge-access-fixture";
import { legacyAgentTokens, type LegacyAgentTokens } from "../../../legacy-agent-token-fixture";
import type { SqliteStateStore } from "../sqlite-state-store";

/** Re-exported for the Knowledge and attachment fixtures; the writers live in the shared test-only fixture. */
export { legacyKnowledgeAccess, type LegacyKnowledgeAccess };
export { legacyAgentTokens, type LegacyAgentTokens };

/**
 * Test-only authors for Knowledge and attachment fixtures at the current
 * schema: a fresh installation in token mode (the default of a new database)
 * with its installation token, generated once, and the actors the history rows
 * name. Nothing here decides what an actor may do.
 */
export interface TokenModeIdentity {
  authentication: AuthenticationService;
  /** The author the installation token records (`installation_token`). */
  installation: CredentialAuthenticatedPrincipal;
  installationToken: string;
  /** The legacy Knowledge grant and role rows, written by {@link installation} through the store writers. */
  legacy: LegacyKnowledgeAccess;
  /** Agent tokens of an earlier release, written by {@link installation} through the store writers. */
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
  const installation = installationActor(store);
  return {
    authentication, installation, installationToken,
    legacy: legacyKnowledgeAccess(store, installation, clock),
    agentTokens: legacyAgentTokens(store, installation, clock, id, secret),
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
 * An agent of an earlier release: its principal, its legacy grant and its
 * token, written by the installation actor through the store writers. The
 * fixture's own token writer is used when it has one, so both share its
 * generators.
 */
export function scopedAgent(
  store: SqliteStateStore,
  fixture: Pick<TokenModeIdentity, "installation"> & Partial<Pick<TokenModeIdentity, "agentTokens">>,
  input: ScopedAgentInput,
) {
  store.savePrincipal({ id: input.id, kind: "agent", status: "active" }, "fixture");
  if (input.projectId !== undefined || input.permissions !== undefined) {
    legacyKnowledgeAccess(store, fixture.installation).grant(input.id, input.projectId!, input.permissions!);
  }
  const tokens = fixture.agentTokens ?? legacyAgentTokens(store, fixture.installation);
  const issued = tokens.issue({ principalId: input.id, label: input.label ?? "fixture", ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}) });
  return { id: input.id, token: issued.token, credential: issued.credential, actor: agentActor(input.id, issued.credential.id) };
}
