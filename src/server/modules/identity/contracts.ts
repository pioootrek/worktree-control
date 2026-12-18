import type { KnowledgePermission, KnowledgeRoleBinding } from "@/shared/contracts/authorization";
import type { KnowledgeProject } from "@/shared/contracts/knowledge";
import type { RuntimeAccessEntry, RuntimeAction, RuntimeCredentialScope, RuntimeDelegation } from "@/shared/contracts/runtime-access";
import type { OperatorPrincipalKind, OperatorProvenanceMethod } from "@/shared/contracts/operator-provenance";
export {
  OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND, OPERATOR_PROVENANCE_METHODS,
  type OperatorPrincipalId, type OperatorPrincipalKind, type OperatorProvenanceMethod,
} from "@/shared/contracts/operator-provenance";
/**
 * The kinds of an account principal. `installation` is the single
 * installation-wide authority; it never holds credentials or grants. The
 * reserved operator author is deliberately not one of them: see
 * {@link StoredPrincipalKind}. `owner` remains only as a historical stored
 * kind: no writer creates it, and no credential or provider session of an
 * owner authenticates (D3-1a).
 */
export type PrincipalKind = "owner" | "human" | "agent" | "worker" | "installation";
/**
 * Every kind a `remote_principals` row may store from schema 56: the account
 * kinds and the reserved operator author, which is provenance only. A value of
 * this type never inhabits a credential-authenticated shape.
 */
export type StoredPrincipalKind = PrincipalKind | OperatorPrincipalKind;
export type IdentityStatus = "active" | "revoked";

export interface Principal {
  id: string;
  kind: PrincipalKind;
  status: IdentityStatus;
}

/**
 * Stored credential kinds. `owner_session` is historical: its rows stay
 * readable, but no issuer writes one and no verifier accepts one.
 */
export type CredentialKind = "owner_session" | "agent_token" | "worker_token";
/** Stored credentials, installation authority, or a distinct in-process provider session. */
export type AuthenticationMethod = CredentialKind | "installation_token" | "none" | "provider_session";
/**
 * Every method a history row may record from schema 56: the authentication
 * methods and the reserved author's two local provenance methods. The local
 * methods are attribution only: no verifier accepts them, no mode is named
 * after them and they are not owner-consent methods.
 */
export type ProvenanceMethod = AuthenticationMethod | OperatorProvenanceMethod;
/**
 * The closed unions of a credential-authenticated principal, spelled out so
 * that a wider principal kind or provenance method can never widen them.
 */
export type CredentialAuthenticatedKind = "owner" | "agent" | "worker" | "installation";
export type CredentialAuthenticationMethod = CredentialKind | "installation_token" | "none";

export interface PrincipalCredential {
  id: string;
  principalId: string;
  kind: CredentialKind;
  label: string;
  tokenPrefix: string;
  status: IdentityStatus;
  expiresAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

/** Server-only authentication material. Never return this shape from a transport. */
export interface CredentialAuthenticationRecord extends PrincipalCredential {
  verifierHash: string;
}

export interface CredentialAuthenticatedPrincipal {
  principalId: string;
  principalKind: CredentialAuthenticatedKind;
  credentialId: string;
  authenticationMethod: CredentialAuthenticationMethod;
}

declare const providerSessionActor: unique symbol;
/** Server-only opaque reference. Only the issuing runtime can authenticate this exact object. */
export interface ProviderSessionActor {
  readonly [providerSessionActor]: true;
  readonly principalId: string;
  readonly principalKind: "human";
  readonly credentialId: null;
  readonly authenticationMethod: "provider_session";
}
export type AuthenticatedPrincipal = CredentialAuthenticatedPrincipal | ProviderSessionActor;

/** Server-only non-secret identity digest. Never part of an identity/HTTP projection. */
export interface ProviderRuntimeSession {
  readonly principalId: string;
  readonly sessionKey: string;
  readonly evidenceKey: string;
  readonly generation: number;
  readonly deadline: string;
}
export interface RetainedProviderSession extends ProviderRuntimeSession {
  readonly nativeSessionId: string;
}
export interface HumanRuntimeAuthority extends ProviderRuntimeSession {
  readonly membershipRevision: number;
  readonly permissions: readonly RuntimeAction[];
}
export interface HumanVerificationAuthorizer {
  captureHumanVerificationAuthority(actor: ProviderSessionActor, projectId: string): { authority: HumanRuntimeAuthority; reference: RetainedProviderSession };
  validateHumanVerificationAuthority(authority: HumanRuntimeAuthority, reference: RetainedProviderSession, projectId: string): void;
}
/** Synchronous current-state checks on the admitted connection; never borrows the provider. */
export interface ProviderSessionAuthority {
  isCurrentProviderSession(actor: ProviderSessionActor, now: string): boolean;
  resolveRuntimeSession?(actor: ProviderSessionActor, now: string): ProviderRuntimeSession | null;
  captureRuntimeSession?(actor: ProviderSessionActor, now: string): RetainedProviderSession | null;
  validateRetainedRuntimeSession?(reference: RetainedProviderSession, now: string): boolean;
}

export type ControllerAuthentication =
  | { kind: "legacy" }
  | { kind: "installation"; actor: CredentialAuthenticatedPrincipal }
  | { kind: "principal"; actor: CredentialAuthenticatedPrincipal };

/** The installation-wide authentication modes, as the installation authority reports them. */
export type InstallationAuthenticationMode = "legacy" | "open" | "token" | "better-auth";

/** Confirms that an installation actor still matches the active authentication policy. */
export interface InstallationAuthority {
  isCurrentInstallationActor(actor: AuthenticatedPrincipal): boolean;
  permitsCredential?(actor: AuthenticatedPrincipal): boolean;
  /**
   * The mode credentials are verified under: the immutable boot mode of a
   * controller, or the persisted mode of an offline invocation under the
   * controller lock. Never a request header, a label or another per-request
   * value. In `token` mode an agent token authenticates only with the
   * domain-separated synthetic verifier (OPEN-19, see
   * `IdentityService.authenticateBearer`). An authority that reports no mode
   * (the historical test authorities; no production authority) keeps the
   * verifier every release stored.
   */
  mode?(): InstallationAuthenticationMode;
}

export type { KnowledgePermission } from "@/shared/contracts/authorization";

export type { KnowledgeProject } from "@/shared/contracts/knowledge";
export interface KnowledgeProjectGrant {
  principalId: string;
  projectId: string;
  permissions: KnowledgePermission[];
  revokedAt: string | null;
}

export interface AuthenticatedIdentity {
  principal: Principal;
  /** Null for installation authority and provider sessions; neither has a stored A2 credential. */
  credential: PrincipalCredential | null;
  knowledgeGrants: Array<Pick<KnowledgeProjectGrant, "projectId" | "permissions">>;
  /** Current effective scope for scoped agents and provider-session humans. */
  runtimeAccess?: RuntimeAccessEntry[];
  installationAuthority?: true;
}

export interface KnowledgeProjectRuntimeLink {
  projectId: string;
  runtimeProjectId: string | null;
  linkedAt: string;
  unlinkedAt: string | null;
}

export interface IdentityStore {
  getPrincipal(id: string): Principal | null;
  listPrincipals(kind?: PrincipalKind): Principal[];
  savePrincipal(principal: Principal, actor: string): void;
  getCredentialForAuthentication(id: string): CredentialAuthenticationRecord | null;
  saveCredential(credential: CredentialAuthenticationRecord, actor: string): void;
  listPrincipalCredentials(principalId: string): PrincipalCredential[];
  revokeCredential(id: string, revokedAt: string, actor: string): boolean;
  recordCredentialUsed(id: string, usedAt: string): void;
  getKnowledgeProject(id: string): KnowledgeProject | null;
  saveKnowledgeProject(project: KnowledgeProject, actor: string): void;
  getKnowledgeProjectGrant(principalId: string, projectId: string): KnowledgeProjectGrant | null;
  listKnowledgeProjectGrants(principalId: string): KnowledgeProjectGrant[];
  /**
   * Read by the remaining legacy Knowledge consumers. The legacy role and
   * grant administration was removed (D3-1b): the identity service writes
   * neither grants nor role bindings, and `role.grant` writes account grants
   * instead. The concrete store keeps its grant writer for the fresh sandbox
   * setup and test fixtures; this port does not expose it.
   */
  getKnowledgeRoleBinding(principalId: string, projectId: string): KnowledgeRoleBinding | null;
  getKnowledgeProjectRuntimeLink(projectId: string): KnowledgeProjectRuntimeLink | null;
}

/**
 * Runtime delegations and credential ceilings on the controller-owned
 * connection, read only. The delegation administration was removed (D3-1b)
 * and the scoped runtime credential issue and rotation (D3-1c, rows 11.21 and
 * 11.22), so the identity service writes neither; stored rows come from
 * earlier releases or test fixtures.
 */
export interface RuntimeAccessStore {
  hasRuntimeProject(projectId: string): boolean;
  getRuntimeDelegation(principalId: string, projectId: string): RuntimeDelegation | null;
  getRuntimeCredentialScope(credentialId: string, projectId: string): RuntimeCredentialScope | null;
  listRuntimeCredentialScopes(credentialId: string): RuntimeCredentialScope[];
}
