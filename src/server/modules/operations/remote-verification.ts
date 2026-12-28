import type { ProjectId } from "@/shared/contracts/operations";
import { parseRemoteInput, REMOTE_INVALID_INPUT, type RemoteInput, type RemoteOperationId } from "@/shared/contracts/remote-operations";
import { decodeRemoteResult, type RemoteResult } from "@/shared/contracts/remote-results";
import { isFullAuthority, type CurrentAuthority } from "./authentication-context";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, MutationOperation, ReadOperation } from "./operation";
import type { RemoteOperationPorts, WorkerExecutor } from "./remote-ports";
import {
  allOf, authenticated, installation, onProject, requestSubmitter, workerAssignment, type OperationRequirement, type ResolvedResources, type ResourceRef,
  type StoredPrincipal,
} from "./requirements";
import { resolveAll, sameRelation } from "./resolver";
import { synchronous } from "./synchronous";

type Result<N extends RemoteOperationId> = RemoteResult<N>;
type Read<N extends RemoteOperationId> = ReadOperation<RemoteInput<N>, Result<N>, Result<N>>;
type Mutation<N extends RemoteOperationId> = MutationOperation<RemoteInput<N>, Result<N>, Result<N>>;

export interface RemoteOperations {
  readonly "remote_verification.submit": Mutation<"remote_verification.submit">;
  readonly "remote_verification.get": Read<"remote_verification.get">;
  readonly "remote_verification.get_logs": Read<"remote_verification.get_logs">;
  readonly "remote_verification.list": Read<"remote_verification.list">;
  readonly "remote_verification.cancel": Mutation<"remote_verification.cancel">;
  readonly "worker.poll": Mutation<"worker.poll">;
  readonly "worker.report": Mutation<"worker.report">;
  readonly "worker.register": Mutation<"worker.register">;
}

/** People and their agents. */
const forCallers = Object.freeze(["worker", "offline"] as const);
/** The machine protocol, on the worker listener alone. */
const forWorkers = Object.freeze(["api", "mcp", "unix", "offline"] as const);
const RUN: OperationRequirement = Object.freeze({ require: onProject("tests:run", "request") });
const EXECUTE: OperationRequirement = Object.freeze({ require: onProject("worker:execute", "request") });
const invalidResult = () => new OperationError("internal", "invalid_remote_result");
const unavailable = (): never => { throw new OperationError("unavailable", "remote_verification_unavailable"); };

function parse<N extends RemoteOperationId>(id: N) {
  return (raw: unknown): RemoteInput<N> => {
    try { return parseRemoteInput(id, raw); } catch { throw new OperationError("invalid_request", REMOTE_INVALID_INPUT); }
  };
}

/** Decoded on every release, replays included. An adapter's result never reaches an error. */
function checked<N extends RemoteOperationId>(id: N, raw: unknown): Result<N> {
  const value = synchronous(raw, "remote_verification_not_synchronous");
  try { return decodeRemoteResult(id, value); } catch { throw invalidResult(); }
}

/** Who the caller executes as. A human never does. */
function executorOf({ actor }: CurrentAuthority): WorkerExecutor {
  if (actor.kind === "agent") return actor.accountId;
  if (isFullAuthority(actor)) return null;
  throw new OperationError("forbidden", "worker_not_registered");
}

/**
 * D3-12, dispositions 3.12 and 4.6: a pushed commit is verified on another
 * machine. Whoever submits a request and whichever machine executes it are
 * two principals; each is decided on for itself, on its current grants, and
 * neither borrows the other's.
 */
export function createRemoteOperations(configured: RemoteOperationPorts | undefined): RemoteOperations {
  const ports = () => configured ?? unavailable();
  const request = ({ requestId }: { requestId: string }): Record<string, ResourceRef> => ({ request: { kind: "remote_request", id: requestId } });
  const project = ({ projectId }: { projectId: string }): Record<string, ResourceRef> => ({ project: { kind: "project", id: projectId } });

  const submit: Mutation<"remote_verification.submit"> = {
    id: "remote_verification.submit", kind: "mutation", excludedListeners: forCallers, retain: true, parse: parse("remote_verification.submit"),
    resources: project, requirement: { require: onProject("tests:run", "project") },
    publicKeys: ["requestId", "projectId", "workerId", "commitSha", "presetId", "phase", "createdAt"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        const value = checked("remote_verification.submit", ports().submit(input, durablePrincipal(scope.authority), scope.commit));
        if (value.projectId !== input.projectId || value.workerId !== input.workerId || value.commitSha !== input.commitSha || value.presetId !== input.presetId) throw invalidResult();
        return value;
      },
    },
    project: value => checked("remote_verification.submit", value),
  };
  const get: Read<"remote_verification.get"> = {
    id: "remote_verification.get", kind: "read", excludedListeners: forCallers, parse: parse("remote_verification.get"),
    resources: request, requirement: RUN,
    publicKeys: ["requestId", "projectId", "workerId", "commitSha", "presetId", "phase", "createdAt", "updatedAt", "own", "cancellationRequested",
      "executionUncertain", "workerLastContactAt", "attempt", "report"],
    read(input, scope) {
      const own = sameRelation(scope.resources.request.relation, { kind: "remote_request", submitter: durablePrincipal(scope.authority) });
      const value = checked("remote_verification.get", { ...synchronous(ports().get(input.requestId), "remote_verification_not_synchronous"), own });
      if (value.requestId !== input.requestId || value.projectId !== scope.resources.request.projectId) throw invalidResult();
      return value;
    },
    project: value => checked("remote_verification.get", value),
  };
  const getLogs: Read<"remote_verification.get_logs"> = {
    id: "remote_verification.get_logs", kind: "read", excludedListeners: forCallers, parse: parse("remote_verification.get_logs"),
    resources: request, requirement: RUN, publicKeys: ["requestId", "attemptId", "sequence", "logs"],
    read(input) {
      const value = checked("remote_verification.get_logs", ports().logs(input.requestId));
      if (value.requestId !== input.requestId) throw invalidResult();
      return value;
    },
    project: value => checked("remote_verification.get_logs", value),
  };
  const list: Read<"remote_verification.list"> = {
    id: "remote_verification.list", kind: "read", excludedListeners: forCallers, parse: parse("remote_verification.list"),
    resources: project, requirement: { require: onProject("tests:run", "project") }, publicKeys: ["items", "nextCursor"],
    read(input, scope) {
      const caller = durablePrincipal(scope.authority), mine = { kind: "remote_request", submitter: caller } as const;
      const page = synchronous(ports().list(input, caller), "remote_verification_not_synchronous");
      let rows: unknown;
      try {
        rows = { items: page.items.map(({ submitter, request }) => ({ ...request, own: sameRelation({ kind: "remote_request", submitter }, mine) })), nextCursor: page.nextCursor };
      } catch { throw invalidResult(); }
      const value = checked("remote_verification.list", rows), { items, nextCursor } = value;
      // The page must be what was asked for: a row of another project, principal or worker would otherwise be released.
      const asked = items.every((item, index) => {
        const previous = items[index - 1];
        return item.projectId === input.projectId && (!input.mine || item.own) && (input.workerId === undefined || item.workerId === input.workerId)
          && (!input.succeeded || item.phase === "completed" && item.attempt?.phase === "succeeded")
          && (!previous || previous.createdAt > item.createdAt || previous.createdAt === item.createdAt && previous.requestId > item.requestId);
      });
      if (!asked || nextCursor !== null && nextCursor !== items.at(-1)?.requestId) throw invalidResult();
      return value;
    },
    project: value => checked("remote_verification.list", value),
  };
  const cancel: Mutation<"remote_verification.cancel"> = {
    id: "remote_verification.cancel", kind: "mutation", excludedListeners: forCallers, retain: true, parse: parse("remote_verification.cancel"),
    resources: request, requirement: { require: allOf(onProject("tests:run", "request"), requestSubmitter("request")) },
    publicKeys: ["requestId", "phase", "cancellationRequested"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        const value = checked("remote_verification.cancel", ports().cancel(input.requestId, scope.commit));
        if (value.requestId !== input.requestId) throw invalidResult();
        return value;
      },
    },
    project: value => checked("remote_verification.cancel", value),
  };

  /**
   * The first request whose project lets this executor work and still lets its
   * submitter ask for it. The page of candidates is what bounds a poll: it is
   * examined to its end, because the next poll gets another page and a request
   * left out here would be left out every time this one comes round.
   */
  function assignable(workerId: string, scope: AdmittedCommitScope): string | null {
    const executor = durablePrincipal(scope.authority), decisions = new Map<string, boolean>();
    /** Both requirements ask about the project alone, so one decision holds for all of a principal's requests there. */
    const may = (principal: StoredPrincipal, requirement: OperationRequirement, projectId: string, resources: ResolvedResources) => {
      const key = JSON.stringify([requirement === EXECUTE, principal, projectId]);
      let allowed = decisions.get(key);
      if (allowed === undefined) decisions.set(key, allowed = scope.authorizePrincipal(principal, requirement, resources).allowed);
      return allowed;
    };
    for (const candidate of synchronous(ports().candidates(workerId), "remote_verification_not_synchronous")) {
      const resources = resolveAll(scope.resolver, request(candidate), { now: scope.now }), { projectId, relation } = resources.request;
      if (projectId === null || projectId !== candidate.projectId || relation?.kind !== "remote_request") throw invalidResult();
      if (may(executor, EXECUTE, projectId, resources) && may(relation.submitter, RUN, projectId, resources)) return candidate.requestId;
    }
    return null;
  }
  const poll: Mutation<"worker.poll"> = {
    id: "worker.poll", kind: "mutation", excludedListeners: forWorkers, parse: parse("worker.poll"),
    resources: () => ({}), requirement: { require: authenticated() }, publicKeys: ["version", "assignments", "cancellations"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run({ workerId }, scope: AdmittedCommitScope) {
        ports().requireWorker(workerId, executorOf(scope.authority));
        const requestId = assignable(workerId, scope);
        const value = checked("worker.poll", ports().poll(workerId, requestId, scope.commit));
        if (value.assignments.some(assignment => assignment.workerId !== workerId || assignment.requestId !== requestId)) throw invalidResult();
        return value;
      },
    },
    project(value, release) {
      const { version, assignments, cancellations } = checked("worker.poll", value);
      return { version, assignments: assignments.filter(assignment => release.can("worker:execute", assignment.projectId as ProjectId)), cancellations };
    },
  };
  const report: Mutation<"worker.report"> = {
    id: "worker.report", kind: "mutation", excludedListeners: forWorkers, parse: parse("worker.report"),
    resources: input => ({ attempt: { kind: "worker_attempt", id: input.report.attemptId } }),
    requirement: { require: allOf(onProject("worker:execute", "attempt"), workerAssignment("attempt")) }, publicKeys: ["version", "acceptedSequence"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        const value = checked("worker.report", ports().report(input, scope.commit));
        if (value.acceptedSequence !== input.report.sequence) throw invalidResult();
        return value;
      },
    },
    project: value => checked("worker.report", value),
  };
  const register: Mutation<"worker.register"> = {
    id: "worker.register", kind: "mutation", excludedListeners: forCallers, retain: true, parse: parse("worker.register"),
    resources: project, requirement: { require: installation("workers:manage"), agents: false, freshLogin: true },
    publicKeys: ["workerId", "name", "projectId", "presetIds", "accountId", "generation"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        const value = checked("worker.register", ports().register(input, durablePrincipal(scope.authority), scope.commit));
        if (value.workerId !== input.workerId || value.projectId !== input.projectId || value.accountId !== (input.accountId ?? null)) throw invalidResult();
        return value;
      },
    },
    project: value => checked("worker.register", value),
  };

  return Object.freeze({
    "remote_verification.submit": Object.freeze(submit),
    "remote_verification.get": Object.freeze(get),
    "remote_verification.get_logs": Object.freeze(getLogs),
    "remote_verification.list": Object.freeze(list),
    "remote_verification.cancel": Object.freeze(cancel),
    "worker.poll": Object.freeze(poll),
    "worker.report": Object.freeze(report),
    "worker.register": Object.freeze(register),
  });
}
