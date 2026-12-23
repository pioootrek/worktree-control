import { parseProjectWait, PROJECT_WAIT_INVALID_INPUT, type ProjectWaitInput, type ProjectWaitResult } from "@/shared/contracts/project-wait";
import { OperationError } from "./errors";
import type { PhaseScope, StreamOperation } from "./operation";
import { compactProjectState, compactStatusPage, type ProjectCatalogReader, type RegistrationPlacementReader } from "./project-reads";
import { canonicalJson, type ReleaseContext } from "./release";
import { onProject } from "./requirements";
import { callerBinding, currentEpoch, digest, openSource, wakeups, type ProjectWaitPool } from "./wait-source";

export type { ProjectWaitPool } from "./wait-source";

/**
 * `project.wait` (D3-3c; dispositions 3.2): a bounded one-event stream over
 * the compact state of one project.
 *
 * The caller passes a cursor; the operation answers once the cursor it would
 * issue now differs from it. The cursor is an opaque SHA-256 digest
 * (base64url) of the pool's epoch, the project ID, the caller's binding and
 * the compact projection this caller may read: name, status, revision,
 * `writable` and the summary of every registration in ID order, beyond the
 * first page included. A launch command, a claim holder's identity, a start
 * time, a claim's reason or any other project's state never enters it, so a
 * change there wakes nobody. A cursor never issued (such as `unobserved`)
 * differs from every issued one and seeds the caller's cursor at once.
 *
 * Waiting holds no admission. The shared wait pool supplies wakeups (the
 * first at once, then one per sampling period); each wakeup carries only the
 * input and the binding. Every observation reads the catalog and placement
 * inside the runner's admitted phase for that event: `projectEvent` samples
 * at the release decision's time and withholds an unchanged state, and `wait.answer`
 * samples at the phase's `now` for the final decision (after a timeout,
 * after the event and again after MCP staging). Nothing is stored and no
 * scope or authority is retained.
 */

/** Simultaneous `project.wait` streams per runner: leaves room for other requests within a 32-slot listener. */
export const PROJECT_WAIT_MAX_WAITERS = 16;
/** Pacing advice after a change, and after an unchanged answer (a timeout). */
const RETRY_CHANGED_MS = 1_000;
const RETRY_UNCHANGED_MS = 2_000;
const CURSOR_VERSION = "project.wait/1";

export interface ProjectWaitPorts {
  catalog: ProjectCatalogReader;
  placement: RegistrationPlacementReader;
  pool: ProjectWaitPool;
}

/** One wakeup: the parsed input and the caller's binding, nothing else. */
export interface ProjectWaitTick { readonly input: ProjectWaitInput; readonly binding: string }

const publicKeys = Object.freeze(["projectId", "epoch", "cursor", "retryAfterMs", "changed", "status"] as const);

/**
 * One observation inside an admitted phase: a fresh result, `changed` when
 * the cursor issued now differs from the caller's. Only a change carries
 * `status`, the first compact `project.status` page.
 */
function observe(ports: ProjectWaitPorts, input: ProjectWaitInput, binding: string, now: number, release: ReleaseContext): ProjectWaitResult {
  const state = compactProjectState(ports, input.projectId, now, release);
  const { project } = state;
  const writable = release.can("knowledge:write", project.id);
  const epoch = currentEpoch(ports.pool);
  const projection = { name: project.name, status: project.status, revision: project.revision, writable, registrations: state.registrations };
  const cursor = digest(canonicalJson([CURSOR_VERSION, epoch, project.id, binding, projection]));
  if (cursor === input.cursor) return { projectId: project.id, epoch, cursor, retryAfterMs: RETRY_UNCHANGED_MS, changed: false };
  return { projectId: project.id, epoch, cursor, retryAfterMs: RETRY_CHANGED_MS, changed: true, status: compactStatusPage(state, writable) };
}

/** The definition, with its wait bounds and final-decision `answer` always present. */
export type ProjectWaitOperation = StreamOperation<ProjectWaitInput, ProjectWaitTick, ProjectWaitResult> & {
  wait: { maxWaiters: number; timeoutMs(input: ProjectWaitInput): number; answer(input: ProjectWaitInput, scope: PhaseScope): ProjectWaitResult };
};

/** The frozen `project.wait` definition over bootstrap's ports. */
export function createProjectWait(ports: ProjectWaitPorts): ProjectWaitOperation {
  if (typeof ports?.catalog?.project !== "function" || typeof ports.catalog.registrations !== "function"
    || typeof ports.placement?.statusSummary !== "function" || typeof ports.pool?.openProject !== "function") {
    throw new TypeError("Invalid project wait ports.");
  }
  // A separate object: the final-decision `answer` is part of the wait contract (D3-3c).
  const wait = Object.freeze({
    maxWaiters: PROJECT_WAIT_MAX_WAITERS,
    timeoutMs: (input: ProjectWaitInput) => input.timeoutMs,
    /** The final admitted decision, also on timeout: a fresh result at the phase's time; unchanged carries no status. */
    answer: (input: ProjectWaitInput, scope: PhaseScope): ProjectWaitResult =>
      observe(ports, input, callerBinding(scope.authority), scope.now, scope.release),
  });
  const operation: ProjectWaitOperation = {
    id: "project.wait",
    kind: "stream",
    // HTTP on TCP and the unix socket (the CLI), and MCP; never the worker listener or an offline context.
    excludedListeners: Object.freeze(["worker", "offline"] as const),
    requirement: Object.freeze({ require: onProject("project:read", "project") }),
    parse(raw) {
      try { return parseProjectWait(raw); } catch { throw new OperationError("invalid_request", PROJECT_WAIT_INVALID_INPUT); }
    },
    resources: input => ({ project: { kind: "project", id: input.projectId } }),
    open(input, scope) {
      // Only the binding string and a copy of the input outlive this phase.
      const binding = callerBinding(scope.authority);
      const tick: ProjectWaitTick = Object.freeze({
        input: Object.freeze({ projectId: input.projectId, cursor: input.cursor, timeoutMs: input.timeoutMs }), binding,
      });
      return wakeups(openSource(ports.pool, input.projectId, binding), tick);
    },
    publicKeys,
    projectEvent(tick, release) {
      const result = observe(ports, tick.input, tick.binding, release.now, release);
      return result.changed ? result : null;
    },
    wait,
  };
  return Object.freeze(operation);
}
