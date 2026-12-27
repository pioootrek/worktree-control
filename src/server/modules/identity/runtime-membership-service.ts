import type { RuntimeMembership, RuntimeMembershipPage, RuntimeMembershipSet, RuntimeMembershipRevoke } from "@/shared/contracts/runtime-memberships";

/**
 * Runtime memberships of human accounts as earlier releases stored them. No
 * request reads or writes them: role.list, role.grant and role.revoke manage
 * what an account may do.
 */
export interface RuntimeMembershipStore {
  getRuntimeMembership(principalId: string, projectId: string): RuntimeMembership | null;
  listRuntimeMemberships(page: RuntimeMembershipPage): { items: RuntimeMembership[]; nextAfter: string | null };
  saveRuntimeMembership(input: RuntimeMembershipSet | RuntimeMembershipRevoke, actor: string, now: string): RuntimeMembership;
}
