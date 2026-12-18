import type { RuntimeMembership, RuntimeMembershipPage, RuntimeMembershipSet, RuntimeMembershipRevoke } from "@/shared/contracts/runtime-memberships";

/**
 * Legacy human runtime memberships, retained for the runtime authority reads
 * of families that have not moved to project roles yet. No production
 * administration writes through this port: project roles are managed by
 * role.list, grant and revoke (D3-1b), and the former local-operator facade
 * is removed.
 */
export interface RuntimeMembershipStore {
  getRuntimeMembership(principalId: string, projectId: string): RuntimeMembership | null;
  listRuntimeMemberships(page: RuntimeMembershipPage): { items: RuntimeMembership[]; nextAfter: string | null };
  saveRuntimeMembership(input: RuntimeMembershipSet | RuntimeMembershipRevoke, actor: string, now: string): RuntimeMembership;
}
