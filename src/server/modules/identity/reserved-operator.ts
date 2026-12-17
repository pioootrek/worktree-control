import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND } from "@/shared/contracts/operator-provenance";

/**
 * A store writer was asked to save the reserved operator author as an
 * account, or to bind it to a credential, grant or role. The reserved row is
 * provenance only and is created solely by the fresh-installation and upgrade
 * initializations (schema step 56); no account writer creates, changes or
 * binds it. The message names no stored value.
 */
export class ReservedOperatorPrincipalError extends Error {
  readonly code = "reserved_operator_principal";
  constructor() {
    super("reserved_operator_principal: The reserved operator principal is provenance only; no account, credential, grant or role writer may create, change or bind it.");
    this.name = "ReservedOperatorPrincipalError";
  }
}

/** True for the reserved operator author's ID or kind, whatever else the value says. */
export function isReservedOperator(value: { id?: unknown; kind?: unknown; principalId?: unknown }): boolean {
  return value.id === OPERATOR_PRINCIPAL_ID || value.principalId === OPERATOR_PRINCIPAL_ID || value.kind === OPERATOR_PRINCIPAL_KIND;
}

/** Refuses the reserved operator author before a store writer touches anything. */
export function assertNotReservedOperator(value: { id?: unknown; kind?: unknown; principalId?: unknown }): void {
  if (isReservedOperator(value)) throw new ReservedOperatorPrincipalError();
}
