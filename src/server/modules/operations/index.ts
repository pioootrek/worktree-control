/**
 * Unified authorization contract (Knowledge task 040062b4, contract v1).
 * The public API of the module: only the approved importers that
 * `unmounted.test.ts` lists (transports, CLI commands, compositions and
 * bootstrap adapters) import it, through this index.
 * See docs/authorization-contract.md.
 */
export {
  acceptanceTable, classifyBearer, credentialClasses, credentialClassOf, pathActorKind, resolveAcceptance, unregisteredRouteClasses,
  type AcceptanceRejection, type AcceptanceResult, type AcceptanceRow, type AcceptedPath, type BearerClass, type CredentialClass,
  type PresentedCredentials,
} from "./acceptance";
export {
  createListenerBoundary, currentAuthorityWithCredential, isFullAuthority, mintOfflineContext,
  type Actor, type AuthenticationContext, type CoordinationPurpose, type CoordinationSessionRef, type CredentialIdentity, type CredentialRef,
  type CredentialVerifier, type CurrentAuthority, type ListenerBoundary, type ProviderEvidence, type VerifiedCredential,
} from "./authentication-context";
export {
  coordinationFacts,
  type CoordinationFacts, type CoordinationKind, type CoordinationPresentation, type CoordinationRow, type CoordinationStore,
} from "./coordination-authority";
export {
  decide, durablePrincipal, freshLoginState, INTENT_DIGEST_VERSIONS, intentOriginDigest, projectVisible,
  type Decision, type DecisionInput, type Denial,
} from "./decide";
export { admissionFailureOf, classify, classifyBeforeCommit, isOperationError, OperationError, publicError } from "./errors";
export { effectivePermissions, grantAllowed, type EffectivePermissions, type GrantScope, type GrantsSnapshot, type StoredGrant } from "./grants";
export {
  listenerAllowed, MAX_WAIT_TIMEOUT_MS, OperationRegistry,
  type AdmittedCommitScope, type AnyOperation, type EffectOutcome, type EffectScope, type FinalizeScope, type IdleCommitScope, type IdleEffectScope,
  type Lease, type MutationOperation, type Operation, type OperationEffect, type PhaseScope, type ProviderCommitScope, type QueryOperation, type ReadOperation, type Receipt,
  type ReceiptValue, type RecheckPhase, type StreamOperation, type TransitionResult,
} from "./operation";
export { decideForPrincipal, type PrincipalDecisionInput } from "./principal";
export {
  canonicalJson, createReleaseContext, MAX_PAGE_SIZE, MAX_RELEASE_DEPTH, MAX_RELEASE_NODES, pick, releaseError, releaseValue, serializeRelease, type Page, type ReleaseContext,
} from "./release";
export {
  allOf, anyProject, authenticated, claimHolder, claimHolderIfClaimed, collection, collectionPermissions, frozenOperationRequirement, installation,
  intentOrigin, isSlotName, onProject, requestSubmitter, requiredSlots, resourceKinds, runOriginatingSession, sameProject, scheduleOwner, workerAssignment,
  type IntentOrigin, type OperationRequirement, type PredicateName, type Requirement, type ResolvedResource, type ResolvedResources, type ResourceKind,
  type ResourceRef, type ResourceRelation, type StoredPrincipal,
} from "./requirements";
export { copyResolution, resolveAll, sameRelation, sameResolution, type ResolutionTime, type ResourceResolver } from "./resolver";
export {
  OperationRunner, receiptValue,
  type IdempotencyKey, type IdempotencyRecord, type IdempotencyState, type IdempotencyStore, type OperationObserver, type OperationRuntime, type ProviderDecisionPhase,
  type RunOptions, type RunResult,
  type MutationReleaseOptions, type MutationReleaseResult, type ReadReleaseOptions, type ReadReleaseResult, type StreamItem,
  type StreamReleaseOptions, type StreamReleaseResult,
} from "./runner";
export { MAX_DESCRIBED_BYTES, MAX_DESCRIBED_PROJECTS, sessionDescribe } from "./session-describe";
export {
  createProjectReads, MAX_PROJECT_REGISTRATIONS, MAX_PROJECT_WORKTREES, PROJECT_LIST_DEFAULT_LIMIT, PROJECT_WORKTREES_TIMEOUT_MS,
  type ProjectCatalogReader, type ProjectReadPorts, type RegistrationPlacementReader, type RepositoryDiscovery, type WorktreeDiscoveryPort, type WorktreeFact,
} from "./project-reads";
export {
  createProjectWait, PROJECT_WAIT_MAX_WAITERS,
  type ProjectWaitOperation, type ProjectWaitPool, type ProjectWaitPorts, type ProjectWaitTick,
} from "./project-wait";
export {
  createProjectMutations,
  type ProjectMutationOperation, type ProjectMutationOperations, type ProjectMutationPorts, type ProjectMutationScope,
} from "./project-mutations";
export {
  createKnowledgeWrites, KNOWLEDGE_THREAD_BODY_BYTES, KNOWLEDGE_THREAD_BODY_JSON_BYTES, KNOWLEDGE_THREAD_TITLE_BYTES,
  type KnowledgeThreadWriter, type KnowledgeWritePorts,
} from "./knowledge-writes";
export {
  createKnowledgeContentOperations, isReleasedKnowledgeContentResult, KNOWLEDGE_CONTENT_RELEASED_BYTES, KNOWLEDGE_CONTENT_RETAINED_BYTES,
  type KnowledgeContentPorts,
} from "./knowledge-content";
export {
  createKnowledgeAttachmentOperations, isReleasedKnowledgeAttachmentResult, KNOWLEDGE_ATTACHMENT_RETAINED_BYTES,
  type KnowledgeAttachmentPorts,
} from "./knowledge-attachments";
export {
  ACCOUNT_DISABLE_SESSION_LIMIT, ACCOUNT_GET_GRANTS_LIMIT, ACCOUNT_OPERATION_IDS, createAccountOperations, isReleasedAccountResult,
  type AccountAdministrationStore, type AccountOperationId, type AccountOperationPorts,
} from "./accounts";
export {
  ACCOUNT_TOKEN_DEFAULT_LABEL, ACCOUNT_TOKEN_LABEL_LENGTH, createAccountTokenOperations, isAccountTokenLabel, isReleasedTokenResult, TOKEN_OPERATION_IDS,
  type AccountTokenOperationPorts, type AccountTokenStore, type TokenOperationId,
} from "./account-tokens";
export {
  ACCOUNT_PROVIDER_OPERATION_IDS, assertAccountProviderTarget, createAccountProviderOperations, isAccountProviderInput, isReleasedAccountProviderResult,
  type AccountProviderHooks, type AccountProviderOperationId, type AccountProviderOperationPorts, type AccountProviderPort, type AccountProviderStore,
} from "./account-provider";
export {
  createRoleOperations, isReleasedRoleResult, ROLE_GRANTS_LIMIT, ROLE_OPERATION_IDS,
  type RoleAdministrationStore, type RoleChangeRequest, type RoleOperationId, type RoleOperationPorts,
} from "./role-administration";
export { createCoordinationOperations, type CoordinationOperations } from "./coordination";
export {
  createClaimOperations,
  type ClaimAcquireAnswer, type ClaimAcquireRequest, type ClaimForceReleaseRequest, type ClaimHolderRef, type ClaimOperation, type ClaimOperations,
  type ClaimPorts, type ClaimPreparation, type ClaimReleaseAnswer, type ClaimReleaseRequest, type ClaimRenewAnswer, type ClaimRenewRequest, type StoredClaimAnswer,
} from "./claims";
export {
  createRuntimeOperations, RUNTIME_METRICS_MAX_ROWS,
  type RuntimeClaimPin, type RuntimeEffectGate, type RuntimeEffectResult, type RuntimeLiveClaim, type RuntimeMetricsOperation, type RuntimeMutation,
  type RuntimeOperationPorts, type RuntimeOperations, type RuntimeOutcomeValue, type RuntimeSlotSwitch, type RuntimeStepInput, type RuntimeTargetInput,
} from "./runtime";
export { CoalescingWorktreeDiscovery, WORKTREE_DISCOVERY_LIMITS, type WorktreeDiscoveryLimits, type WorktreeGit } from "./adapters/worktree-discovery";
export { InstallationVerifier, type InstallationPolicy, type InstallationPolicyReader, type InstallationVerifierOptions } from "./adapters/installation-verifier";
export { AgentTokenVerifier, type AgentCredentialReader, type AgentCredentialRecord, type AgentTokenVerifierOptions } from "./adapters/agent-token-verifier";
export { CompositeCredentialVerifier, type CompositeCredentialVerifierOptions } from "./adapters/composite-credential-verifier";
export { sqliteGrants, type AccountGrantsReader } from "./adapters/sqlite-grants";
export { SqliteResourceResolver, type ClaimSlotReader, type ClaimSlotResolution } from "./adapters/sqlite-resolver";
export { fingerprintKeyId, IDEMPOTENCY_RECORD_BYTES, SqliteIdempotencyStore, type IdempotencyStorePort, type SqliteIdempotencyStoreOptions, type StoredIdempotencyRow } from "./adapters/sqlite-idempotency";
export { ProviderSessionVerifier } from "./adapters/provider-session-verifier";
export { createConfigurationOperations, type ConfigurationOperations, type ConfigurationOperationPorts } from "./configuration";
export { createTestRunOperations, type TestRunOperations } from "./test-runs";
export { createSystemOperations, type SystemOperations } from "./system";
export { createBackupOperations } from "./backups";
export type { BackupOperationPorts, BackupRequestIdentity } from "./backup-ports";
export { createWorkerRecoveryOperations, type WorkerRecoveryOperations } from "./worker-recovery";
export type { WorkerRecoveryOperationPorts } from "./worker-recovery-ports";
export { createUserBackupOperations, type UserBackupOperations } from "./user-backups";
export type { UserBackupOperationPorts, UserBackupResolutionPorts } from "./user-backup-ports";
export { createRemoteOperations, type RemoteOperations } from "./remote-verification";
export type { RemoteOperationPorts, RemoteResolutionPorts, WorkerExecutor } from "./remote-ports";
export { createVaultOperations, type VaultOperations } from "./vault";
export type { VaultOperationPorts, VaultReadRequest, VaultWriteRequest } from "./vault-ports";
export { createProjectTransferOperations, type ProjectTransferOperations } from "./project-transfer";
export type { PreparedProjectTransfer, ProjectTransferPorts, ProjectTransferRequest } from "./project-transfer-ports";
export type {
  CacheDeletionPreparation, GodotWebConfigurationPreparation, StorageRefreshPreparation, SystemOperationPorts, SystemReadGrants, SystemReadRequest,
  WorkRequester,
} from "./system-ports";
export type { TestRunOperationPorts, TestRunIdentity, TestRunInspectionGrants, TestRunPreparation, TestIntentAddress, TestRunResolutionPorts } from "./test-run-ports";
export { createEventsSubscribe, type EventsSubscribeOperation } from "./events";
export type { EventPorts, EventSource, EventSourceItem } from "./event-ports";
