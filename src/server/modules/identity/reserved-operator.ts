import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/shared/contracts/operator-provenance";

/**
 * A store writer was asked to save the reserved operator author as an
 * account, or to bind it to a credential, grant, role or worker. The reserved
 * row is provenance only and is created solely by the fresh-installation and
 * upgrade initializations (schema step 56); no account writer creates,
 * changes or binds it. The message names no stored value.
 */
export class ReservedOperatorPrincipalError extends Error {
  readonly code = "reserved_operator_principal";
  constructor() {
    super("reserved_operator_principal: The reserved operator principal is provenance only; no account, credential, grant or role writer may create, change or bind it.");
    this.name = "ReservedOperatorPrincipalError";
  }
}

/**
 * True for a principal record that is the reserved operator author: its
 * principal ID or its principal kind. Pass only a principal's own ID and
 * kind, never a credential, worker or other object, whose `id` and `kind`
 * name something else.
 */
export function isReservedOperator(principal: { readonly id: string; readonly kind: string }): boolean {
  return principal.id === OPERATOR_PRINCIPAL_ID || principal.kind === OPERATOR_PRINCIPAL_KIND;
}

/** Refuses a principal record of the reserved operator author before a store writer touches anything. */
export function assertNotReservedOperator(principal: { readonly id: string; readonly kind: string }): void {
  if (isReservedOperator(principal)) throw new ReservedOperatorPrincipalError();
}

/**
 * Refuses binding the reserved operator author's principal ID (a credential's,
 * grant's, role's, worker's or requester's principal) before a store writer
 * touches anything. Only the principal ID is compared: a credential, worker
 * or other object whose own ID equals the reserved ID is not refused here.
 */
export function assertNotReservedOperatorId(principalId: string): void {
  if (principalId === OPERATOR_PRINCIPAL_ID) throw new ReservedOperatorPrincipalError();
}
