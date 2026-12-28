import type { RemoteWorkerReport } from "@/shared/contracts/remote-verification";
import type { RemoteConnectionStore, RemoteRequestSearch } from "../connection-contracts";
import type {
  RemoteVerificationAttempt, RemoteVerificationRequest, RemoteVerificationStore, RemoteWorkerProject, RemoteWorkerRegistration,
} from "../contracts";

const terminal = ["succeeded", "failed", "cancelled"];
/** The window of a search for successes, as `RemoteConnectionStore.projectRequests` states it. */
const successWindow = 200;

/**
 * The broker's records in memory, by the contract of `RemoteVerificationStore`
 * and of the broker's part of `RemoteConnectionStore`. Test support only.
 * `writes` names every change in order, so a test can prove there was none.
 */
export class MemoryRemoteBroker implements RemoteVerificationStore, Pick<RemoteConnectionStore,
  "atomic" | "contact" | "pendingRequests" | "projectRequests" | "cancellationAttempts" | "requestCancellation" | "cancellationRequested" | "report" | "latestReport" | "saveReport"> {
  state = {
    workers: {} as Record<string, RemoteWorkerRegistration>, projects: [] as RemoteWorkerProject[],
    requests: [] as RemoteVerificationRequest[], attempts: [] as RemoteVerificationAttempt[],
    cancellations: [] as string[], reports: [] as RemoteWorkerReport[],
  };
  writes: string[] = [];
  #write(name: string) { this.writes.push(name); }

  atomic<T>(operation: () => T): T {
    const before = structuredClone(this.state), writes = [...this.writes];
    try { return operation(); } catch (error) { this.state = before; this.writes = writes; throw error; }
  }
  getRemoteWorker(id: string) { return structuredClone(this.state.workers[id] ?? null); }
  countRemoteWorkers() {
    return Object.values(this.state.workers).filter(worker => worker.status === "active" && worker.generation > 0
      && this.state.projects.some(project => project.workerId === worker.id)).length;
  }
  listRemoteWorkerProjects(by: { workerId: string } | { projectId: string }) {
    return structuredClone(this.state.projects.filter(project => "workerId" in by ? project.workerId === by.workerId : project.projectId === by.projectId)
      .sort((left, right) => left.workerId < right.workerId ? -1 : 1));
  }
  saveRemoteWorkerRegistration(worker: RemoteWorkerRegistration, project: RemoteWorkerProject) {
    this.#write("registration");
    const previous = this.state.workers[worker.id];
    this.state.workers[worker.id] = structuredClone(worker);
    const returning = previous?.status === "revoked";
    this.state.projects = this.state.projects.filter(each => each.workerId !== project.workerId || (!returning && each.projectId !== project.projectId));
    if (project.presetIds.length > 0) this.state.projects.push(structuredClone(project));
    if (!previous || previous.generation === worker.generation) return;
    for (const attempt of this.state.attempts) {
      if (attempt.workerId !== worker.id || attempt.workerGeneration === worker.generation || terminal.includes(attempt.phase)) continue;
      Object.assign(attempt, { phase: "uncertain", version: attempt.version + 1 });
      this.state.requests.find(request => request.id === attempt.requestId)!.phase = "completed";
    }
  }
  getRemoteVerificationRequest(id: string) { return structuredClone(this.state.requests.find(request => request.id === id) ?? null); }
  createRemoteVerificationRequest(request: RemoteVerificationRequest) { this.#write("request"); this.state.requests.push(structuredClone(request)); }
  getRemoteVerificationAttempt(id: string) { return structuredClone(this.state.attempts.find(attempt => attempt.id === id) ?? null); }
  findRemoteVerificationAttemptForRequest(requestId: string) { return structuredClone(this.state.attempts.find(attempt => attempt.requestId === requestId) ?? null); }
  createRemoteVerificationAttempt(attempt: RemoteVerificationAttempt) {
    const request = this.state.requests.find(each => each.id === attempt.requestId);
    if (request?.phase !== "pending" || this.findRemoteVerificationAttemptForRequest(attempt.requestId)) return false;
    this.#write("attempt");
    request.phase = "assigned";
    this.state.attempts.push(structuredClone(attempt));
    return true;
  }
  updateRemoteVerificationAttempt(attempt: RemoteVerificationAttempt, expectedVersion: number, requestPhase: RemoteVerificationRequest["phase"]) {
    const index = this.state.attempts.findIndex(each => each.id === attempt.id);
    if (this.state.attempts[index]?.version !== expectedVersion) return false;
    this.#write("attempt");
    this.state.attempts[index] = structuredClone(attempt);
    this.state.requests.find(request => request.id === attempt.requestId)!.phase = requestPhase;
    return true;
  }
  markRemoteVerificationAttemptsUncertain() {
    const running = this.state.attempts.filter(attempt => ["preparing", "running"].includes(attempt.phase) || (attempt.phase === "assigned" && attempt.workerGeneration === null));
    for (const attempt of running) Object.assign(attempt, { phase: "uncertain", version: attempt.version + 1 });
    return running.length;
  }
  contact(workerId: string, at: string) { this.#write("contact"); this.state.workers[workerId]!.lastContactAt = at; }
  pendingRequests(workerId: string) {
    return this.state.requests.filter(request => request.workerId === workerId && (request.phase === "pending"
      || this.findRemoteVerificationAttemptForRequest(request.id)?.phase === "assigned")).map(request => request.id);
  }
  projectRequests({ projectId, requestedBy, workerId, succeeded }: RemoteRequestSearch, cursor: string | null, limit: number) {
    const history = this.state.requests.filter(request => request.projectId === projectId
      && (requestedBy === undefined || request.requestedBy === requestedBy) && (workerId === undefined || request.workerId === workerId))
      .sort((left, right) => left.createdAt === right.createdAt ? left.id < right.id ? 1 : -1 : left.createdAt < right.createdAt ? 1 : -1);
    const selected = (request: RemoteVerificationRequest) => {
      if (!succeeded) return true;
      const attempt = this.findRemoteVerificationAttemptForRequest(request.id), worker = this.state.workers[request.workerId];
      return request.phase === "completed" && attempt?.phase === "succeeded" && worker?.status === "active" && attempt.workerGeneration === worker.generation;
    };
    const anchor = history.findIndex(request => request.id === cursor);
    if (cursor !== null && (anchor < 0 || !selected(history[anchor]!))) return null;
    // The window counts requests before their success is told; without a cursor `anchor` is -1.
    const next = history.slice(anchor + 1);
    return (succeeded ? next.slice(0, successWindow).filter(selected) : next).slice(0, limit).map(request => request.id);
  }
  cancellationAttempts(workerId: string, limit = 100) {
    return this.state.attempts.filter(attempt => attempt.workerId === workerId && !terminal.includes(attempt.phase)
      && this.state.cancellations.includes(attempt.requestId)).slice(0, limit).map(attempt => attempt.id);
  }
  requestCancellation(requestId: string) {
    this.#write("cancellation");
    if (!this.state.cancellations.includes(requestId)) this.state.cancellations.push(requestId);
    const request = this.state.requests.find(each => each.id === requestId)!;
    if (request.phase === "pending") request.phase = "cancelled";
  }
  cancellationRequested(requestId: string) { return this.state.cancellations.includes(requestId); }
  report(attemptId: string, sequence: number) { return structuredClone(this.state.reports.find(report => report.attemptId === attemptId && report.sequence === sequence) ?? null); }
  latestReport(attemptId: string) { return structuredClone(this.state.reports.filter(report => report.attemptId === attemptId).at(-1) ?? null); }
  saveReport(report: RemoteWorkerReport) { this.#write("report"); this.state.reports.push(structuredClone(report)); }
}
