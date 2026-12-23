import type { RuntimeAccessEntry, RuntimeAction } from "@/shared/contracts/runtime-access";
import type { AuthenticatedPrincipal, HumanRuntimeAuthority, HumanVerificationAuthorizer } from "../identity";

/** Current-authority port; IdentityService re-reads credential, agent, delegation, ceiling and sponsor. */
export interface RuntimeAuthorizer {
  captureHumanVerificationAuthority?: HumanVerificationAuthorizer["captureHumanVerificationAuthority"];
  validateHumanVerificationAuthority?: HumanVerificationAuthorizer["validateHumanVerificationAuthority"];
  authorizeRuntime(actor: AuthenticatedPrincipal, projectId: string, action: RuntimeAction): void;
  runtimeAccessFor(actor: AuthenticatedPrincipal): RuntimeAccessEntry[];
}

/** The transport session that owns secrets; its owner string is never returned to other callers. */
export interface ScopedSession {
  owner: string;
}

/** Whether two resolved provider-session authorities are the same, field for field. */
export function sameHumanRuntimeAuthority(a: HumanRuntimeAuthority, b: HumanRuntimeAuthority) {
  return a.principalId === b.principalId && a.sessionKey === b.sessionKey && a.evidenceKey === b.evidenceKey
    && a.generation === b.generation && a.membershipRevision === b.membershipRevision && a.deadline === b.deadline
    && JSON.stringify(a.permissions) === JSON.stringify(b.permissions);
}
