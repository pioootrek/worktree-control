import {
  INSTALLATION_MAX_WORKERS, parseRemoteInput, PROJECT_MAX_WORKERS, WORKER_CONTACT_MS, WORKER_MAX_PROJECTS, type RemoteInput,
} from "../../src/shared/contracts/remote-operations";
import { decodeRemoteResult, projectWorkerSchema, type ProjectWorker } from "../../src/shared/contracts/remote-results";
import { systemRefusal, type RetainedAnswers, type SystemAnswer, type SystemOutcome } from "./system-fixture";

/**
 * The fixture's workers (D3-12), one decision for both dashboards' fixtures, made as the controller does: a worker is
 * registered once for the installation and serves up to 16 projects; `project.status` names those of a project with
 * `tests:run` and their account only with `workers:manage`; `worker.register` wants that permission, a fresh login and a
 * confirmation before it gives a worker another executor. No machine reports by itself: a test calls `contact`.
 */

export interface WorkerCall {
  body: unknown;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  coordination: string | null;
}

export interface StoredWorker {
  workerId: string;
  name: string;
  /** Whom it acts as; null is the installation. */
  accountId: string | null;
  generation: number;
  lastContactAt: string | null;
  /** The presets it runs, by project. */
  projects: Record<string, string[]>;
}

/** What the rest of the fixture says about the caller, the projects and the accounts. */
export interface WorkerStore {
  mode: "open" | "token" | "account";
  manages: boolean;
  freshLogin: boolean;
  /** The project's status; null for one the caller cannot see. */
  status(projectId: string): "active" | "archived" | null;
  /** The projects in which an active agent account has the executor role; null for any other account. */
  executes(accountId: string): readonly string[] | null;
}

export interface FixtureWorkers {
  calls: WorkerCall[];
  stored: StoredWorker[];
  /** The moment `connected` is judged at; the test's own clock when it has one. */
  now: () => number;
  /** Replaces the decision for one admitted registration; null leaves it to the store. It may wait first. */
  override: ((call: WorkerCall) => SystemOutcome | null | Promise<SystemOutcome | null>) | null;
}

export const createWorkers = (): FixtureWorkers => ({ calls: [], stored: [], now: () => Date.now(), override: null });

/** One worker of a project, reporting a moment ago unless `change` says otherwise, which stays as it is when the store changes. */
export const storedWorker = (workerId: string, projectId: string, change: Partial<StoredWorker> = {}): StoredWorker =>
  ({ workerId, name: workerId, accountId: null, generation: 1, lastContactAt: new Date().toISOString(), projects: { [projectId]: ["node:test"] }, ...structuredClone(change) });

/** The worker reports now. */
export function contact(state: FixtureWorkers, workerId: string): void {
  state.stored.find(worker => worker.workerId === workerId)!.lastContactAt = new Date(state.now()).toISOString();
}

export const isWorkerRegistration = (operation: string): operation is "worker.register" => operation === "worker.register";

const servesNow = ({ accountId }: StoredWorker, projectId: string, store: WorkerStore) =>
  (store.mode === "account" ? accountId !== null && (store.executes(accountId)?.includes(projectId) ?? false) : accountId === null);

/** What `project.status` says of the project's workers, checked with the shared schema. */
export function workersOf(state: FixtureWorkers, projectId: string, store: WorkerStore): ProjectWorker[] {
  return state.stored.filter(worker => (worker.projects[projectId] ?? []).length > 0).sort((a, b) => (a.workerId < b.workerId ? -1 : 1)).map(worker => projectWorkerSchema.parse({
    workerId: worker.workerId, name: worker.name, presetIds: worker.projects[projectId], lastContactAt: worker.lastContactAt,
    connected: worker.lastContactAt !== null && state.now() - Date.parse(worker.lastContactAt) <= WORKER_CONTACT_MS,
    ready: store.status(projectId) === "active" && servesNow(worker, projectId, store), ...(store.manages ? { accountId: worker.accountId } : {}),
  }));
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export async function answerWorkers(state: FixtureWorkers, call: WorkerCall, refused: SystemAnswer | null, store: () => WorkerStore, retained: RetainedAnswers, errors: string[]): Promise<SystemAnswer | "abort"> {
  const operation = "worker.register";
  const { body, idempotencyKey: key } = call;
  if (refused) {
    const error = (refused.json as { error?: object }).error;
    return refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } };
  }
  let input: RemoteInput<"worker.register">;
  try {
    if (key === null || !IDEMPOTENCY_KEY.test(key)) throw new Error("key");
    input = parseRemoteInput(operation, body);
  } catch {
    errors.push(`Worker registration outside the contract ${JSON.stringify(body).slice(0, 512)}`);
    return systemRefusal("invalid_request", 400, "invalid_remote_input");
  }
  // The authority is decided before a retained answer is looked for.
  const { manages, freshLogin, status } = store();
  if (status(input.projectId) === null) return systemRefusal("not_found", 404, "resource_not_found");
  if (!manages) return systemRefusal("forbidden", 403, "permission_denied");
  if (!freshLogin) return systemRefusal("login_stale", 403, "fresh_login_required", "not_started", "reauthenticate");
  const fingerprint = JSON.stringify(body);
  const earlier = retained.get(key!);
  if (earlier) return earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : systemRefusal("conflict", 409, "idempotency_conflict");
  const decide = (): SystemAnswer => {
    const answer = decideRegistration(state, input, store());
    if (answer.status !== 200) return answer;
    decodeRemoteResult(operation, answer.json);
    const copy = structuredClone(answer);
    retained.set(key!, { operation, body: fingerprint, answer: copy });
    return copy;
  };
  const outcome = (await state.override?.(call)) ?? null;
  if (outcome === null) return decide();
  if (outcome === "abort" || !("commit" in outcome)) return outcome;
  decide();
  return outcome.deliver;
}

/** The broker's order of checks. */
function decideRegistration(state: FixtureWorkers, { projectId, workerId, name, presetIds, accountId, replaceExecutor }: RemoteInput<"worker.register">, store: WorkerStore): SystemAnswer {
  const conflict = (reason: string) => systemRefusal("conflict", 409, reason);
  if (store.mode === "account" && accountId === undefined) return systemRefusal("invalid_request", 400, "worker_account_required");
  if (store.mode !== "account" && accountId !== undefined) return systemRefusal("invalid_request", 400, "worker_account_not_supported");
  const executor = accountId ?? null, withdrawal = presetIds.length === 0;
  const current = state.stored.find(worker => worker.workerId === workerId) ?? null;
  if (withdrawal && current === null) return conflict("worker_unavailable");
  const differs = current !== null && current.accountId !== executor;
  if (differs && replaceExecutor !== true) return conflict("worker_executor_differs");
  if ((!withdrawal || differs) && executor !== null && store.executes(executor) === null) return conflict("worker_account_unavailable");
  if (!withdrawal) {
    if (store.status(projectId) !== "active") return conflict("project_archived");
    if (!current?.projects[projectId]) {
      // Only workers with a project count, so one that gets its first needs a place.
      if (Object.keys(current?.projects ?? {}).length === 0 && state.stored.filter(worker => Object.keys(worker.projects).length > 0).length >= INSTALLATION_MAX_WORKERS) return conflict("installation_worker_limit");
      if (current !== null && Object.keys(current.projects).length >= WORKER_MAX_PROJECTS) return conflict("worker_project_limit");
      if (state.stored.filter(worker => worker.projects[projectId]).length >= PROJECT_MAX_WORKERS) return conflict("project_worker_limit");
    }
  }
  const worker: StoredWorker = current ?? { workerId, name, accountId: executor, generation: 0, lastContactAt: null, projects: {} };
  if (current === null) state.stored.push(worker);
  if (current === null || differs) Object.assign(worker, { accountId: executor, generation: worker.generation + 1, lastContactAt: null });
  worker.name = name;
  if (withdrawal) delete worker.projects[projectId]; else worker.projects[projectId] = [...presetIds];
  return { status: 200, json: { workerId, name, projectId, presetIds: [...presetIds], accountId: executor, generation: worker.generation } };
}
