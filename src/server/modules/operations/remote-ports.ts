import type { AccountId, ProjectId } from "@/shared/contracts/operations";
import type { RemoteInput } from "@/shared/contracts/remote-operations";
import type { ProjectWorker, RemoteRequestItem, RemoteResult } from "@/shared/contracts/remote-results";
import type { StoredPrincipal } from "./requirements";

/** Who a worker acts as: an agent account in account mode, the installation (`null`) in open and token mode. */
export type WorkerExecutor = AccountId | null;

export interface RemoteResolutionPorts {
  /** `projectId` is null for a request of an old release whose project was never mapped. A request never changes its project or its submitter. */
  resolveRequest(requestId: string): { projectId: string | null; submitter: StoredPrincipal } | null;
  /**
   * `version` is the current generation of the attempt's worker. `assignee` is
   * null when that registration is revoked or of another generation than the
   * attempt: nobody can report it any more.
   */
  resolveAttempt(attemptId: string): { projectId: string | null; version: number; assignee: { accountId: WorkerExecutor } | null } | null;
}

/**
 * D3-12, dispositions 3.12. Every port is synchronous inside the admitted
 * phase that took the decision and refuses with an `OperationError` whose
 * reason is a fixed code. A write calls `commit` once, after its own checks
 * and immediately before its first change.
 */
export interface RemoteOperationPorts extends RemoteResolutionPorts {
  submit(input: RemoteInput<"remote_verification.submit">, submitter: StoredPrincipal, commit: () => void): RemoteResult<"remote_verification.submit">;
  /** `own` is the operation's to add. */
  get(requestId: string): Omit<RemoteResult<"remote_verification.get">, "own">;
  /** One page for the project the input names. `caller` is whose requests `mine` keeps; the submitter of each is for the operation alone. */
  list(input: RemoteInput<"remote_verification.list">, caller: StoredPrincipal): {
    readonly items: readonly { readonly submitter: StoredPrincipal; readonly request: Omit<RemoteRequestItem, "own"> }[]; readonly nextCursor: string | null;
  };
  logs(requestId: string): RemoteResult<"remote_verification.get_logs">;
  cancel(requestId: string, commit: () => void): RemoteResult<"remote_verification.cancel">;

  /** Refuses `forbidden`/`worker_not_registered` unless an active registration of this worker names exactly this executor. */
  requireWorker(workerId: string, executor: WorkerExecutor): void;
  /**
   * One bounded page of this worker's requests that wait for an assignment or
   * whose assignment was never confirmed, for a project and a preset the
   * registration still has. Not an authorization: the operation decides on
   * each for the executor and for its submitter.
   */
  candidates(workerId: string): readonly { readonly requestId: string; readonly projectId: ProjectId }[];
  /**
   * Records the contact and, for `requestId`, the assignment (or returns the
   * one already recorded), and adds the cancellations of this worker's
   * unfinished attempts. In one transaction.
   */
  poll(workerId: string, requestId: string | null, commit: () => void): RemoteResult<"worker.poll">;
  report(input: RemoteInput<"worker.report">, commit: () => void): RemoteResult<"worker.report">;

  register(input: RemoteInput<"worker.register">, by: StoredPrincipal, commit: () => void): RemoteResult<"worker.register">;
  /** For `project.status`: the project's workers by worker ID, with the executor of each. */
  workers(projectId: ProjectId): readonly (Omit<ProjectWorker, "ready" | "accountId"> & { readonly accountId: WorkerExecutor })[];
}
