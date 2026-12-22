import { z } from "zod";
import { isClaimWorktreePath } from "./claims";

/**
 * Input contract of the six runtime operations of the operations surface
 * (D3-5; dispositions sections 3.4 and 4.1): `runtime.start`,
 * `runtime.restart`, `runtime.stop`, `runtime.switch`, `runtime.force_stop`
 * and `runtime.metrics`. Browser-safe: it imports only zod and the shared
 * claim contract, never an operation, controller or Node module.
 *
 * A runtime operation acts on the managed server of one registration. A
 * claim is protection, not permission: no input names a claim, a holder, an
 * owner, a session, a token, a response mode or a force flag. The server
 * resolves the registration's claim slot itself, and only the claim's holder
 * may act while it exists. A strict schema refuses every other field, the
 * legacy `projectId`, `operation`, `reservationId`, `claimId`, `owner`,
 * `force`, `start`, `responseMode` and `token` included.
 *
 * - `registrationId` is exact and untrimmed, in the grammar of
 *   `operations.ts` (the one `claims.ts` uses).
 * - `worktreePath` (start and switch only, required) is exact and untrimmed:
 *   `isClaimWorktreePath`. The operation accepts only a discovered, managed
 *   worktree of the registration. Restart and stop act on the server's own
 *   worktree and take none.
 * - `expectedMappingVersion` (every mutation, optional) is a positive safe
 *   integer: the registration's observed mapping version.
 * - `runtime.metrics` takes an optional `limit` (1 to 100, default 100) and an
 *   optional `cursor` (1 to 512 code units, or `null`) from the previous page.
 *
 * `parseRuntimeInput` copies the raw input once, bounded, into plain data
 * before any schema sees it, with the rules of `parseClaimInput`: one flat
 * object of own enumerable data properties with string keys other than
 * `__proto__`, and well-formed strings, finite numbers, booleans or `null` as
 * values, each read once. The result is fresh JSON data. Every refusal is the
 * same plain `Error`; the operation layer owns the public error
 * (`invalid_request`/`invalid_input`). The idempotency key is the runner's
 * request option, never an input field.
 */

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** A lone surrogate: text that does not survive UTF-8 storage. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** C0 controls, DEL and C1 controls. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

/** Raw input bounds, applied while copying and before any schema runs. */
export const RUNTIME_INPUT_MAX_KEYS = 8;
/** UTF-16 code units of all strings and keys of one raw input. */
export const RUNTIME_INPUT_MAX_TEXT_UNITS = 8 * 1024;
export const RUNTIME_METRICS_DEFAULT_LIMIT = 100;
export const RUNTIME_METRICS_MAX_LIMIT = 100;
export const RUNTIME_METRICS_CURSOR_MAX_LENGTH = 512;
/** The message of every refusal. */
export const RUNTIME_INVALID_INPUT = "invalid_runtime_input";

/** Whether `value` is a registration ID in the contract's grammar. */
export function isRuntimeRegistrationId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

const registrationId = z.string().regex(ID_PATTERN);
const worktreePath = z.string().refine(isClaimWorktreePath);
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const cursor = z.string().min(1).max(RUNTIME_METRICS_CURSOR_MAX_LENGTH).refine(value => !CONTROL.test(value)).nullable();

/** Strict schemas keyed by full operation ID, in the catalogue's row order. */
export const runtimeSchemas = Object.freeze({
  "runtime.start": z.strictObject({ registrationId, worktreePath, expectedMappingVersion: version.optional() }),
  "runtime.restart": z.strictObject({ registrationId, expectedMappingVersion: version.optional() }),
  "runtime.stop": z.strictObject({ registrationId, expectedMappingVersion: version.optional() }),
  "runtime.switch": z.strictObject({ registrationId, worktreePath, expectedMappingVersion: version.optional() }),
  "runtime.force_stop": z.strictObject({ registrationId, expectedMappingVersion: version.optional() }),
  "runtime.metrics": z.strictObject({
    limit: z.number().int().min(1).max(RUNTIME_METRICS_MAX_LIMIT).default(RUNTIME_METRICS_DEFAULT_LIMIT),
    cursor: cursor.default(null),
  }),
});

export type RuntimeOperationId = keyof typeof runtimeSchemas;
export type RuntimeMutationId = Exclude<RuntimeOperationId, "runtime.metrics">;
export type RuntimeInput<N extends RuntimeOperationId> = z.output<(typeof runtimeSchemas)[N]>;
export type RuntimeRequest = { [K in RuntimeOperationId]: { operation: K; input: RuntimeInput<K> } }[RuntimeOperationId];

/** The exact allowlist, in the catalogue's row order. */
export const runtimeOperationIds: readonly RuntimeOperationId[] = Object.freeze([
  "runtime.start", "runtime.restart", "runtime.stop", "runtime.switch", "runtime.force_stop", "runtime.metrics",
] as const);
/** The five mutations, in the catalogue's row order. */
export const runtimeMutationIds: readonly RuntimeMutationId[] = Object.freeze([
  "runtime.start", "runtime.restart", "runtime.stop", "runtime.switch", "runtime.force_stop",
] as const);

/** Whether `name` is one of the six runtime operation IDs. */
export function isRuntimeOperationId(name: unknown): name is RuntimeOperationId {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(runtimeSchemas, name);
}

/** The action a mutation's receipt names: its ID without the family. */
export type RuntimeAction = "start" | "restart" | "stop" | "switch" | "force_stop";
export const runtimeActionOf: Readonly<Record<RuntimeMutationId, RuntimeAction>> = Object.freeze({
  "runtime.start": "start", "runtime.restart": "restart", "runtime.stop": "stop", "runtime.switch": "switch", "runtime.force_stop": "force_stop",
});

const refusal = () => new Error(RUNTIME_INVALID_INPUT);

/** A fresh flat copy with a null prototype, so no inherited field reaches a schema. */
function flat(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refusal();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw refusal();
  const keys = Reflect.ownKeys(value);
  if (keys.length > RUNTIME_INPUT_MAX_KEYS) throw refusal();
  let units = 0;
  const text = (each: string): string => {
    units += each.length;
    if (units > RUNTIME_INPUT_MAX_TEXT_UNITS || ILL_FORMED.test(each)) throw refusal();
    return each;
  };
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== "string" || key === "__proto__") throw refusal();
    text(key);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw refusal();
    const item: unknown = descriptor.value;
    if (typeof item === "string") result[key] = text(item);
    else if (typeof item === "number") {
      if (!Number.isFinite(item)) throw refusal();
      result[key] = item === 0 ? 0 : item;
    } else if (item === null || typeof item === "boolean") result[key] = item;
    // No runtime input has a nested value.
    else throw refusal();
  }
  return result;
}

/**
 * Validates one input of an allowlisted runtime operation and returns it as
 * fresh JSON data, defaults applied and no absent field present as
 * `undefined`. Throws a plain `Error` with `RUNTIME_INVALID_INPUT` for any
 * refusal, an unknown ID included; nothing about the input reaches the
 * message.
 */
export function parseRuntimeInput<N extends RuntimeOperationId>(id: N, raw: unknown): RuntimeInput<N> {
  if (!isRuntimeOperationId(id)) throw refusal();
  try {
    const schema: z.ZodType = runtimeSchemas[id];
    const parsed = schema.safeParse(flat(raw));
    if (!parsed.success) throw refusal();
    return JSON.parse(JSON.stringify(parsed.data)) as RuntimeInput<N>;
  } catch {
    throw refusal();
  }
}
