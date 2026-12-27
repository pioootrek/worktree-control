import { knowledgePermissions, type KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import type { AuthenticatedPrincipal, KnowledgePermission, KnowledgeProjectGrant } from "./modules/identity";
import type { SqliteStateStore } from "./sqlite-store";

/**
 * Test-only writers for the Knowledge grant and role rows an earlier release
 * stored.
 *
 * `role.grant` and `role.revoke` administer access today; these rows are
 * history an upgrade reads. They are written through the store's own writers
 * (each in its own transaction, with its audit event), never raw SQL, and
 * only in shapes a release could have left: a grant goes to an active agent
 * on an active project, with known permissions and never `knowledge:approve`;
 * a revocation needs an active grant or the binding's current revision. The
 * actor's principal is the recorded author. They prove nothing about how a
 * grant is issued or read.
 *
 * This file sits outside every module so fixtures of any module can import it
 * without reaching into another module's internals. No production code imports
 * it; it is used only on fresh temporary stores a test owns.
 */
export interface LegacyKnowledgeAccess {
  grant(principalId: string, projectId: string, permissions: readonly KnowledgePermission[]): KnowledgeProjectGrant;
  revokeGrant(principalId: string, projectId: string): KnowledgeProjectGrant;
  revokeRole(principalId: string, projectId: string, expectedRevision: number): KnowledgeRoleBinding;
}

type LegacyKnowledgeStore = Pick<SqliteStateStore,
  "getPrincipal" | "getKnowledgeProject" | "getKnowledgeProjectGrant" | "saveKnowledgeProjectGrant" | "getKnowledgeRoleBinding" | "saveKnowledgeRoleBinding">;

export function legacyKnowledgeAccess(
  store: LegacyKnowledgeStore,
  actor: AuthenticatedPrincipal,
  clock: () => string = () => new Date().toISOString(),
): LegacyKnowledgeAccess {
  return {
    grant(principalId, projectId, requested) {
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
      const current = store.getKnowledgeProjectGrant(principalId, projectId);
      if (!current || current.revokedAt !== null) throw new Error("No active synthetic grant.");
      const revoked = { ...current, revokedAt: clock() };
      store.saveKnowledgeProjectGrant(revoked, actor.principalId);
      return revoked;
    },
    revokeRole(principalId, projectId, expectedRevision) {
      const current = store.getKnowledgeRoleBinding(principalId, projectId);
      if (!current || current.revokedAt !== null || current.revision !== expectedRevision) throw new Error("Stale synthetic role revision.");
      const now = clock();
      const revoked = { ...current, revision: expectedRevision + 1, updatedAt: now, revokedAt: now };
      if (!store.saveKnowledgeRoleBinding(revoked, expectedRevision, actor.principalId)) throw new Error("Stale synthetic role revision.");
      return revoked;
    },
  };
}
