import { AuthenticationService } from "../../../modules/authentication";
import {
  IdentityService, type AuthenticatedPrincipal, type CredentialAuthenticatedPrincipal, type KnowledgePermission, type KnowledgeProjectGrant,
} from "../../../modules/identity";
import { knowledgePermissions, type KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import type { SqliteStateStore } from "../sqlite-state-store";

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

type LegacyKnowledgeStore = Pick<SqliteStateStore,
  "getPrincipal" | "getKnowledgeProject" | "getKnowledgeProjectGrant" | "saveKnowledgeProjectGrant" | "getKnowledgeRoleBinding" | "saveKnowledgeRoleBinding">;

/**
 * Test-only writers for the legacy Knowledge grant and role rows, which the
 * legacy Knowledge consumers still read until D3-2. Their administration was
 * removed (D3-1b: `role.grant` and `role.revoke` replace it), so these write
 * through the store's own writers (each in its own transaction, with its audit
 * event), never raw SQL. They keep what the removed `IdentityService` writers
 * checked: the actor must be the current installation actor, decided by the
 * identity service itself on every call; a grant goes only to an active agent
 * on an active project, with known permissions and never `knowledge:approve`;
 * a revocation needs an active grant or the binding's current revision. The
 * actor's principal is the recorded author, as it was. They prove nothing
 * about how a grant is issued.
 */
export interface LegacyKnowledgeAccess {
  grant(principalId: string, projectId: string, permissions: readonly KnowledgePermission[]): KnowledgeProjectGrant;
  revokeGrant(principalId: string, projectId: string): KnowledgeProjectGrant;
  revokeRole(principalId: string, projectId: string, expectedRevision: number): KnowledgeRoleBinding;
}

export function legacyKnowledgeAccess(
  store: LegacyKnowledgeStore,
  identity: Pick<IdentityService, "requireOwnerSession">,
  actor: AuthenticatedPrincipal,
  clock: () => string = () => new Date().toISOString(),
): LegacyKnowledgeAccess {
  return {
    grant(principalId, projectId, requested) {
      identity.requireOwnerSession(actor);
      const principal = store.getPrincipal(principalId);
      const project = store.getKnowledgeProject(projectId);
      const permissions = [...new Set(requested)].sort();
      if (principal?.kind !== "agent" || principal.status !== "active") throw new Error("A synthetic grant goes to an active agent only.");
      if (project?.status !== "active") throw new Error("A synthetic grant needs an active Knowledge project.");
      if (!permissions.length || permissions.some(permission => !knowledgePermissions.includes(permission))) throw new Error("A synthetic grant needs known permissions.");
      if (permissions.includes("knowledge:approve")) throw new Error("No agent can be granted knowledge:approve.");
      const grant: KnowledgeProjectGrant = { principalId, projectId, permissions, revokedAt: null };
      store.saveKnowledgeProjectGrant(grant, actor.principalId);
      return grant;
    },
    revokeGrant(principalId, projectId) {
      identity.requireOwnerSession(actor);
      const current = store.getKnowledgeProjectGrant(principalId, projectId);
      if (!current || current.revokedAt !== null) throw new Error("No active synthetic grant.");
      const revoked = { ...current, revokedAt: clock() };
      store.saveKnowledgeProjectGrant(revoked, actor.principalId);
      return revoked;
    },
    revokeRole(principalId, projectId, expectedRevision) {
      identity.requireOwnerSession(actor);
      const current = store.getKnowledgeRoleBinding(principalId, projectId);
      if (!current || current.revokedAt !== null || current.revision !== expectedRevision) throw new Error("Stale synthetic role revision.");
      const now = clock();
      const revoked = { ...current, revision: expectedRevision + 1, updatedAt: now, revokedAt: now };
      if (!store.saveKnowledgeRoleBinding(revoked, expectedRevision, actor.principalId)) throw new Error("Stale synthetic role revision.");
      return revoked;
    },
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
