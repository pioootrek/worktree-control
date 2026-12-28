export { RemoteVerificationError, type RemoteVerificationErrorCode } from "./remote-verification-error";
export { RemoteVerificationService, type RemoteBrokerConnection, type RemoteBrokerContext, type RemoteBrokerRecords, type RemoteWorkerSummary } from "./remote-verification-service";
export { RemoteVerificationAttemptService } from "./remote-verification-attempt-service";
export type {
  RemoteVerificationAttempt,
  RemoteVerificationAttemptPhase,
  RemoteVerificationRequest,
  RemoteVerificationRequestPhase,
  RemoteVerificationStore,
  RemoteVerificationWorkspace,
  RemoteVerificationWorkspacePreparer,
  RemoteWorkerProject,
  RemoteWorkerRegistration,
  PrepareRemoteVerificationWorkspaceInput,
} from "./contracts";

export type { RemoteConnectionStore, RemoteRequestSearch, WorkerReceipt, WorkerReceiptSummary } from "./connection-contracts";
export { RemoteVerificationWorker, hasUnconfirmedRemoteExecution, owesReports, fingerprint, type RemoteWorkerExchangeEvent, type RemoteWorkerExecution, type RemoteWorkerTransport } from "./remote-worker";

export { summarizeReceipt } from "./connection-contracts";
export { remoteDependencySetupSchema, remotePreparationTimeoutSchema, type RemoteDependencySetupPolicy } from "./dependency-setup-policy";

export { WorkerRecoveryService } from "./worker-recovery";
export type { WorkerRecoveryHost, RecoveryAssessment } from "./worker-recovery";
export type { WorkerRecoveryJournal, WorkerRecoveryProvenance, WorkerRecoveryAudit, OperatorRecoveryAudit, OwnerRecoveryAudit, RecoveryPathIdentity } from "./recovery-contracts";
