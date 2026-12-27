import {
  parseProjectMutation, projectMutationIds,
  type ProjectMutationId, type ProjectMutationInput, type ProjectMutationRequest, type ProjectMutationResults,
} from "@/shared/contracts/project-mutations";
import { trustedAuthor, verifyAuthorRow, type TrustedAuthor } from "./author";
import { OperationError, portFailure } from "./errors";
import type { KnowledgeThreadWriter } from "./knowledge-writes";
import type { AdmittedCommitScope, Lease, MutationOperation } from "./operation";
import { projectMutationKeys, projectMutationResult } from "./project-mutation-projection";
import { allOf, installation, onProject, type OperationRequirement, type ResolvedResource, type ResolvedResources, type ResourceRef } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * The six project and registration mutations of the operations surface
 * (D3-3a; dispositions section 3.2, rows 2.1 and 2.2 of section 5.2):
 * `project.create`, `project.archive`, `project.restore`,
 * `registration.attach`, `registration.detach` and `registration.move`.
 * Bootstrap builds them once over `ProjectMutationPorts`, and D3-3b registers
 * them for the HTTP, MCP and CLI transports in `operations-runtime.ts`.
 *
 * Every definition is a retained mutation with an admitted effect that
 * declares its commit point, excluded from the worker listener. `parse` is a
 * fresh `parseProjectMutation` (any refusal is `invalid_request`/
 * `invalid_input`); this module owns the definitions, the requirement, the
 * resources, the pre-commit checks it can decide from the phase (the
 * observed mapping version, a move within one project, the author) and the
 * shape of every handler call. The adapter (`ProjectMutationPorts`) owns the
 * domain: Git discovery and port selection, the archived and revision
 * preflight, generated IDs, the one `scope.commit()` and the store writes.
 *
 * Identity. `parse` returns a deeply frozen input and records one frozen
 * `ProjectMutationRequest` for that exact object. `acquire`, `effect.run`
 * and `finalize` accept only an input this definition set parsed and hand
 * the adapter that same request, so the adapter can key its prepared data by
 * `request.input` identity from `prepare` through `execute`, `changed` and
 * the lease's `release`. A request is prepared at most once and executed at
 * most once; `changed` is called at most once.
 *
 * Phases of a fresh attempt:
 *
 * 1. `acquire` (all but archive and restore, a bare `project.create`
 *    included): `ports.prepare(request, signal)`, outside the effect's
 *    admission. The adapter may take a bounded read-only snapshot in an
 *    admission of its own before its SQL-free Git discovery and port
 *    selection; nothing it prepares is authorized or written until the
 *    effect. Its lease goes to the runner unchanged; the runner releases it
 *    exactly once on every exit.
 * 2. `effect.run`, synchronous in one admitted phase after the runner's fresh
 *    decision: detach and move compare `expectedMappingVersion` with the
 *    registration resolved in this phase (`conflict`/
 *    `mapping_version_conflict`); a move to the registration's own project is
 *    `invalid_request`/`same_project`. Then the trusted author of the phase
 *    and its stored row (`author.ts`). Then `ports.execute(request, scope)`
 *    with the phase clock as canonical ISO text, the author and a `commit()`
 *    that crosses the runner's commit point exactly once, only while
 *    `execute` runs. Each refusal so far is before the commit point.
 * 3. After a synchronous `execute` that committed, the result must pass the
 *    shared projection over this phase's resolution and name the requested
 *    IDs (`outcome_unknown`/`inconsistent_result` otherwise: raised with an
 *    unknown effect, which `errors.ts` always classifies `outcome_unknown`);
 *    `run` returns the projection's fresh copy, which is what is retained
 *    and what `changed` receives. Only then are the declared transitions reported: detach
 *    `registration` removed, move `source` changed to the destination
 *    project with no relation. A thenable answer is never awaited: it is
 *    returned to the runner, which reports an unknown outcome. An answer
 *    without a commit is returned unchecked: the runner reports
 *    `commit_point_not_declared` and nothing is transitioned.
 * 4. `finalize` of a successful fresh effect: `ports.changed(request,
 *    result, resources)` once, for the exact result `run` returned. A replay
 *    never finalizes. A throwing or asynchronous `changed` is contained, so a
 *    missed notification never turns a durable write into an unknown record.
 *
 * `project(result, release)` is the shared projection
 * (`project-mutation-projection.ts`) over the release's resources, and the
 * public keys are its `projectMutationKeys(id)`.
 */

/**
 * The scope `execute` receives. Valid only while `execute` runs.
 */
export interface ProjectMutationScope {
  /** The admitted phase's clock, canonical ISO 8601 (`Date.prototype.toISOString`). */
  readonly now: string;
  /** The verified author of the phase, never taken from input. */
  readonly author: TrustedAuthor;
  /**
   * Crosses the declared commit point (the durable `started` record), outside
   * any store transaction. Call it exactly once, after every domain refusal
   * and immediately before the store writes. A second call, or a call after
   * `execute` returned, throws `internal`.
   */
  commit(): void;
}

/** Bootstrap's adapter of the six mutations. */
export interface ProjectMutationPorts {
  /** The stored `{ kind, status }` of a principal, or null: as `KnowledgeThreadWriter.principal`. Synchronous. */
  principal: KnowledgeThreadWriter["principal"];
  /**
   * Preparation outside the effect's admission, for every mutation except
   * `project.archive` and `project.restore`: a bounded read-only snapshot of
   * registered ports and paths in a separate read-only admission, then
   * SQL-free Git discovery and port selection outside admission. Resolves
   * to the lease of the prepared data; a rejection with a typed refusal is the
   * attempt's answer, decided after the runner's fresh decision. Must stop when
   * `signal` aborts.
   */
  prepare(request: ProjectMutationRequest, signal: AbortSignal | undefined): Promise<{ release(): void }>;
  /**
   * The domain preflight, `scope.commit()` once, then the store writes,
   * synchronously in the admitted phase. Returns the result of
   * `request.operation`. A typed throw before `scope.commit()` is that
   * refusal with no effect; anything thrown after it is an unknown outcome.
   */
  execute(request: ProjectMutationRequest, scope: ProjectMutationScope): ProjectMutationResults[ProjectMutationId];
  /**
   * Notifies subscribers after a successful fresh effect, with the result
   * `execute` returned and the commit-point resources. Total and synchronous;
   * offline a no-op.
   */
  changed(request: ProjectMutationRequest, result: ProjectMutationResults[ProjectMutationId], resources: ResolvedResources): void;
}

/** One definition, keyed by its full ID. */
export type ProjectMutationOperation<N extends ProjectMutationId> =
  MutationOperation<ProjectMutationInput<N>, ProjectMutationResults[N], ProjectMutationResults[N]>;
export type ProjectMutationOperations = { readonly [N in ProjectMutationId]: ProjectMutationOperation<N> };

/** What this definition set knows about one parsed input. */
interface Attempt {
  readonly request: ProjectMutationRequest;
  prepared: boolean;
  executed: boolean;
  /** The exact result `run` returned after a committed, checked effect. */
  result: { value: unknown } | null;
  changed: boolean;
}

/** The mutations that prepare outside admission (the runner's `ACQUIRING_MUTATIONS`). */
const ACQUIRING: ReadonlySet<ProjectMutationId> = new Set<ProjectMutationId>(["project.create", "registration.attach", "registration.detach", "registration.move"]);

const REQUIREMENTS: Readonly<Record<ProjectMutationId, OperationRequirement>> = Object.freeze({
  "project.create": Object.freeze({ require: installation("projects:create") }),
  "project.archive": Object.freeze({ require: onProject("project:manage", "project") }),
  "project.restore": Object.freeze({ require: onProject("project:manage", "project") }),
  "registration.attach": Object.freeze({ require: onProject("project:manage", "project") }),
  "registration.detach": Object.freeze({ require: onProject("project:manage", "registration") }),
  "registration.move": Object.freeze({ require: allOf(onProject("project:manage", "source"), onProject("project:manage", "destination")) }),
});

const TRANSITIONS: Readonly<Partial<Record<ProjectMutationId, readonly string[]>>> = Object.freeze({
  "registration.detach": Object.freeze(["registration"]),
  "registration.move": Object.freeze(["source"]),
});

const corrupt = (reason: string, effect?: "unknown") => new OperationError("internal", reason, effect ? { effect } : undefined);

const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};

/** A synchronous port answer; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

const reference = (kind: "project" | "registration", id: string): ResourceRef => Object.freeze({ kind, id });

/** The references of each mutation, from the parsed input only. */
function referencesOf(request: ProjectMutationRequest): Readonly<Record<string, ResourceRef>> {
  switch (request.operation) {
    case "project.create": return Object.freeze({});
    case "project.archive":
    case "project.restore":
    case "registration.attach": return Object.freeze({ project: reference("project", request.input.projectId) });
    case "registration.detach": return Object.freeze({ registration: reference("registration", request.input.registrationId) });
    case "registration.move": return Object.freeze({
      source: reference("registration", request.input.registrationId),
      destination: reference("project", request.input.destinationProjectId),
    });
  }
}

/** The resolved resource of a slot of this phase; a missing one is `internal` (the runner resolved every slot). */
function slot(resources: ResolvedResources, name: string): ResolvedResource {
  const resource = own(resources, name) as ResolvedResource | undefined;
  if (typeof resource !== "object" || resource === null) throw corrupt("resource_missing");
  return resource;
}

/** Pre-commit checks decided on this phase's resolution: the observed mapping version and a move within one project. */
function precheck(request: ProjectMutationRequest, resources: ResolvedResources): void {
  if (request.operation === "registration.detach") {
    if (slot(resources, "registration").version !== request.input.expectedMappingVersion) throw new OperationError("conflict", "mapping_version_conflict");
  } else if (request.operation === "registration.move") {
    const source = slot(resources, "source"), destination = slot(resources, "destination");
    if (source.version !== request.input.expectedMappingVersion) throw new OperationError("conflict", "mapping_version_conflict");
    if (source.projectId !== null && source.projectId === destination.projectId) throw new OperationError("invalid_request", "same_project");
  }
}

const projectIdOf = (summary: unknown): unknown => own(summary, "projectId");

/**
 * Whether a committed result names exactly what was requested: the project
 * or registration acted on, the parent it now has, and (create) a
 * registration present exactly when one was requested, under the new
 * project. Field validation is the projection's.
 */
function namesRequest(request: ProjectMutationRequest, value: unknown, resources: ResolvedResources): boolean {
  if (typeof value !== "object" || value === null) return false;
  switch (request.operation) {
    case "project.create": {
      const project = own(value, "project"), registration = own(value, "registration");
      const created = projectIdOf(project);
      if (typeof created !== "string" || own(project, "status") !== "active") return false;
      return request.input.registration === undefined ? registration === null : projectIdOf(registration) === created;
    }
    case "project.archive":
    case "project.restore": {
      const project = own(value, "project");
      return projectIdOf(project) === request.input.projectId
        && own(project, "status") === (request.operation === "project.archive" ? "archived" : "active");
    }
    case "registration.attach":
      return projectIdOf(own(value, "registration")) === request.input.projectId;
    case "registration.detach":
      return own(value, "registrationId") === request.input.registrationId && own(value, "detached") === true
        && own(value, "projectId") === slot(resources, "registration").projectId;
    case "registration.move": {
      const registration = own(value, "registration");
      return own(registration, "registrationId") === request.input.registrationId && projectIdOf(registration) === request.input.destinationProjectId;
    }
  }
}

/** The phase clock as canonical ISO text; an unusable clock is `internal` before the commit point. */
function isoTime(now: number): string {
  if (typeof now !== "number" || !Number.isFinite(now)) throw corrupt("invalid_clock");
  try { return new Date(now).toISOString(); } catch { throw corrupt("invalid_clock"); }
}

function definitions(ports: ProjectMutationPorts): ProjectMutationOperations {
  const attempts = new WeakMap<object, Attempt>();
  const attemptOf = (input: unknown): Attempt => {
    const attempt = typeof input === "object" && input !== null ? attempts.get(input) : undefined;
    if (!attempt) throw corrupt("unknown_input");
    return attempt;
  };

  const define = <N extends ProjectMutationId>(id: N): ProjectMutationOperation<N> => {
    const acquiring = ACQUIRING.has(id);
    const transitions = TRANSITIONS[id];
    const keys = Object.freeze([...projectMutationKeys(id)]) as unknown as ProjectMutationOperation<N>["publicKeys"];

    const run = (input: ProjectMutationInput<N>, scope: AdmittedCommitScope): ProjectMutationResults[N] => {
      const attempt = attemptOf(input);
      const request = attempt.request;
      if (request.operation !== id) throw corrupt("unknown_input");
      if (attempt.executed) throw corrupt("effect_repeated");
      attempt.executed = true;
      if (acquiring && !attempt.prepared) throw corrupt("preparation_missing");
      // 1. Decided on this phase's resolution, before the commit point.
      precheck(request, scope.resources);
      // 2. The author (decision 8, S2-2): the trusted projection of the phase's authority, verified against its stored row.
      const author = trustedAuthor(scope.authority);
      verifyAuthorRow(author, port(() => ports.principal(author.principalId), "principal_read_failed"));
      const now = isoTime(scope.now);
      // 3. The adapter's preflight, its one commit and its writes, only while `execute` runs.
      let open = true, committed = false;
      const commit = (): void => {
        if (!open) throw corrupt("project_scope_closed");
        if (committed) throw corrupt("commit_repeated");
        scope.commit();
        committed = true;
      };
      const mutationScope: ProjectMutationScope = Object.freeze({ now, author, commit });
      let value: unknown;
      try { value = ports.execute(request, mutationScope); } finally { open = false; }
      // Never awaited: the runner reports an asynchronous effect, or one that never committed, as an unknown outcome.
      if (isThenable(value) || !committed) return value as ProjectMutationResults[N];
      // 4. Past the commit point: anything thrown is an unknown outcome, and nothing is transitioned.
      //    The shared projection checks the result against this phase's (the commit point's) resolution and
      //    returns a fresh plain copy; the request's own IDs are compared on that copy.
      let result: ProjectMutationResults[N];
      try { result = projectMutationResult(id, value, scope.resources); } catch { throw corrupt("inconsistent_result", "unknown"); }
      if (!namesRequest(request, result, scope.resources)) throw corrupt("inconsistent_result", "unknown");
      if (request.operation === "registration.detach") scope.transition("registration", { kind: "removed" });
      else if (request.operation === "registration.move") {
        scope.transition("source", { kind: "changed", projectId: slot(scope.resources, "destination").projectId, relation: null });
      }
      attempt.result = { value: result };
      return result;
    };

    const operation: ProjectMutationOperation<N> = {
      id,
      kind: "mutation",
      // H (API on TCP and the unix socket), MCP and CLI: never the worker listener.
      excludedListeners: Object.freeze(["worker"] as const),
      requirement: REQUIREMENTS[id],
      retain: true,
      parse(raw: unknown): ProjectMutationInput<N> {
        let input: ProjectMutationInput<N>;
        try { input = parseProjectMutation(id, raw); } catch { throw new OperationError("invalid_request", "invalid_input"); }
        deepFreeze(input);
        const request = Object.freeze({ operation: id, input }) as unknown as ProjectMutationRequest;
        attempts.set(input, { request, prepared: false, executed: false, result: null, changed: false });
        return input;
      },
      resources: input => referencesOf(attemptOf(input).request),
      effect: { mode: "admitted", commitPoint: "declared", run },
      finalize(input, outcome, scope) {
        if (!outcome.ok) return;
        const attempt = typeof input === "object" && input !== null ? attempts.get(input) : undefined;
        // Only the exact result of this definition's own committed effect, once.
        if (!attempt || !attempt.result || attempt.result.value !== outcome.value || attempt.changed) return;
        attempt.changed = true;
        try {
          const returned: unknown = ports.changed(attempt.request, outcome.value, scope.resources);
          if (isThenable(returned)) absorb(returned);
        } catch { /* contained: a missed notification never makes a durable write unknown */ }
      },
      publicKeys: keys,
      project(result, release) {
        return projectMutationResult(id, result, release.resources);
      },
    };
    if (transitions) operation.transitions = transitions;
    if (acquiring) {
      operation.acquire = async (input: ProjectMutationInput<N>, signal: AbortSignal | undefined): Promise<Lease> => {
        const attempt = attemptOf(input);
        if (attempt.request.operation !== id) throw corrupt("unknown_input");
        if (attempt.prepared) throw corrupt("preparation_repeated");
        attempt.prepared = true;
        // Bootstrap's lease, unchanged: the runner validates it and releases it exactly once.
        return await ports.prepare(attempt.request, signal);
      };
    }
    return Object.freeze(operation);
  };

  const entries = projectMutationIds.map(id => [id, define(id)] as const);
  return Object.freeze(Object.fromEntries(entries)) as unknown as ProjectMutationOperations;
}

/** The six frozen definitions over bootstrap's ports, keyed by full operation ID. */
export function createProjectMutations(ports: ProjectMutationPorts): ProjectMutationOperations {
  if (typeof ports?.principal !== "function" || typeof ports.prepare !== "function" || typeof ports.execute !== "function"
    || typeof ports.changed !== "function") {
    throw new TypeError("Invalid project mutation ports.");
  }
  // Bound once: a port swapped on the object later is never called.
  const bound: ProjectMutationPorts = Object.freeze({
    principal: ports.principal.bind(ports),
    prepare: ports.prepare.bind(ports),
    execute: ports.execute.bind(ports),
    changed: ports.changed.bind(ports),
  });
  return definitions(bound);
}
