import type { HumanMembershipPage, HumanKnowledgeSet, HumanKnowledgeRevoke, HumanKnowledgeMembership } from "@/shared/contracts/human-accounts";

export class HumanAccountError extends Error {
  constructor(readonly code: "principal_unavailable" | "membership_revision_conflict" | "invalid_input") {
    super(code === "membership_revision_conflict" ? "Human membership revision changed; inspect current state." :
      code === "principal_unavailable" ? "The requested active human principal is unavailable." : "Invalid human account operation.");
  }
}
/**
 * Legacy Knowledge memberships of human accounts, retained for the reads of
 * families that have not moved to project roles yet. No production
 * administration writes through this port: the accounts are managed by the
 * shared account operations (D3-1a) and project roles by role.list, grant and
 * revoke (D3-1b), and the former local-operator facade is removed.
 */
export interface HumanAccountStore {
  listHumanMemberships(page: HumanMembershipPage): { items: HumanKnowledgeMembership[]; nextAfter: string | null };
  saveHumanMembership(input: HumanKnowledgeSet | HumanKnowledgeRevoke, actor: string, now: string): HumanKnowledgeMembership;
}
