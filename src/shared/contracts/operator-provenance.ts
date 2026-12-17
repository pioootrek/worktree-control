/**
 * The reserved local operator author (schema step 56).
 *
 * One installation-local principal row, ID {@link OPERATOR_PRINCIPAL_ID} and
 * kind {@link OPERATOR_PRINCIPAL_KIND}, records who wrote an entry through the
 * local operator boundary: the controller's private unix socket
 * (`local_socket`) or the offline controller lock (`local_lock`). It is
 * provenance only. It holds no credential, provider subject, role, grant or
 * runtime binding, cannot authenticate and never mints a live operator
 * context: that still requires the live private socket or the held lock.
 *
 * Every store and public provenance contract uses these constants; no other
 * spelling of the ID exists. The project role named `operator` is unrelated:
 * it grants an account its project permissions and records the account's own ID.
 */
export const OPERATOR_PRINCIPAL_ID = "operator" as const;
export type OperatorPrincipalId = typeof OPERATOR_PRINCIPAL_ID;
/** The stored kind of the reserved author. It is not an account kind and is never credential-authenticated. */
export const OPERATOR_PRINCIPAL_KIND = "operator" as const;
export type OperatorPrincipalKind = typeof OPERATOR_PRINCIPAL_KIND;
/**
 * The two provenance methods of the reserved author, in this order: a write
 * through the running controller's private socket, and one under the offline
 * controller lock. They are attribution values, not credential types,
 * authentication modes or owner-consent methods.
 */
export const OPERATOR_PROVENANCE_METHODS = Object.freeze(["local_socket", "local_lock"] as const);
export type OperatorProvenanceMethod = typeof OPERATOR_PROVENANCE_METHODS[number];
