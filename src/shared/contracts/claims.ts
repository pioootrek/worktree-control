import { z } from "zod";

/**
 * Input contract of the four claim operations of the operations surface
 * (D3-4a; dispositions section 3.3, lead decisions L1, L4 and L7):
 * `claim.acquire`, `claim.renew`, `claim.release` and `claim.force_release`.
 * Unmounted and browser-safe: it imports no operation, controller or Node
 * code, and nothing in the product reads it yet.
 *
 * A claim reserves the managed server of one registration for one
 * coordination session. It is protection, not permission: nothing here
 * starts, stops, moves or selects a server. The holder is always the caller's
 * server-issued session, so no input names an owner, a session, a token, a
 * response mode, a start or a force flag; a strict schema refuses every such
 * field, the legacy `owner`, `start`, `responseMode`, `force`, `token` and
 * `reservationId` included.
 *
 * - `registrationId` is exact and untrimmed, in the grammar of
 *   `operations.ts`. Renew and both releases name the pair `registrationId`
 *   and `claimId`; the claim must be a live claim of that registration.
 * - `claimId` is the lowercase random UUID the acquisition issued.
 * - `worktreePath` is exact and untrimmed: an absolute POSIX path of 1 to
 *   2048 UTF-16 code units without C0, DEL or C1 control characters. The
 *   operation accepts only a discovered, managed worktree of the
 *   registration.
 * - `reason` is optional and trimmed, 1 to 240 code units without control
 *   characters. It is stored, never released.
 * - `ttlSeconds` is an integer from 30 to 1800 (default 1800). Renewal never
 *   shortens a claim.
 * - `expectedMappingVersion` (acquire only, optional) is a positive safe
 *   integer: the registration's observed mapping version.
 *
 * `parseClaimInput` copies the raw input once, bounded, into plain data
 * before any schema sees it. Every input is one flat object: own enumerable
 * data properties with string keys other than `__proto__`, and well-formed
 * strings, finite numbers, booleans or `null` as values. Each property is read
 * once, so a proxy or getter cannot answer differently later. The result is
 * fresh JSON data. Every refusal is the same plain `Error`; the operation
 * layer owns the public error (`invalid_request`/`invalid_input`).
 */

/** The contract's registration ID grammar (`operations.ts`), exact and untrimmed. */
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** A lone surrogate: text that does not survive UTF-8 storage. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
/** C0 controls, DEL and C1 controls. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export const CLAIM_TTL_MIN_SECONDS = 30;
export const CLAIM_TTL_MAX_SECONDS = 1800;
export const CLAIM_TTL_DEFAULT_SECONDS = 1800;
/** Worktree path, UTF-16 code units. */
export const CLAIM_WORKTREE_PATH_MAX_LENGTH = 2048;
/** Trimmed reason, UTF-16 code units. */
export const CLAIM_REASON_MAX_LENGTH = 240;
/** Raw input bounds, applied while copying and before any schema runs. */
export const CLAIM_INPUT_MAX_KEYS = 8;
/** UTF-16 code units of all strings and keys of one raw input. */
export const CLAIM_INPUT_MAX_TEXT_UNITS = 8 * 1024;
/** The message of every refusal. */
export const CLAIM_INVALID_INPUT = "invalid_claim_input";

/** Whether `value` is a claim ID as the acquisition issues it: a lowercase version 4 UUID. */
export function isClaimId(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
}

/**
 * The latest instant a receipt can state, in milliseconds since the epoch:
 * canonical ISO 8601 text (`Date.prototype.toISOString`, 24 characters, the
 * form `claim-results.ts` decodes) ends at `9999-12-31T23:59:59.999Z`.
 */
export const CLAIM_INSTANT_MAX_MS = 253_402_300_799_999;

/** Whether `value` is an instant a receipt can carry: whole milliseconds since the epoch, from 0 to {@link CLAIM_INSTANT_MAX_MS}. */
export function isClaimInstant(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= CLAIM_INSTANT_MAX_MS;
}

/** Whether `value` is a worktree path the contract can carry (exact, absolute, no control character). */
export function isClaimWorktreePath(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= CLAIM_WORKTREE_PATH_MAX_LENGTH
    && value.startsWith("/") && !CONTROL.test(value) && !ILL_FORMED.test(value);
}

const registrationId = z.string().regex(ID_PATTERN);
const claimId = z.string().refine(isClaimId);
const ttlSeconds = z.number().int().min(CLAIM_TTL_MIN_SECONDS).max(CLAIM_TTL_MAX_SECONDS).default(CLAIM_TTL_DEFAULT_SECONDS);
const worktreePath = z.string().refine(isClaimWorktreePath);
const reason = z.string().trim().min(1).max(CLAIM_REASON_MAX_LENGTH).refine(value => !CONTROL.test(value));
const version = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const instance = z.strictObject({ registrationId, claimId });

/** Strict schemas keyed by full operation ID, in the catalogue's row order. */
export const claimSchemas = Object.freeze({
  "claim.acquire": z.strictObject({ registrationId, worktreePath, reason: reason.optional(), ttlSeconds, expectedMappingVersion: version.optional() }),
  "claim.renew": z.strictObject({ registrationId, claimId, ttlSeconds }),
  "claim.release": instance,
  "claim.force_release": instance,
});

export type ClaimOperationId = keyof typeof claimSchemas;
export type ClaimInput<N extends ClaimOperationId> = z.output<(typeof claimSchemas)[N]>;
export type ClaimRequest = { [K in ClaimOperationId]: { operation: K; input: ClaimInput<K> } }[ClaimOperationId];

/** The exact allowlist, in the catalogue's row order. */
export const claimOperationIds: readonly ClaimOperationId[] = Object.freeze(["claim.acquire", "claim.renew", "claim.release", "claim.force_release"] as const);

/**
 * The receipt of an acquisition or a renewal. `expiresAt` is canonical ISO
 * 8601 text (`Date.prototype.toISOString`). Never the holder, the reason or
 * anything of the session.
 */
export interface ClaimHeldResult { registrationId: string; claimId: string; worktreePath: string; expiresAt: string }
/** The receipt of a release or a forced release. */
export interface ClaimReleasedResult { registrationId: string; claimId: string; released: true }
/** Result of each operation, keyed by full operation ID. */
export interface ClaimResults {
  "claim.acquire": ClaimHeldResult;
  "claim.renew": ClaimHeldResult;
  "claim.release": ClaimReleasedResult;
  "claim.force_release": ClaimReleasedResult;
}

const known = (name: unknown): name is ClaimOperationId => typeof name === "string" && Object.prototype.hasOwnProperty.call(claimSchemas, name);

const refusal = () => new Error(CLAIM_INVALID_INPUT);

/** A fresh flat copy with a null prototype, so no inherited field reaches a schema. */
function flat(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw refusal();
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw refusal();
  const keys = Reflect.ownKeys(value);
  if (keys.length > CLAIM_INPUT_MAX_KEYS) throw refusal();
  let units = 0;
  const text = (each: string): string => {
    units += each.length;
    if (units > CLAIM_INPUT_MAX_TEXT_UNITS || ILL_FORMED.test(each)) throw refusal();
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
    // No claim input has a nested value.
    else throw refusal();
  }
  return result;
}

/**
 * Validates one input of an allowlisted claim operation and returns it as
 * fresh JSON data, defaults applied and no absent field present as
 * `undefined`. Throws a plain `Error` with `CLAIM_INVALID_INPUT` for any
 * refusal, an unknown ID included; nothing about the input reaches the
 * message.
 */
export function parseClaimInput<N extends ClaimOperationId>(id: N, raw: unknown): ClaimInput<N> {
  if (!known(id)) throw refusal();
  try {
    const schema: z.ZodType = claimSchemas[id];
    const parsed = schema.safeParse(flat(raw));
    if (!parsed.success) throw refusal();
    return JSON.parse(JSON.stringify(parsed.data)) as ClaimInput<N>;
  } catch {
    throw refusal();
  }
}
