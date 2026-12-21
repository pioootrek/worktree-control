import { z } from "zod";
import type { LaunchPreset } from "../contracts";
import { godotWebConfigSchema } from "./godot-web";

/**
 * Input contract of the project and registration mutations on the operations
 * surface (D3-3; dispositions section 3.2, rows 2.1 and 2.2 of section 5.2).
 * Unmounted and browser-safe: it imports no operation, controller or Node
 * code, and nothing in the product reads it yet.
 *
 * Differences from the legacy `parseAddProject` of `http-server.ts`, which
 * stays unchanged:
 *
 * - One schema per operation, keyed by its full ID. `project.create` covers a
 *   project with or without a first registration; `registration.attach` adds
 *   one to an existing project.
 * - No `idempotencyKey`: the transports carry the key beside the input.
 * - `port` is optional: port selection belongs to the operation.
 * - Names are trimmed. A project name is 1 to 120 UTF-16 code units, the
 *   Knowledge project bound; a registration name 1 to 80, the legacy bound.
 *   `project.create` with a registration names both with the same text, so
 *   it takes the stricter bound.
 * - `repositoryPath` is exact and untrimmed: an absolute POSIX path of 1 to
 *   4096 UTF-16 code units without C0, DEL or C1 control characters.
 * - Project and registration IDs are exact and untrimmed, in the grammar of
 *   `operations.ts`. Revisions and mapping versions are positive safe
 *   integers.
 *
 * As in the legacy parser, `launchPreset` defaults to `auto`, and `godotWeb`
 * is accepted only beside an explicit `godot-web` preset; it is the strict
 * `godotWebConfigSchema`, defaults included.
 *
 * `parseProjectMutation` copies the raw input once, bounded, into plain JSON
 * data before any schema sees it: only plain objects and dense arrays, own
 * enumerable data properties, string keys other than `__proto__`, well-formed
 * strings, finite numbers, booleans and `null`. Each property is read once,
 * so a proxy or getter cannot answer differently later. The result is fresh
 * JSON data. Every refusal is the same plain `Error`; the operation layer
 * owns the public error.
 */

/** The contract's project and registration ID grammar (`operations.ts`), exact and untrimmed. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** A lone surrogate: text that does not survive UTF-8 storage. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** C0 controls, DEL and C1 controls. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Trimmed project name, UTF-16 code units (the Knowledge project bound). */
export const PROJECT_NAME_MAX_LENGTH = 120;
/** Trimmed registration name, UTF-16 code units (the legacy `parseAddProject` bound). */
export const REGISTRATION_NAME_MAX_LENGTH = 80;
/** Repository path, UTF-16 code units (the legacy `parseAddProject` bound). */
export const REPOSITORY_PATH_MAX_LENGTH = 4096;
export const REGISTRATION_PORT_MIN = 1024;
export const REGISTRATION_PORT_MAX = 65535;
/** Raw input bounds, applied while copying and before any schema runs. */
export const PROJECT_MUTATION_MAX_DEPTH = 8;
export const PROJECT_MUTATION_MAX_NODES = 512;
/** UTF-16 code units of all strings and keys of one raw input. */
export const PROJECT_MUTATION_MAX_TEXT_UNITS = 64 * 1024;
/** The message of every refusal. */
export const PROJECT_MUTATION_INVALID_INPUT = "invalid_project_mutation";

/** The legacy presets; the test checks that every `LaunchPreset` is listed. */
const LAUNCH_PRESETS = ["auto", "node", "django", "none", "godot-web"] as const satisfies readonly LaunchPreset[];

const exactId = z.string().regex(ID_PATTERN);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const trimmedName = (maximum: number) => z.string().trim().min(1).max(maximum);
const projectName = trimmedName(PROJECT_NAME_MAX_LENGTH);
const registrationName = trimmedName(REGISTRATION_NAME_MAX_LENGTH);
const repositoryPath = z.string().min(1).max(REPOSITORY_PATH_MAX_LENGTH)
  .refine(value => value.startsWith("/") && !CONTROL.test(value));

/** Fields of a registration other than its name. */
const registrationFields = {
  repositoryPath,
  port: z.number().int().min(REGISTRATION_PORT_MIN).max(REGISTRATION_PORT_MAX).optional(),
  launchPreset: z.enum(LAUNCH_PRESETS).default("auto"),
  godotWeb: godotWebConfigSchema.optional(),
};
/** After defaults: a Godot Web configuration only beside the `godot-web` preset, which `auto` never is. */
const godotWebNeedsPreset = (value: { launchPreset: LaunchPreset; godotWeb?: unknown }) =>
  value.godotWeb === undefined || value.launchPreset === "godot-web";

const projectRegistration = z.strictObject(registrationFields).refine(godotWebNeedsPreset);
const projectChange = z.strictObject({ projectId: exactId, expectedRevision: version });

/** Strict schemas keyed by full operation ID, in the catalogue's row order. */
export const projectMutationSchemas = Object.freeze({
  "project.create": z.strictObject({ name: projectName, registration: projectRegistration.optional() })
    .refine(value => value.registration === undefined || value.name.length <= REGISTRATION_NAME_MAX_LENGTH),
  "project.archive": projectChange,
  "project.restore": projectChange,
  "registration.attach": z.strictObject({ projectId: exactId, name: registrationName, ...registrationFields }).refine(godotWebNeedsPreset),
  "registration.detach": z.strictObject({ registrationId: exactId, expectedMappingVersion: version }),
  "registration.move": z.strictObject({ registrationId: exactId, expectedMappingVersion: version, destinationProjectId: exactId }),
});

export type ProjectMutationId = keyof typeof projectMutationSchemas;
export type ProjectMutationInput<N extends ProjectMutationId> = z.output<(typeof projectMutationSchemas)[N]>;
/** The registration that `project.create` adds with its project; its name is the project's. */
export type ProjectRegistrationInput = z.output<typeof projectRegistration>;
export type ProjectMutationRequest = { [K in ProjectMutationId]: { operation: K; input: ProjectMutationInput<K> } }[ProjectMutationId];

/** The exact allowlist, in the catalogue's row order. */
export const projectMutationIds: readonly ProjectMutationId[] = Object.freeze([
  "project.create", "project.archive", "project.restore", "registration.attach", "registration.detach", "registration.move",
] as const);

/** A project as the mutations release it. */
export interface ProjectMutationSummary {
  projectId: string;
  name: string;
  status: "active" | "archived";
  revision: number;
}
/** A registration as the mutations release it. */
export interface RegistrationMutationSummary {
  registrationId: string;
  projectId: string;
  name: string;
  port: number;
  mappingVersion: number;
}
/** Result of each mutation, keyed by full operation ID. */
export interface ProjectMutationResults {
  "project.create": { project: ProjectMutationSummary; registration: RegistrationMutationSummary | null };
  "project.archive": { project: ProjectMutationSummary };
  "project.restore": { project: ProjectMutationSummary };
  "registration.attach": { registration: RegistrationMutationSummary };
  "registration.detach": { registrationId: string; projectId: string | null; detached: true };
  "registration.move": { registration: RegistrationMutationSummary };
}

const known = (name: unknown): name is ProjectMutationId =>
  typeof name === "string" && Object.prototype.hasOwnProperty.call(projectMutationSchemas, name);

const refusal = () => new Error(PROJECT_MUTATION_INVALID_INPUT);

interface Budget { nodes: number; units: number }

function text(value: string, budget: Budget): string {
  budget.units += value.length;
  if (budget.units > PROJECT_MUTATION_MAX_TEXT_UNITS || ILL_FORMED.test(value)) throw refusal();
  return value;
}

/** A fresh plain-data copy; objects get a null prototype so no inherited field reaches a schema. */
function copy(value: unknown, depth: number, budget: Budget): unknown {
  if (++budget.nodes > PROJECT_MUTATION_MAX_NODES) throw refusal();
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return text(value, budget);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw refusal();
    return value === 0 ? 0 : value;
  }
  if (typeof value !== "object" || depth >= PROJECT_MUTATION_MAX_DEPTH) throw refusal();
  const remaining = PROJECT_MUTATION_MAX_NODES - budget.nodes;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw refusal();
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    const length: unknown = lengthDescriptor && "value" in lengthDescriptor ? lengthDescriptor.value : undefined;
    if (typeof length !== "number" || length > remaining) throw refusal();
    // Every index below is present, so an equal count leaves no room for another key.
    if (Reflect.ownKeys(value).length !== length + 1) throw refusal();
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw refusal();
      result.push(copy(descriptor.value, depth + 1, budget));
    }
    return result;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw refusal();
  const keys = Reflect.ownKeys(value);
  if (keys.length > remaining) throw refusal();
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== "string" || key === "__proto__") throw refusal();
    text(key, budget);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw refusal();
    result[key] = copy(descriptor.value, depth + 1, budget);
  }
  return result;
}

/**
 * Validates one input of an allowlisted operation and returns it as fresh
 * JSON data: plain objects and arrays, no accessors, no absent field present
 * as `undefined`. `raw` must be JSON-domain data. Throws a plain `Error` with
 * `PROJECT_MUTATION_INVALID_INPUT` for any refusal, unknown IDs included;
 * nothing about the input reaches the message.
 */
export function parseProjectMutation<N extends ProjectMutationId>(id: N, raw: unknown): ProjectMutationInput<N> {
  if (!known(id)) throw refusal();
  try {
    const plain = copy(raw, 0, { nodes: 0, units: 0 });
    if (typeof plain !== "object" || plain === null || Array.isArray(plain)) throw refusal();
    const schema: z.ZodType = projectMutationSchemas[id];
    const parsed = schema.safeParse(plain);
    if (!parsed.success) throw refusal();
    return JSON.parse(JSON.stringify(parsed.data)) as ProjectMutationInput<N>;
  } catch {
    throw refusal();
  }
}
