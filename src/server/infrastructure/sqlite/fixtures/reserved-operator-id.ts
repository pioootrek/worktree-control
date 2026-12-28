import { OPERATOR_PRINCIPAL_ID, ReservedOperatorPrincipalError } from "@/server/modules/identity";

/**
 * Refuses binding the reserved operator author's principal ID (a credential's,
 * grant's, role's, worker's or requester's principal) before a store writer
 * touches anything. Only the principal ID is compared: a credential, worker
 * or other object whose own ID equals the reserved ID is not refused here.
 */
export function assertNotReservedOperatorId(principalId: string): void {
  if (principalId === OPERATOR_PRINCIPAL_ID) throw new ReservedOperatorPrincipalError();
}
