import { z } from "zod";
import { copyConfigurationData, registrationId } from "./configuration-fields";

/**
 * D3-10b, decision 7: one Knowledge project as a directory on the
 * controller's host. Browser-safe: it imports only zod and another shared
 * contract.
 *
 * The three operations exist on the private socket and offline alone, because
 * their input is a host path. That path and the bundle's content never appear
 * in a result or an error.
 */

export const TRANSFER_INVALID_INPUT = "invalid_project_transfer_input";
export const TRANSFER_DIRECTORY_LENGTH = 4096;

/** The project ID grammar, which registrations share. */
const projectId = registrationId;
const directory = z.string().max(TRANSFER_DIRECTORY_LENGTH).refine(path => path.startsWith("/") && !path.includes("\0"));
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const projectTransferSchemas = Object.freeze({
  "knowledge.project_export": z.strictObject({ projectId, directory }),
  "knowledge.project_import": z.strictObject({ projectId, directory }),
  "project.create_from_import": z.strictObject({ directory }),
});

export type ProjectTransferId = keyof typeof projectTransferSchemas;
export const projectTransferIds = Object.freeze(Object.keys(projectTransferSchemas) as ProjectTransferId[]);
type ProjectTransferInputs = { [K in ProjectTransferId]: z.output<(typeof projectTransferSchemas)[K]> };
export type ProjectTransferInput<N extends ProjectTransferId> = ProjectTransferInputs[N];

const records = { threads: count, replies: count, tasks: count, memories: count, relations: count, attachments: count, importSources: count };
const recordCounts = z.strictObject(records);
/** `bytes`: the project data and every attachment object of the bundle. */
const bundle = { projectId, format: z.union([z.literal(1), z.literal(2)]), counts: z.strictObject({ ...records, history: count }), bytes: count };

const resultSchemas = {
  "knowledge.project_export": z.strictObject(bundle),
  /** `present`: records the destination already held with the same content. History is counted in the bundle alone. */
  "knowledge.project_import": z.strictObject({ ...bundle, added: recordCounts, present: recordCounts }).refine(({ counts, added, present }) =>
    (Object.keys(records) as (keyof typeof records)[]).every(kind => added[kind] + present[kind] === counts[kind])),
  "project.create_from_import": z.strictObject(bundle),
} satisfies Record<ProjectTransferId, z.ZodType>;

type ProjectTransferResults = { [K in ProjectTransferId]: z.output<(typeof resultSchemas)[K]> };
export type ProjectTransferResult<N extends ProjectTransferId> = ProjectTransferResults[N];

export function isProjectTransferId(id: unknown): id is ProjectTransferId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(projectTransferSchemas, id);
}

/** Validates one input. The message is a fixed code, never the input or a Zod issue. */
export function parseProjectTransferInput<N extends ProjectTransferId>(id: N, raw: unknown): ProjectTransferInput<N> {
  try {
    if (isProjectTransferId(id)) {
      const schema: z.ZodType = projectTransferSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return result.data as ProjectTransferInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception.
  }
  throw new Error(TRANSFER_INVALID_INPUT);
}

/** Return a fresh, allowlisted DTO. Callers match its project to their request. */
export function decodeProjectTransferResult<N extends ProjectTransferId>(id: N, raw: unknown): ProjectTransferResult<N> {
  try {
    if (isProjectTransferId(id)) {
      const schema: z.ZodType = resultSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "result"));
      if (result.success) return result.data as ProjectTransferResult<N>;
    }
  } catch {
    // The error must never carry the result or a nested exception.
  }
  throw new Error("malformed_result");
}
