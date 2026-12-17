export {
  IdentityError,
  IdentityService,
  type BootstrapOwnerInput,
  type BootstrappedOwner,
  type CreateKnowledgeProjectInput,
  type IdentityErrorCode,
  type IssueAgentTokenInput,
  type IssuedAgentToken,
  type IssuedRuntimeCredential,
  type RotatedRuntimeCredential,
  RUNTIME_ACCESS_DENIED,
  type RuntimeAccessReport,
  type SetKnowledgeGrantInput,
} from "./identity-service";
export type {
  AuthenticatedPrincipal,
  CredentialAuthenticatedPrincipal,
  ProviderSessionActor,
  ProviderSessionAuthority,
  ProviderRuntimeSession,
  RetainedProviderSession,
  HumanVerificationAuthorizer,
  HumanRuntimeAuthority,
  AuthenticatedIdentity,
  AuthenticationMethod,
  ControllerAuthentication,
  CredentialAuthenticatedKind,
  CredentialAuthenticationMethod,
  ProvenanceMethod,
  StoredPrincipalKind,
  OperatorPrincipalId,
  OperatorPrincipalKind,
  OperatorProvenanceMethod,
  CredentialAuthenticationRecord,
  CredentialKind,
  IdentityStatus,
  IdentityStore,
  InstallationAuthority,
  KnowledgePermission,
  KnowledgeProject,
  KnowledgeProjectGrant,
  KnowledgeProjectRuntimeLink,
  Principal,
  PrincipalCredential,
  PrincipalKind,
  RuntimeAccessStore,
} from "./contracts";

export { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND, OPERATOR_PROVENANCE_METHODS } from "./contracts";
export { assertNotReservedOperator, assertNotReservedOperatorId, isReservedOperator, ReservedOperatorPrincipalError } from "./reserved-operator";

export { HumanAccountService, HumanAccountError, type HumanAccountStore } from "./human-account-service";

export { RuntimeMembershipService, type RuntimeMembershipStore } from "./runtime-membership-service";

export { identityAdministration } from "./identity-administration";
