import { randomUUID } from "node:crypto";
import {
  INSTALLATION_MAX_WORKERS, PROJECT_MAX_WORKERS, REMOTE_LIST_LIMIT, WORKER_CONTACT_MS, WORKER_MAX_PROJECTS, type RemoteInput,
} from "@/shared/contracts/remote-operations";
import type { RemoteResult } from "@/shared/contracts/remote-results";
import { REMOTE_VERIFICATION_PROTOCOL, type RemoteAssignment, type RemotePollResult } from "@/shared/contracts/remote-verification";
import type { RemoteConnectionStore } from "./connection-contracts";
import type { RemoteVerificationAttempt, RemoteVerificationRequest, RemoteVerificationStore, RemoteWorkerRegistration } from "./contracts";
import { isTerminalAttempt } from "./remote-verification-attempt-service";
import { RemoteVerificationError } from "./remote-verification-error";

/** One answer of `worker.poll` names at most this many cancelled attempts. */
const MAX_CANCELLATIONS = 100;

export type RemoteBrokerRecords = Omit<RemoteVerificationStore, "updateRemoteVerificationAttempt" | "markRemoteVerificationAttemptsUncertain">;
export type RemoteBrokerConnection = Pick<RemoteConnectionStore,
  "atomic" | "contact" | "pendingRequests" | "projectRequests" | "cancellationAttempts" | "requestCancellation" | "cancellationRequested" | "latestReport">;

export interface RemoteBrokerContext {
  /** Whether the project exists and is not archived. */
  projectActive(projectId: string): boolean;
  /** Workers sign in with agent accounts of their own (account mode); otherwise they act as the installation. */
  workersHaveAccounts: boolean;
  /** Whether the ID is an enabled agent account. */
  agentAccount(accountId: string): boolean;
}

export interface RemoteWorkerSummary { workerId: string; name: string; presetIds: string[]; lastContactAt: string | null; connected: boolean; accountId: string | null }

const refuse = (code: ConstructorParameters<typeof RemoteVerificationError>[0]) => new RemoteVerificationError(code);
const isRegistered = (worker: RemoteWorkerRegistration | null): worker is RemoteWorkerRegistration => worker?.status === "active" && worker.generation > 0;

/**
 * The broker's requests, assignments and registrations. It checks facts, never
 * permissions: who may act is decided by the operation that calls it. A write
 * calls `commit` once, after its checks and before its first change.
 */
export class RemoteVerificationService {
  constructor(
    private readonly records: RemoteBrokerRecords,
    private readonly connection: RemoteBrokerConnection,
    private readonly context: RemoteBrokerContext,
    private readonly now: () => string = () => new Date().toISOString(),
    private readonly id: () => string = randomUUID,
  ) {}

  submit(input: RemoteInput<"remote_verification.submit">, requestedBy: string, commit: () => void): RemoteVerificationRequest {
    if (!this.context.projectActive(input.projectId)) throw refuse("project_archived");
    // One code for a worker that is unknown, withdrawn, or of other projects only: the last would name another project's worker.
    const presetIds = isRegistered(this.records.getRemoteWorker(input.workerId)) ? this.presets(input.workerId, input.projectId) : null;
    if (!presetIds) throw refuse("worker_unavailable");
    if (!presetIds.includes(input.presetId)) throw refuse("preset_unavailable");
    const createdAt = this.now();
    const request: RemoteVerificationRequest = { ...input, id: this.id(), requestedBy, phase: "pending", createdAt, updatedAt: createdAt };
    commit();
    this.records.createRemoteVerificationRequest(request);
    return request;
  }

  /** The request with its latest report. */
  status(requestId: string) {
    const state = this.state(requestId);
    return { ...state, report: state.attempt && this.connection.latestReport(state.attempt.id) };
  }

  /** One page of the project's requests, newest first; `requestedBy` keeps one principal's. No report is read. */
  list({ projectId, workerId, succeeded, cursor }: RemoteInput<"remote_verification.list">, requestedBy: string | undefined) {
    const found = this.connection.projectRequests({ projectId, workerId, succeeded, requestedBy }, cursor ?? null, REMOTE_LIST_LIMIT + 1);
    // One code for a cursor that is unknown, of another project or of another search: it must not tell which.
    if (!found) throw refuse("invalid_cursor");
    const shown = found.slice(0, REMOTE_LIST_LIMIT);
    return { items: shown.map(requestId => this.state(requestId)), nextCursor: found.length > shown.length ? shown.at(-1)! : null };
  }

  private state(requestId: string) {
    const request = this.request(requestId), worker = this.records.getRemoteWorker(request.workerId);
    const attempt = this.records.findRemoteVerificationAttemptForRequest(request.id);
    return {
      request, attempt, cancellationRequested: this.connection.cancellationRequested(request.id), workerLastContactAt: worker?.lastContactAt ?? null,
      executionUncertain: attempt !== null && !isTerminalAttempt(attempt.phase) && (attempt.phase === "uncertain" || !this.connected(worker?.lastContactAt ?? null)),
    };
  }

  /** Keeps the intent even while the worker is offline. A finished request is left as it is. */
  cancel(requestId: string, commit: () => void): Pick<RemoteResult<"remote_verification.cancel">, "phase" | "cancellationRequested"> {
    const request = this.request(requestId);
    commit();
    if (request.phase !== "completed" && request.phase !== "cancelled") this.connection.requestCancellation(request.id, this.now());
    return { phase: this.request(requestId).phase, cancellationRequested: this.connection.cancellationRequested(request.id) };
  }

  requireWorker(workerId: string, executor: string | null): RemoteWorkerRegistration {
    const worker = this.records.getRemoteWorker(workerId);
    if (!isRegistered(worker) || worker.accountId !== executor) throw refuse("worker_not_registered");
    return worker;
  }

  /** Requests that wait for this worker, for a project and a preset it is still registered for. */
  candidates(workerId: string): { requestId: string; projectId: string }[] {
    const worker = this.records.getRemoteWorker(workerId);
    if (!isRegistered(worker)) return [];
    const projects = new Map(this.records.listRemoteWorkerProjects({ workerId }).map(project => [project.projectId, project.presetIds]));
    const active = new Map<string, boolean>();
    const isActive = (projectId: string) => {
      if (!active.has(projectId)) active.set(projectId, this.context.projectActive(projectId));
      return active.get(projectId)!;
    };
    return this.connection.pendingRequests(workerId).flatMap(requestId => {
      const request = this.records.getRemoteVerificationRequest(requestId);
      if (!request || request.workerId !== workerId || request.projectId === null) return [];
      if (!projects.get(request.projectId)?.includes(request.presetId) || !isActive(request.projectId)) return [];
      return this.deliverable(request, worker) ? [{ requestId, projectId: request.projectId }] : [];
    });
  }

  poll(workerId: string, requestId: string | null, commit: () => void): RemotePollResult {
    const worker = this.records.getRemoteWorker(workerId);
    if (!isRegistered(worker)) throw refuse("worker_not_registered");
    commit();
    return this.connection.atomic(() => {
      const at = this.now();
      this.connection.contact(workerId, at);
      const assignment = requestId === null ? null : this.assign(requestId, worker, at);
      // A cancellation of this very assignment goes with it: its attempt may lie outside the page of cancellations.
      const cancelled = assignment && this.connection.cancellationRequested(assignment.requestId) ? [assignment.attemptId] : [];
      const cancellations = [...new Set([...cancelled, ...this.connection.cancellationAttempts(workerId, MAX_CANCELLATIONS - cancelled.length)])];
      return { version: REMOTE_VERIFICATION_PROTOCOL, assignments: assignment ? [assignment] : [], cancellations };
    });
  }

  register({ projectId, workerId, name, presetIds, accountId, replaceExecutor }: RemoteInput<"worker.register">, by: string, commit: () => void): RemoteResult<"worker.register"> {
    const { workersHaveAccounts } = this.context, withdrawal = presetIds.length === 0;
    if (workersHaveAccounts && accountId === undefined) throw refuse("worker_account_required");
    if (!workersHaveAccounts && accountId !== undefined) throw refuse("worker_account_not_supported");
    const executor = accountId ?? null, current = this.records.getRemoteWorker(workerId);
    const registered = isRegistered(current) ? current : null;
    if (withdrawal && !registered) throw refuse("worker_unavailable");
    const differs = registered !== null && registered.accountId !== executor;
    if (differs && replaceExecutor !== true) throw refuse("worker_executor_differs");
    // A project is withdrawn even when it is archived or the worker's account is gone by now.
    if (!withdrawal || differs) {
      if (executor !== null && !this.context.agentAccount(executor)) throw refuse("worker_account_unavailable");
    }
    if (!withdrawal) {
      if (!this.context.projectActive(projectId)) throw refuse("project_archived");
      this.limits(workerId, projectId, registered !== null);
    }
    const at = this.now(), renewed = registered === null || differs;
    const worker: RemoteWorkerRegistration = {
      id: workerId, name, status: "active", accountId: executor,
      ...(renewed ? { generation: (current?.generation ?? 0) + 1, registeredAt: at, registeredBy: by, lastContactAt: null }
        : { generation: registered.generation, registeredAt: registered.registeredAt, registeredBy: registered.registeredBy, lastContactAt: registered.lastContactAt }),
    };
    commit();
    this.records.saveRemoteWorkerRegistration(worker, { workerId, projectId, presetIds: [...presetIds] }, by);
    return { workerId, name, projectId, presetIds: [...presetIds], accountId: executor, generation: worker.generation };
  }

  workers(projectId: string): RemoteWorkerSummary[] {
    return this.records.listRemoteWorkerProjects({ projectId }).flatMap(({ workerId, presetIds }) => {
      const worker = this.records.getRemoteWorker(workerId);
      return isRegistered(worker) && presetIds.length > 0
        ? [{ workerId, name: worker.name, presetIds: [...presetIds], lastContactAt: worker.lastContactAt, connected: this.connected(worker.lastContactAt), accountId: worker.accountId }] : [];
    });
  }

  private request(requestId: string): RemoteVerificationRequest {
    const request = this.records.getRemoteVerificationRequest(requestId);
    if (!request) throw refuse("remote_request_not_found");
    return request;
  }

  private presets(workerId: string, projectId: string): string[] | null {
    return this.records.listRemoteWorkerProjects({ workerId }).find(project => project.projectId === projectId)?.presetIds ?? null;
  }

  private connected(lastContactAt: string | null): boolean {
    return lastContactAt !== null && Date.parse(this.now()) - Date.parse(lastContactAt) <= WORKER_CONTACT_MS;
  }

  /** Not assigned yet, or assigned under this very registration and never confirmed by a report. */
  private deliverable(request: RemoteVerificationRequest, worker: RemoteWorkerRegistration): boolean {
    const attempt = this.records.findRemoteVerificationAttemptForRequest(request.id);
    if (!attempt) return request.phase === "pending";
    return attempt.workerId === worker.id && attempt.workerGeneration === worker.generation && attempt.phase === "assigned";
  }

  private assign(requestId: string, worker: RemoteWorkerRegistration, at: string): RemoteAssignment | null {
    const request = this.records.getRemoteVerificationRequest(requestId);
    if (!request || request.projectId === null || request.workerId !== worker.id || !this.deliverable(request, worker)) return null;
    let attempt = this.records.findRemoteVerificationAttemptForRequest(requestId);
    if (!attempt) {
      const created: RemoteVerificationAttempt = {
        id: this.id(), requestId, workerId: worker.id, workerGeneration: worker.generation, sequence: 1, phase: "assigned", version: 1,
        localRunId: null, executedCommitSha: null, failureKind: null, errorCode: null, acceptedAt: at, lastReportedAt: at, finishedAt: null,
      };
      if (!this.records.createRemoteVerificationAttempt(created)) return null;
      attempt = created;
    }
    return { requestId, attemptId: attempt.id, workerId: worker.id, projectId: request.projectId, presetId: request.presetId, commitSha: request.commitSha };
  }

  private limits(workerId: string, projectId: string, registered: boolean): void {
    // A revoked worker starts again without the projects it had.
    const own = registered ? this.records.listRemoteWorkerProjects({ workerId }) : [];
    if (own.length === 0 && this.records.countRemoteWorkers() >= INSTALLATION_MAX_WORKERS) throw refuse("installation_worker_limit");
    if (own.some(project => project.projectId === projectId)) return;
    if (own.length >= WORKER_MAX_PROJECTS) throw refuse("worker_project_limit");
    if (this.workers(projectId).length >= PROJECT_MAX_WORKERS) throw refuse("project_worker_limit");
  }
}
