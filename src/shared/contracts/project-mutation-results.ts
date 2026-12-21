import { projectId as contractProjectId, registrationId as contractRegistrationId } from "./operations";
import {
  PROJECT_NAME_MAX_LENGTH, REGISTRATION_NAME_MAX_LENGTH, REGISTRATION_PORT_MAX, REGISTRATION_PORT_MIN, parseProjectMutation,
  type ProjectMutationId, type ProjectMutationInput, type ProjectMutationResults, type ProjectMutationSummary, type RegistrationMutationSummary,
} from "./project-mutations";

/**
 * Client-side decoder of the six project and registration mutation results
 * (D3-3b), shared by the browser client and the operator CLI. Browser-safe: it
 * imports only the shared contracts, never an operation, controller or Node
 * module.
 *
 * `parseProjectMutationResult(operation, input, value)` accepts a success
 * answer only when it is exactly what the controller's release projection
 * (`server/modules/operations/project-mutation-projection.ts`) can release
 * for that request, and returns a fresh copy built field by field:
 *
 * - The value is copied once, bounded, before any check: only plain objects
 *   (no array occurs in a result), own enumerable data properties, string
 *   keys other than `__proto__`, well-formed strings, finite numbers,
 *   booleans and `null`. Each property is read once, so a proxy or getter
 *   cannot answer differently later.
 * - Shape: exact keys at every level, the contract ID grammar, positive safe
 *   integers, the projection's name and port bounds (a new project or
 *   registration has a trimmed contract name and a port from 1024; a stored
 *   project, archive and restore, 1 to 120 untrimmed; a stored registration,
 *   move, 1 to {@link STORED_REGISTRATION_NAME_MAX_LENGTH} untrimmed and a
 *   port from 1), and the projection's own invariants (a created project is
 *   active at revision 1, its registration is parented to it under the same
 *   name and another ID; a status write leaves revision 2 at least).
 * - Agreement with the request (`input`, parsed again here with
 *   `parseProjectMutation`): the requested IDs, the requested name, a
 *   requested port, a registration exactly when `project.create` asked for
 *   one, the status the action leaves, the revision one above
 *   `expectedRevision` (the write compares it and advances it by one), the
 *   destination project and a mapping version above `expectedMappingVersion`
 *   (the mapping clock stamps every parent change above every version it
 *   issued before).
 *
 * A shape fault is `malformed_result`, a disagreement with the request
 * `mismatched_result`, both a `ProjectMutationResultError`; nothing of the
 * value reaches the error. An input that does not parse, an unknown
 * operation included, is the plain `Error` of `parseProjectMutation`
 * (`invalid_project_mutation`): the caller passed something it could never
 * have sent.
 *
 * A replay answers the stored result of the first attempt, which was decided
 * for the same input, so these checks hold for it too.
 */

/** A stored registration name: one argument of a Linux command line, the widest the offline CLI could pass (as the projection). */
export const STORED_REGISTRATION_NAME_MAX_LENGTH = 131_072;
/** The `projects` table's port bound, wider than the writers' 1024 (as the projection). */
export const STORED_REGISTRATION_PORT_MIN = 1;
/** Container levels of a result: the result and one summary. */
export const PROJECT_MUTATION_RESULT_MAX_DEPTH = 2;
/** Values of one result, containers included: at most 13 today. */
export const PROJECT_MUTATION_RESULT_MAX_NODES = 32;
/** UTF-16 code units of all strings and keys of one result: one stored registration name and room for the rest. */
export const PROJECT_MUTATION_RESULT_MAX_TEXT_UNITS = STORED_REGISTRATION_NAME_MAX_LENGTH + 4096;

export type ProjectMutationResultFault = "malformed_result" | "mismatched_result";

/** A refused result. `fault` (also the message) is all it carries. */
export class ProjectMutationResultError extends Error {
  readonly fault: ProjectMutationResultFault;
  constructor(fault: ProjectMutationResultFault) {
    super(fault);
    this.name = "ProjectMutationResultError";
    this.fault = fault;
  }
}

/** A lone surrogate: text that does not survive UTF-8 storage. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const malformed = () => new ProjectMutationResultError("malformed_result");
const mismatched = () => new ProjectMutationResultError("mismatched_result");
const ensure = (condition: boolean): void => { if (!condition) throw malformed(); };
const agree = (condition: boolean): void => { if (!condition) throw mismatched(); };

type Plain = Record<string, unknown>;
interface Budget { nodes: number; units: number }

function text(value: string, budget: Budget): string {
  budget.units += value.length;
  if (budget.units > PROJECT_MUTATION_RESULT_MAX_TEXT_UNITS || ILL_FORMED.test(value)) throw malformed();
  return value;
}

/** A fresh plain-data copy with null-prototype objects; any other value is malformed. */
function copy(value: unknown, depth: number, budget: Budget): unknown {
  if (++budget.nodes > PROJECT_MUTATION_RESULT_MAX_NODES) throw malformed();
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return text(value, budget);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw malformed();
    return value === 0 ? 0 : value;
  }
  if (typeof value !== "object" || Array.isArray(value) || depth >= PROJECT_MUTATION_RESULT_MAX_DEPTH) throw malformed();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw malformed();
  const keys = Reflect.ownKeys(value);
  if (keys.length > PROJECT_MUTATION_RESULT_MAX_NODES - budget.nodes) throw malformed();
  const result = Object.create(null) as Plain;
  for (const key of keys) {
    if (typeof key !== "string" || key === "__proto__") throw malformed();
    text(key, budget);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw malformed();
    result[key] = copy(descriptor.value, depth + 1, budget);
  }
  return result;
}

/** A copied object with exactly these keys. */
function exact(value: unknown, keys: readonly string[]): Plain {
  if (typeof value !== "object" || value === null) throw malformed();
  const own = Object.keys(value);
  ensure(own.length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key)));
  return value as Plain;
}

const grammar = (parse: (value: unknown) => string, value: unknown): string => {
  try { if (parse(value) === value) return value as string; } catch { /* refused below */ }
  throw malformed();
};
const projectIdOf = (value: unknown) => grammar(contractProjectId, value);
const registrationIdOf = (value: unknown) => grammar(contractRegistrationId, value);
const positive = (value: unknown): number => {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= 1);
  return value as number;
};
const name = (value: unknown, maximum: number, trimmed: boolean): string => {
  ensure(typeof value === "string" && value.length >= 1 && value.length <= maximum && (!trimmed || value.trim() === value));
  return value as string;
};
const portOf = (value: unknown, minimum: number): number => {
  ensure(typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= REGISTRATION_PORT_MAX);
  return value as number;
};

const PROJECT_KEYS = ["projectId", "name", "status", "revision"] as const;
const REGISTRATION_KEYS = ["registrationId", "projectId", "name", "port", "mappingVersion"] as const;

/** A project summary: a new one has a trimmed contract name, a stored one (archive, restore) an untrimmed one. */
function project(value: unknown, stored: boolean): ProjectMutationSummary {
  const raw = exact(value, PROJECT_KEYS);
  const status = raw.status;
  ensure(status === "active" || status === "archived");
  return {
    projectId: projectIdOf(raw.projectId), name: name(raw.name, PROJECT_NAME_MAX_LENGTH, !stored),
    status: status as ProjectMutationSummary["status"], revision: positive(raw.revision),
  };
}

/** A registration summary: a new one has the contract's name and port bounds, a stored one (move) the table's. */
function registration(value: unknown, stored: boolean): RegistrationMutationSummary {
  const raw = exact(value, REGISTRATION_KEYS);
  return {
    registrationId: registrationIdOf(raw.registrationId), projectId: projectIdOf(raw.projectId),
    name: stored ? name(raw.name, STORED_REGISTRATION_NAME_MAX_LENGTH, false) : name(raw.name, REGISTRATION_NAME_MAX_LENGTH, true),
    port: portOf(raw.port, stored ? STORED_REGISTRATION_PORT_MIN : REGISTRATION_PORT_MIN), mappingVersion: positive(raw.mappingVersion),
  };
}

type Decoders = { [N in ProjectMutationId]: (input: ProjectMutationInput<N>, value: Plain) => ProjectMutationResults[N] };

function statusChange(status: ProjectMutationSummary["status"]) {
  return (input: ProjectMutationInput<"project.archive">, value: Plain): { project: ProjectMutationSummary } => {
    const summary = project(exact(value, ["project"]).project, true);
    // A status write advances the revision from at least 1.
    ensure(summary.revision >= 2);
    agree(summary.projectId === input.projectId && summary.status === status && summary.revision === input.expectedRevision + 1);
    return { project: summary };
  };
}

const DECODERS: Decoders = {
  "project.create": (input, value) => {
    const raw = exact(value, ["project", "registration"]);
    const created = project(raw.project, false);
    ensure(created.status === "active" && created.revision === 1);
    agree(created.name === input.name);
    if (raw.registration === null) {
      agree(input.registration === undefined);
      return { project: created, registration: null };
    }
    const added = registration(raw.registration, false);
    // One transaction parents the registration to its project and names both with the same text; the two IDs stay distinct.
    ensure(added.projectId === created.projectId && added.name === created.name && added.registrationId !== created.projectId);
    agree(input.registration !== undefined && (input.registration.port === undefined || added.port === input.registration.port));
    return { project: created, registration: added };
  },
  "project.archive": statusChange("archived"),
  "project.restore": statusChange("active"),
  "registration.attach": (input, value) => {
    const added = registration(exact(value, ["registration"]).registration, false);
    ensure(added.registrationId !== added.projectId);
    agree(added.projectId === input.projectId && added.name === input.name && (input.port === undefined || added.port === input.port));
    return { registration: added };
  },
  "registration.detach": (input, value) => {
    const raw = exact(value, ["registrationId", "projectId", "detached"]);
    const registrationId = registrationIdOf(raw.registrationId);
    const projectId = raw.projectId === null ? null : projectIdOf(raw.projectId);
    ensure(raw.detached === true);
    agree(registrationId === input.registrationId);
    return { registrationId, projectId, detached: true };
  },
  "registration.move": (input, value) => {
    const moved = registration(exact(value, ["registration"]).registration, true);
    agree(moved.registrationId === input.registrationId && moved.projectId === input.destinationProjectId
      && moved.mappingVersion > input.expectedMappingVersion);
    return { registration: moved };
  },
};
Object.freeze(DECODERS);

/**
 * The checked fresh copy of a success `value` of `operation` for the request
 * `input`, as the module comment describes. Throws `ProjectMutationResultError`
 * for a refused result and the plain `Error` of `parseProjectMutation` for an
 * input that does not parse or an unknown operation.
 */
export function parseProjectMutationResult<N extends ProjectMutationId>(operation: N, input: ProjectMutationInput<N>, value: unknown): ProjectMutationResults[N] {
  // Parsing again also refuses an unknown operation, before the value is looked at.
  const request = parseProjectMutation(operation, input);
  let plain: unknown;
  try { plain = copy(value, 0, { nodes: 0, units: 0 }); } catch { throw malformed(); }
  if (typeof plain !== "object" || plain === null) throw malformed();
  const decode = DECODERS[operation] as unknown as (input: ProjectMutationInput<N>, value: Plain) => ProjectMutationResults[N];
  return decode(request, plain as Plain);
}
