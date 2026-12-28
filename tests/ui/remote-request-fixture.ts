import { parseRemoteInput, REMOTE_LIST_LIMIT, type RemoteInput } from "../../src/shared/contracts/remote-operations";
import { decodeRemoteResult, type RemoteRequestItem } from "../../src/shared/contracts/remote-results";
import { systemRefusal, type RetainedAnswers, type SystemAnswer, type SystemOutcome } from "./system-fixture";

/**
 * The fixture's remote requests, one decision for both dashboards' fixtures, made as the controller does: whoever holds
 * `tests:run` in a project sees every request of it, newest first, 20 at a time; only its submitter or a manager of the
 * workers may cancel one. No machine takes or ends a request by itself: a test changes `stored`.
 */

/** How many of the next requests a search for successes looks at, as the controller does. */
const SUCCESS_WINDOW = 200;

const REQUEST_OPERATIONS = ["remote_verification.list", "remote_verification.get", "remote_verification.cancel"] as const;
export type RequestOperation = (typeof REQUEST_OPERATIONS)[number];
export const isRequestOperation = (operation: string): operation is RequestOperation => (REQUEST_OPERATIONS as readonly string[]).includes(operation);

export interface RequestCall {
  operation: RequestOperation;
  body: unknown;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  coordination: string | null;
}

export interface StoredRequest extends Omit<RemoteRequestItem, "own"> {
  /** Who submitted it; null is the installation. No answer names it. */
  submitter: string | null;
  /** The registration of the worker that the attempt belongs to. */
  generation: number;
}

/** What the rest of the fixture says about the caller and the workers. */
export interface RequestStore {
  /** The caller's account; null is the installation. */
  principal: string | null;
  manages: boolean;
  /** Whether the caller may run tests in the project; null for one it cannot see. */
  runs(projectId: string): boolean | null;
  /** The worker as it is registered now; null for one that is not known any more. */
  worker(workerId: string): { generation: number; lastContactAt: string | null } | null;
}

export interface FixtureRequests {
  calls: RequestCall[];
  stored: StoredRequest[];
  /** Replaces the decision for one admitted call; null leaves it to the store. It may wait first. */
  override: ((call: RequestCall) => SystemOutcome | null | Promise<SystemOutcome | null>) | null;
}

export const createRequests = (): FixtureRequests => ({ calls: [], stored: [], override: null });

type Attempt = NonNullable<RemoteRequestItem["attempt"]>;
/** The latest attempt of a request. */
export const storedAttempt = (phase: Attempt["phase"], change: Partial<Attempt> = {}): Attempt => {
  const at = change.acceptedAt ?? new Date(Date.now() - 60_000).toISOString();
  return {
    attemptId: `attempt-${phase}`, phase, executedCommitSha: null, failureKind: null, errorCode: null, acceptedAt: at, lastReportedAt: at,
    finishedAt: phase === "succeeded" || phase === "failed" || phase === "cancelled" ? at : null, ...change,
  };
};

/** A full commit ID that says which request it belongs to. */
export const requestCommit = (index: number) => (index + 0xa000).toString(16).padStart(40, "c0de");

/** One request of a project that waits for its worker, submitted by the installation a minute ago unless `change` says otherwise. */
export const storedRequest = (requestId: string, projectId: string, change: Partial<StoredRequest> = {}): StoredRequest => {
  const createdAt = change.createdAt ?? new Date(Date.now() - 60_000).toISOString();
  return {
    requestId, projectId, workerId: "rack", commitSha: requestCommit(0), presetId: "node:test", phase: "pending", createdAt, updatedAt: createdAt,
    cancellationRequested: false, executionUncertain: false, attempt: null, submitter: null, generation: 1, ...structuredClone(change),
  };
};

/** Newest first; of two of the same moment the greater ID comes first. */
const newestFirst = (a: StoredRequest, b: StoredRequest) => (a.createdAt === b.createdAt ? (a.requestId < b.requestId ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1);

const released = ({ submitter, generation: _generation, ...item }: StoredRequest, { principal }: RequestStore): RemoteRequestItem => {
  void _generation;
  return { ...item, own: submitter === principal };
};

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const notFound = () => systemRefusal("not_found", 404, "resource_not_found", null);

export async function answerRequests(state: FixtureRequests, call: RequestCall, refused: SystemAnswer | null, store: () => RequestStore, retained: RetainedAnswers, errors: string[]): Promise<SystemAnswer | "abort"> {
  const { operation, body, idempotencyKey: key } = call;
  const writes = operation === "remote_verification.cancel";
  if (refused) {
    const error = (refused.json as { error?: object }).error;
    return refused.status === 401 || !error || !writes ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } };
  }
  let input: RemoteInput<RequestOperation>;
  try {
    if (writes ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null) throw new Error("key");
    input = parseRemoteInput(operation, body);
  } catch {
    errors.push(`Remote request ${operation} outside the contract ${JSON.stringify(body).slice(0, 512)}`);
    return systemRefusal("invalid_request", 400, "invalid_remote_input", writes ? "not_started" : null);
  }
  // Decided when the request arrives; the answer below may come much later.
  const admission = authorize(state, operation, input, store());
  if (admission) return admission;
  const fingerprint = JSON.stringify(body);
  if (writes) {
    const earlier = retained.get(key!);
    if (earlier) return earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : systemRefusal("conflict", 409, "idempotency_conflict");
  }
  const decide = (): SystemAnswer => {
    const answer = decideRequest(state, operation, input, store());
    if (answer.status !== 200) return answer;
    decodeRemoteResult(operation, answer.json);
    const copy = structuredClone(answer);
    if (writes) retained.set(key!, { operation, body: fingerprint, answer: copy });
    return copy;
  };
  const outcome = (await state.override?.(call)) ?? null;
  if (outcome === null) return decide();
  if (outcome === "abort" || !("commit" in outcome)) return outcome;
  decide();
  return outcome.deliver;
}

function authorize({ stored }: FixtureRequests, operation: RequestOperation, input: RemoteInput<RequestOperation>, store: RequestStore): SystemAnswer | null {
  const effect = operation === "remote_verification.cancel" ? "not_started" : null;
  const request = "requestId" in input ? stored.find(({ requestId }) => requestId === input.requestId) : null;
  const runs = request === undefined ? null : store.runs(request === null ? (input as RemoteInput<"remote_verification.list">).projectId : request.projectId);
  if (runs === null) return effect === null ? notFound() : systemRefusal("not_found", 404, "resource_not_found");
  if (!runs) return systemRefusal("forbidden", 403, "permission_denied", effect);
  if (operation === "remote_verification.cancel" && request!.submitter !== store.principal && !store.manages) return systemRefusal("forbidden", 403, "not_submitter");
  return null;
}

function decideRequest(state: FixtureRequests, operation: RequestOperation, input: RemoteInput<RequestOperation>, store: RequestStore): SystemAnswer {
  if (operation === "remote_verification.list") {
    const { projectId, mine, workerId, succeeded, cursor } = input as RemoteInput<"remote_verification.list">;
    const candidates = state.stored.filter(request => request.projectId === projectId && (mine !== true || request.submitter === store.principal)
      && (workerId === undefined || request.workerId === workerId)).sort(newestFirst);
    const selected = (request: StoredRequest) => succeeded !== true
      || (request.phase === "completed" && request.attempt?.phase === "succeeded" && request.generation === store.worker(request.workerId)?.generation);
    const anchor = cursor === undefined ? -1 : candidates.findIndex(request => request.requestId === cursor && selected(request));
    if (cursor !== undefined && anchor === -1) return systemRefusal("invalid_request", 400, "invalid_cursor", null);
    // The window counts requests before their success is told; the history has none.
    const next = candidates.slice(anchor + 1), rest = succeeded === true ? next.slice(0, SUCCESS_WINDOW).filter(selected) : next, page = rest.slice(0, REMOTE_LIST_LIMIT);
    return { status: 200, json: { items: page.map(request => released(request, store)), nextCursor: rest.length > page.length ? page.at(-1)!.requestId : null } };
  }
  const { requestId } = input as RemoteInput<"remote_verification.get">;
  const request = state.stored.find(entry => entry.requestId === requestId)!;
  if (operation === "remote_verification.get") return { status: 200, json: { ...released(request, store), workerLastContactAt: store.worker(request.workerId)?.lastContactAt ?? null, report: null } };
  // A request nobody took ends at once; an attempt ends when its worker says so. One that has ended stays as it is.
  if (request.phase === "pending" || request.phase === "assigned") {
    request.cancellationRequested = true;
    if (request.phase === "pending") Object.assign(request, { phase: "cancelled", updatedAt: new Date().toISOString() });
  }
  return { status: 200, json: { requestId, phase: request.phase, cancellationRequested: request.cancellationRequested } };
}
