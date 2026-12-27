import type { HumanMembershipPage, HumanKnowledgeSet, HumanKnowledgeRevoke, HumanKnowledgeMembership } from "@/shared/contracts/human-accounts";

export class HumanAccountError extends Error {
  constructor(readonly code: "principal_unavailable" | "membership_revision_conflict" | "invalid_input") {
    super(code === "membership_revision_conflict" ? "Human membership revision changed; inspect current state." :
      code === "principal_unavailable" ? "The requested active human principal is unavailable." : "Invalid human account operation.");
  }
}
/**
 * Knowledge memberships of human accounts as earlier releases stored them. No
 * request reads or writes them: the account operations manage accounts, and
 * role.list, role.grant and role.revoke manage what an account may do.
 */
export interface HumanAccountStore {
  listHumanMemberships(page: HumanMembershipPage): { items: HumanKnowledgeMembership[]; nextAfter: string | null };
  saveHumanMembership(input: HumanKnowledgeSet | HumanKnowledgeRevoke, actor: string, now: string): HumanKnowledgeMembership;
}
