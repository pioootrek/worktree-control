import {
  humanMembershipPageSchema, humanKnowledgeSetSchema, humanKnowledgeRevokeSchema,
  type HumanMembershipPage, type HumanKnowledgeSet, type HumanKnowledgeRevoke, type HumanKnowledgeMembership,
} from "@/shared/contracts/human-accounts";

export class HumanAccountError extends Error {
  constructor(readonly code: "principal_unavailable" | "membership_revision_conflict" | "invalid_input") {
    super(code === "membership_revision_conflict" ? "Human membership revision changed; inspect current state." :
      code === "principal_unavailable" ? "The requested active human principal is unavailable." : "Invalid human account operation.");
  }
}
/**
 * Knowledge memberships of human accounts. The accounts themselves are
 * created, listed and disabled only by the shared account operations
 * (D3-1a); this port has no account writer.
 */
export interface HumanAccountStore {
  listHumanMemberships(page: HumanMembershipPage): { items: HumanKnowledgeMembership[]; nextAfter: string | null };
  saveHumanMembership(input: HumanKnowledgeSet | HumanKnowledgeRevoke, actor: string, now: string): HumanKnowledgeMembership;
}

/** Trusted local composition owns this service. No request actor/context is accepted. */
export class HumanAccountService {
  constructor(private readonly store: HumanAccountStore, private readonly actor: "local-cli" | "local-admin", private readonly clock = () => new Date().toISOString()) {}
  memberships(input: unknown) {
    const parsed = humanMembershipPageSchema.safeParse(input);
    if (!parsed.success) throw new HumanAccountError("invalid_input");
    return this.store.listHumanMemberships(parsed.data);
  }
  set(input: unknown) {
    const parsed = humanKnowledgeSetSchema.safeParse(input);
    if (!parsed.success) throw new HumanAccountError("invalid_input");
    return this.store.saveHumanMembership(parsed.data, this.actor, this.clock());
  }
  revoke(input: unknown) {
    const parsed = humanKnowledgeRevokeSchema.safeParse(input);
    if (!parsed.success) throw new HumanAccountError("invalid_input");
    return this.store.saveHumanMembership(parsed.data, this.actor, this.clock());
  }
}
