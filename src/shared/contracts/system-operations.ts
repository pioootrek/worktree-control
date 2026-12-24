import { z } from "zod";
import { isClaimWorktreePath } from "./claims";
import { copyConfigurationData, registrationId } from "./configuration-fields";
import { godotWebConfigSchema } from "./godot-web";

/**
 * D3-8a, dispositions 3.7 (without the test queue of D3-7 and without
 * `events.subscribe`) and the three Godot Web rows of 3.5: twelve operations.
 * Browser-safe: it imports only zod and other shared contracts.
 *
 * Everything that belongs to a project addresses a registration; the runner
 * resolves its parent. No input names a claim, a holder, a session, an owner
 * or a project ID: strict schemas refuse them. The idempotency key is the
 * runner's request option, never an input field.
 *
 * `parseSystemInput` copies the raw input once, bounded, into plain JSON data
 * before a schema sees it. Every refusal is the same plain `Error` with
 * `SYSTEM_INVALID_INPUT`.
 */

export const SYSTEM_INVALID_INPUT = "invalid_system_input";
export const STORAGE_READ_MAX_PATHS = 64;
export const RUNTIME_LOGS_DEFAULT_LIMIT = 40;
/** The process manager retains at most this many lines of one runtime. */
export const RUNTIME_LOGS_MAX_LIMIT = 400;
export const CAPACITY_MIN_LIMIT = 1;
export const CAPACITY_MAX_LIMIT = 64;

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;
const worktreePath = z.string().refine(isClaimWorktreePath);
const mutation = { registrationId, expectedMappingVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() };
const unique = (paths: readonly string[]) => new Set(paths).size === paths.length;

/** Strict schemas keyed by full operation ID, in the catalogue's row order. */
export const systemSchemas = Object.freeze({
  /** One path includes its history; several paths are the compact form. Without paths: the selected worktree. */
  "storage.read": z.strictObject({
    registrationId, worktreePaths: z.array(worktreePath).min(1).max(STORAGE_READ_MAX_PATHS).refine(unique).optional(),
  }),
  "storage.refresh": z.strictObject({ ...mutation, worktreePath }),
  "storage.cache_delete": z.strictObject({ ...mutation, worktreePath, cache: z.literal("next") }),
  "capacity.read": z.strictObject({}),
  "capacity.detail_read": z.strictObject({}),
  "capacity.set": z.strictObject({ enabled: z.boolean(), limit: z.number().int().min(CAPACITY_MIN_LIMIT).max(CAPACITY_MAX_LIMIT) }),
  "runtime_logs.read": z.strictObject({
    registrationId, limit: z.number().int().min(1).max(RUNTIME_LOGS_MAX_LIMIT).default(RUNTIME_LOGS_DEFAULT_LIMIT),
  }),
  "diagnostics.mcp": z.strictObject({}),
  "directory.browse": z.strictObject({
    path: z.string().min(1).max(4096).refine(value => value.startsWith("/") && !CONTROL.test(value)).optional(),
    files: z.literal("certificates").optional(),
  }),
  "godot_web.configure": z.strictObject({ ...mutation, config: godotWebConfigSchema.nullable() }),
  "godot_web.status": z.strictObject({ registrationId }),
  "godot_web.rebuild": z.strictObject(mutation),
});

export type SystemOperationId = keyof typeof systemSchemas;
export const systemOperationIds = Object.freeze(Object.keys(systemSchemas) as SystemOperationId[]);
/** Retained writes, and `capacity.set`, which writes an absolute value and retains nothing. */
export const systemMutationIds = Object.freeze([
  "storage.refresh", "storage.cache_delete", "capacity.set", "godot_web.configure", "godot_web.rebuild",
] as const satisfies readonly SystemOperationId[]);
export type SystemMutationId = (typeof systemMutationIds)[number];
/**
 * Read once and decided again before the answer: the diagnostics snapshot and the directory listing wait outside
 * admission, and the output of a server that prints would differ in every further read.
 */
export const systemQueryIds = Object.freeze(["runtime_logs.read", "diagnostics.mcp", "directory.browse"] as const satisfies readonly SystemOperationId[]);
type SystemInputs = { [K in SystemOperationId]: z.output<(typeof systemSchemas)[K]> };
export type SystemInput<N extends SystemOperationId> = SystemInputs[N];
export type SystemRequest = { [N in SystemOperationId]: { operation: N; input: SystemInput<N> } }[SystemOperationId];

export function isSystemOperationId(name: unknown): name is SystemOperationId {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(systemSchemas, name);
}

/**
 * Validates one input and returns fresh JSON data with defaults applied.
 * The message never carries the input, a Zod issue or a nested exception.
 */
export function parseSystemInput<N extends SystemOperationId>(name: N, raw: unknown): SystemInput<N> {
  try {
    if (isSystemOperationId(name)) {
      const schema: z.ZodType = systemSchemas[name];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return JSON.parse(JSON.stringify(result.data)) as SystemInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  throw new Error(SYSTEM_INVALID_INPUT);
}
