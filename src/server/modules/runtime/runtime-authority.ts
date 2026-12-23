import type { RuntimeAccessEntry, RuntimeAction } from "@/shared/contracts/runtime-access";
import type { AuthenticatedPrincipal, HumanRuntimeAuthority, HumanVerificationAuthorizer, ProviderSessionActor } from "../identity";

/**
 * The current-authority ports the scoped configuration, verification and
 * diagnostics services and the provider-bound configuration and verification
 * use. The runtime and claim use cases themselves run as the `runtime.*` and
 * `claim.*` operations (D3-5).
 */

/** Current-authority port; IdentityService re-reads credential, agent, delegation, ceiling and sponsor. */
export interface RuntimeAuthorizer {
  captureHumanVerificationAuthority?: HumanVerificationAuthorizer["captureHumanVerificationAuthority"];
  validateHumanVerificationAuthority?: HumanVerificationAuthorizer["validateHumanVerificationAuthority"];
  authorizeRuntime(actor: AuthenticatedPrincipal, projectId: string, action: RuntimeAction): void;
  resolveHumanRuntimeAuthority?: HumanRuntimeAuthorizer["resolveHumanRuntimeAuthority"];
  runtimeAccessFor(actor: AuthenticatedPrincipal): RuntimeAccessEntry[];
}

/** The provider-session authority port of the human configuration and verification services. */
export interface HumanRuntimeAuthorizer {
  resolveHumanRuntimeAuthority(actor: ProviderSessionActor, projectId: string, actions: readonly RuntimeAction[]): HumanRuntimeAuthority;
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
