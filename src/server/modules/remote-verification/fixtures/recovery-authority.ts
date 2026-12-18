import type { AuthenticatedPrincipal, CredentialAuthenticatedPrincipal, IdentityService } from "@/server/modules/identity";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";

/**
 * Test-only authority for the worker-recovery state machine (D3-1a).
 *
 * `WorkerRecoveryService.inspectAll`, `inspect` and `reconcile` are owner-only.
 * Owner sessions were retired in D3-1a and the replacement authority belongs
 * to D3-12, so with the real identity service every caller is refused: one
 * that is not an owner session fails the service's own check, and an
 * owner-session shape fails `IdentityService.requireOwnerSession`, which now
 * admits only the installation kind. Tests show that refusal with
 * {@link retiredRecoveryCallers} and real credentials.
 *
 * To keep the recovery state machine itself proved (assessment, journal,
 * reconciliation, replay, exclusions), {@link recoveryStateMachinePort} admits
 * exactly one frozen object, {@link RECOVERY_STATE_MACHINE_ACTOR}, by object
 * identity: an equal copy is refused. It authenticates nothing, holds no
 * credential and writes nothing. Give it only to a `WorkerRecoveryService`
 * under test; never to an authenticator, transport, CLI, store or controller.
 */
const stateMachineActor: CredentialAuthenticatedPrincipal = {
  principalId: "recovery-state-machine-fixture",
  principalKind: "owner",
  credentialId: "recovery-state-machine-fixture",
  authenticationMethod: "owner_session",
};
export const RECOVERY_STATE_MACHINE_ACTOR: AuthenticatedPrincipal = Object.freeze(stateMachineActor);

export function recoveryStateMachinePort(): Pick<IdentityService, "requireOwnerSession"> {
  return Object.freeze({
    requireOwnerSession(actor: AuthenticatedPrincipal): void {
      if (actor !== RECOVERY_STATE_MACHINE_ACTOR) throw new Error("owner_session_required");
    },
  });
}

/**
 * Caller shapes that must never reach owner-only recovery through the real
 * identity service: a former owner's session, an owner-session shape naming
 * the reserved operator, the open-mode installation and a human account. None
 * is a credential; each is refused input only.
 */
export function retiredRecoveryCallers(): AuthenticatedPrincipal[] {
  return [
    { principalId: "former-owner", principalKind: "owner", credentialId: "former-owner-session", authenticationMethod: "owner_session" },
    { principalId: OPERATOR_PRINCIPAL_ID, principalKind: "owner", credentialId: "operator-session", authenticationMethod: "owner_session" },
    { principalId: "installation", principalKind: "installation", credentialId: "open", authenticationMethod: "none" },
    // Asserted through unknown: only the provider runtime can issue a real provider-session actor.
    { principalId: "human-account", principalKind: "human", credentialId: null, authenticationMethod: "provider_session" } as unknown as AuthenticatedPrincipal,
  ];
}
