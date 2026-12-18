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

/**
 * The closed authentication methods a Knowledge history row, a task state's
 * `writtenBy` or a version 1 project export may record: every method before
 * schema 56. Version 1 exports accept these only, and never the reserved ID.
 */
export const KNOWLEDGE_AUTHENTICATION_METHODS = Object.freeze(["provider_session", "owner_session", "agent_token", "worker_token", "installation_token", "none"] as const);
export type KnowledgeAuthenticationMethod = typeof KNOWLEDGE_AUTHENTICATION_METHODS[number];
/** Every method Knowledge provenance may record from schema 56: the closed authentication methods and the reserved author's two local methods. */
export const KNOWLEDGE_PROVENANCE_METHODS = Object.freeze([...KNOWLEDGE_AUTHENTICATION_METHODS, ...OPERATOR_PROVENANCE_METHODS] as const);
export type KnowledgeProvenanceMethod = typeof KNOWLEDGE_PROVENANCE_METHODS[number];

/**
 * Whether an author and method pair is consistent in both directions: a local
 * method only for the reserved ID, and the reserved ID only with a local
 * method (as the step-56 `knowledge_history` CHECK requires). Says nothing
 * about whether either value is otherwise valid.
 */
export function operatorProvenanceConsistent(principalId: unknown, method: unknown): boolean {
  return (OPERATOR_PROVENANCE_METHODS as readonly unknown[]).includes(method) === (principalId === OPERATOR_PRINCIPAL_ID);
}
