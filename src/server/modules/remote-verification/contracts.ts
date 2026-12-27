export interface RemoteWorkerRegistration {
  id: string;
  name: string;
  status: "active" | "revoked";
  /** The agent account the worker signs in with, or null for one that acts as the installation. */
  accountId: string | null;
  /**
   * Advances whenever the executor changes or a revoked worker is registered
   * again. 0: a worker of an old release, which is never active until an
   * administrator registers it.
   */
  generation: number;
  registeredAt: string | null;
  /** The durable principal of the administrator (`installation`, `operator` or the account's ID). */
  registeredBy: string | null;
  lastContactAt: string | null;
}

export interface RemoteWorkerProject {
  workerId: string;
  projectId: string;
  presetIds: string[];
}

export type RemoteVerificationRequestPhase = "pending" | "assigned" | "completed" | "cancelled";
export type RemoteVerificationAttemptPhase =
  | "assigned"
  | "preparing"
  | "running"
  | "succeeded"
  | "failed"
  | "cancel_requested"
  | "cancelled"
  | "uncertain";

export interface RemoteVerificationRequest {
  id: string;
  /** Null for a request of an old release whose project was never mapped. */
  projectId: string | null;
  workerId: string;
  /** Principal ID of the submitter: `installation`, `operator` or an account's ID. */
  requestedBy: string;
  commitSha: string;
  presetId: string;
  phase: RemoteVerificationRequestPhase;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteVerificationAttempt {
  id: string;
  requestId: string;
  workerId: string;
  /** The worker's generation at the assignment; null for an attempt of an old release. */
  workerGeneration: number | null;
  sequence: number;
  phase: RemoteVerificationAttemptPhase;
  version: number;
  localRunId: string | null;
  executedCommitSha: string | null;
  failureKind: "setup" | "execution" | null;
  errorCode: string | null;
  acceptedAt: string;
  lastReportedAt: string;
  finishedAt: string | null;
}

/**
 * The broker's records. SQLite keeps them on the controller's own connection;
 * a compound change runs inside `RemoteConnectionStore.atomic`.
 */
export interface RemoteVerificationStore {
  getRemoteWorker(id: string): RemoteWorkerRegistration | null;
  /** Workers that are registered now and have a project. No row of a worker is ever deleted, so the others do not count. */
  countRemoteWorkers(): number;
  /** By worker ID. */
  listRemoteWorkerProjects(by: { workerId: string } | { projectId: string }): RemoteWorkerProject[];
  /**
   * Writes the registration and the project (removed when `presetIds` is
   * empty) with one audit event. A worker stored as revoked loses its other
   * projects with it; an active one keeps them. A new generation also closes the worker's
   * unfinished attempts of earlier generations as `uncertain` and their
   * requests as `completed`: no executor can report them any more.
   */
  saveRemoteWorkerRegistration(worker: RemoteWorkerRegistration, project: RemoteWorkerProject, actor: string): void;
  getRemoteVerificationRequest(id: string): RemoteVerificationRequest | null;
  createRemoteVerificationRequest(request: RemoteVerificationRequest): void;
  getRemoteVerificationAttempt(id: string): RemoteVerificationAttempt | null;
  findRemoteVerificationAttemptForRequest(requestId: string): RemoteVerificationAttempt | null;
  /** Creates the first attempt and assigns its pending request; false when the request is no longer pending or has an attempt. */
  createRemoteVerificationAttempt(attempt: RemoteVerificationAttempt): boolean;
  /** Atomically applies an optimistic attempt update and keeps the parent request phase in sync. */
  updateRemoteVerificationAttempt(attempt: RemoteVerificationAttempt, expectedVersion: number, requestPhase: RemoteVerificationRequestPhase): boolean;
  /**
   * At a restart, marks the executions whose end was not reported as
   * `uncertain`. An `assigned` attempt has no report yet, so its answer may
   * have been lost with the controller: it stays, and the next poll delivers
   * it again. One without a generation can never be delivered and is marked too.
   */
  markRemoteVerificationAttemptsUncertain(observedAt: string): number;
}

export interface PrepareRemoteVerificationWorkspaceInput {
  requestId: string;
  /** The broker's project, only to name it in the worker's own log. */
  projectId?: string;
  repositoryPath: string;
  sourceRemote: string;
  commitSha: string;
  preparation?: import("@/server/modules/verification").VerificationPreparationContext;
  environment?: Record<string, string>;
}

export interface RemoteVerificationWorkspace {
  requestId: string;
  path: string;
  repositoryPath: string;
  sourceRemote: string;
  requestedCommitSha: string;
  executedCommitSha: string;
}

export interface RemoteVerificationWorkspacePreparer {
  prepare(input: PrepareRemoteVerificationWorkspaceInput): Promise<RemoteVerificationWorkspace>;
  cleanup(workspace: RemoteVerificationWorkspace): Promise<void>;
}
