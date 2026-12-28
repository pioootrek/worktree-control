import { randomUUID } from "node:crypto";
import type { AccountId, ErrorCategory, ProjectId } from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { REMOTE_VERIFICATION_PROTOCOL } from "@/shared/contracts/remote-verification";
import { databaseFailure } from "../database-admission";
import { INSTALLATION_PRINCIPAL_ID } from "../modules/authentication";
import { OperationError, type RemoteOperationPorts, type StoredPrincipal } from "../modules/operations";
import {
  RemoteVerificationAttemptService, RemoteVerificationError, RemoteVerificationService,
  type RemoteConnectionStore, type RemoteVerificationErrorCode, type RemoteVerificationStore,
} from "../modules/remote-verification";
import type { SqliteStateStore } from "../sqlite-store";

/** The broker's storage, on the controller's one connection. */
export interface RemoteVerificationStorage { records: RemoteVerificationStore; connection: RemoteConnectionStore }

const CATEGORY = {
  remote_request_not_found: "not_found", remote_request_unmapped: "conflict", invalid_cursor: "invalid_request",
  project_archived: "conflict", worker_unavailable: "conflict", preset_unavailable: "conflict",
  worker_not_registered: "forbidden", not_assigned: "forbidden",
  stale_report: "conflict", report_conflict: "conflict", invalid_evidence: "conflict", invalid_transition: "conflict",
  cleanup_unconfirmed: "conflict", cancellation_not_requested: "conflict",
  worker_account_required: "invalid_request", worker_account_not_supported: "invalid_request", worker_account_unavailable: "conflict", worker_executor_differs: "conflict",
  worker_project_limit: "conflict", project_worker_limit: "conflict", installation_worker_limit: "conflict",
} as const satisfies Record<RemoteVerificationErrorCode, ErrorCategory>;

/** Only fixed codes leave the broker. */
function answered<T>(action: () => T): T {
  try { return action(); } catch (error) {
    if (error instanceof RemoteVerificationError) throw new OperationError(CATEGORY[error.code], error.code);
    if (error instanceof OperationError || databaseFailure(error)) throw error;
    throw new OperationError("internal", "remote_verification_failed");
  }
}

/** What `get` and `list` release of a request alike. */
function released({ request, attempt, cancellationRequested, executionUncertain }: Omit<ReturnType<RemoteVerificationService["status"]>, "report" | "workerLastContactAt">) {
  // The contract names a request's project; only its output and its cancellation remain for a request without one.
  if (request.projectId === null) throw new RemoteVerificationError("remote_request_unmapped");
  const { id: requestId, projectId, workerId, commitSha, presetId, phase, createdAt, updatedAt } = request;
  return {
    requestId, projectId, workerId, commitSha, presetId, phase, createdAt, updatedAt, cancellationRequested, executionUncertain,
    attempt: attempt && {
      attemptId: attempt.id, phase: attempt.phase, executedCommitSha: attempt.executedCommitSha, failureKind: attempt.failureKind, errorCode: attempt.errorCode,
      acceptedAt: attempt.acceptedAt, lastReportedAt: attempt.lastReportedAt, finishedAt: attempt.finishedAt,
    },
  };
}

/** The principal ID a request and a registration keep, and the principal it stands for. */
const principalIdOf = (principal: StoredPrincipal): string => principal.kind === "account" ? principal.accountId
  : principal.kind === "operator" ? OPERATOR_PRINCIPAL_ID : INSTALLATION_PRINCIPAL_ID;
const principalOf = (id: string): StoredPrincipal => id === INSTALLATION_PRINCIPAL_ID ? { kind: "installation" }
  : id === OPERATOR_PRINCIPAL_ID ? { kind: "operator" } : { kind: "account", accountId: id as AccountId };

export interface RemoteVerificationPortOptions {
  /** Read on the first use: a composition without remote verification touches none of it. */
  storage(): RemoteVerificationStorage;
  store: Pick<SqliteStateStore, "projectDirectoryReader" | "accountAdministration">;
  mode: string;
  now(): number;
  id?(): string;
}

/** The ports of the remote verification (D3-12). They need no worker listener: a request waits until a worker asks. */
export function remoteVerificationPorts({ storage, store, mode, now, id = randomUUID }: RemoteVerificationPortOptions): RemoteOperationPorts {
  const instant = () => new Date(now()).toISOString();
  const workersHaveAccounts = mode === "better-auth";
  let opened: { records: RemoteVerificationStore; connection: RemoteConnectionStore; broker: RemoteVerificationService; attempts: RemoteVerificationAttemptService } | undefined;
  const open = () => {
    if (opened) return opened;
    const { records, connection } = storage();
    return opened = {
      records, connection, attempts: new RemoteVerificationAttemptService(records, connection, instant),
      broker: new RemoteVerificationService(records, connection, {
        workersHaveAccounts,
        projectActive: projectId => store.projectDirectoryReader().project(projectId as ProjectId)?.status === "active",
        agentAccount(accountId) {
          const row = store.accountAdministration().principal(accountId);
          return row?.kind === "agent" && row.status === "active";
        },
      }, instant, id),
    };
  };
  const broker = () => open().broker;

  return {
    resolveRequest(requestId) {
      const request = open().records.getRemoteVerificationRequest(requestId);
      return request && { projectId: request.projectId, submitter: principalOf(request.requestedBy) };
    },
    resolveAttempt(attemptId) {
      const { records } = open(), attempt = records.getRemoteVerificationAttempt(attemptId);
      const request = attempt && records.getRemoteVerificationRequest(attempt.requestId), worker = attempt && records.getRemoteWorker(attempt.workerId);
      if (!attempt || !request || !worker) return null;
      const current = worker.status === "active" && worker.generation > 0 && worker.generation === attempt.workerGeneration;
      return { projectId: request.projectId, version: worker.generation, assignee: current ? { accountId: worker.accountId as AccountId | null } : null };
    },
    submit: (input, submitter, commit) => answered(() => {
      const { id: requestId, projectId, workerId, commitSha, presetId, phase, createdAt } = broker().submit(input, principalIdOf(submitter), commit);
      return { requestId, projectId: projectId!, workerId, commitSha, presetId, phase, createdAt };
    }),
    get: requestId => answered(() => {
      const status = broker().status(requestId), { report, workerLastContactAt } = status;
      const withoutLogs = () => { const { logs: _logs, ...rest } = report!; void _logs; return rest; };
      return { ...released(status), workerLastContactAt, report: report && withoutLogs() };
    }),
    list: (input, caller) => answered(() => {
      const { items, nextCursor } = broker().list(input, input.mine ? principalIdOf(caller) : undefined);
      return { items: items.map(item => ({ submitter: principalOf(item.request.requestedBy), request: released(item) })), nextCursor };
    }),
    logs: requestId => answered(() => {
      const { attempt, report } = broker().status(requestId);
      // A worker of an earlier release could cut a line inside a surrogate pair. Its stored report stays as it is.
      const logs = (report?.logs ?? []).map(line => Buffer.from(line, "utf8").toString("utf8"));
      return { requestId, attemptId: attempt?.id ?? null, sequence: report?.sequence ?? null, logs };
    }),
    cancel: (requestId, commit) => answered(() => ({ requestId, ...broker().cancel(requestId, commit) })),
    requireWorker: (workerId, executor) => answered(() => { broker().requireWorker(workerId, executor); }),
    candidates: workerId => answered(() => broker().candidates(workerId).map(candidate => ({ requestId: candidate.requestId, projectId: candidate.projectId as ProjectId }))),
    poll: (workerId, requestId, commit) => answered(() => broker().poll(workerId, requestId, commit)),
    report: (input, commit) => answered(() => ({ version: REMOTE_VERIFICATION_PROTOCOL, ...open().attempts.report(input.workerId, input.report, commit) })),
    register: (input, by, commit) => answered(() => broker().register(input, principalIdOf(by), commit)),
    workers: projectId => answered(() => broker().workers(projectId).map(worker => ({ ...worker, accountId: worker.accountId as AccountId | null }))),
  };
}
