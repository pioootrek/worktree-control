import { ActionUnavailable } from "@/features/projects/registration-actions";
import { detailAgrees, forceTargetStale, type ClaimDetail, type ForceTarget, type RegistrationView } from "@/features/projects/registry-claims";

/**
 * Reads, once, the exact claim a forced release would break. `read` gives the registration's detail, or null when it has
 * none to read (a registration of no project carries its force target in the registry's list). The registry is looked
 * at before and again after the read, because it may have moved while the read was on its way: a claim that is not
 * another session's any more, a moved pin or mapping, or a target the registry names differently is refused as changed,
 * and no target is ever composed from two moments. The caller keeps the result for the whole confirmation.
 */
export async function readForceTarget({ owner, registry, read }: {
  owner: unknown;
  /** The registry's view of the registration now. */
  registry: () => RegistrationView;
  read: () => Promise<ClaimDetail | null>;
}): Promise<ForceTarget> {
  if (registry().relation !== "other") throw new ActionUnavailable("claim_not_other");
  const detail = await read();
  const now = registry();
  if (now.relation !== "other" || (detail !== null && !detailAgrees(now, detail))) throw new ActionUnavailable("claim_changed");
  const claimId = detail === null ? now.forceClaimId : detail.forceClaimId;
  if (claimId === null) throw new ActionUnavailable("claim_unknown");
  const target: ForceTarget = {
    owner, claimId, claimWorktreePath: detail?.claimWorktreePath ?? now.claimWorktreePath, mappingVersion: now.mappingVersion,
    holderKind: detail?.holderKind ?? now.holderKind,
  };
  if (forceTargetStale(now, target)) throw new ActionUnavailable("claim_changed");
  return target;
}
