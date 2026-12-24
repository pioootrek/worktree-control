import type { ClaimedRegistrationStatus } from "@/features/projects/project-reads-client";
import type { RegistrationView } from "@/features/projects/registry-claims";

/**
 * The reservation an enqueue presents (D3-7): the ID of this session's own claim when it pins the worktree the run
 * is for, and null when the registration is unclaimed, claimed by another session (the controller decides and
 * refuses a worktree it reserved) or claimed by this session on another worktree. The own claim comes from the
 * registry's view, or from the registration's detail when the list did not carry it; a claim this session holds but
 * cannot name rejects, so an enqueue never guesses one and never sends without it.
 */
export async function ownReservation(view: RegistrationView | undefined, worktreePath: string,
  readDetail: () => Promise<ClaimedRegistrationStatus | null>): Promise<string | null> {
  if (!view || view.relation !== "own") return null;
  const own = view.own ?? (await readDetail())?.ownClaim ?? null;
  if (own === null) throw new Error("own_claim_unknown");
  return own.worktreePath === worktreePath ? own.claimId : null;
}
