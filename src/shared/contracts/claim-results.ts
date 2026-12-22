import {
  isClaimId, isClaimInstant, isClaimWorktreePath, parseClaimInput,
  type ClaimHeldResult, type ClaimInput, type ClaimOperationId, type ClaimReleasedResult, type ClaimResults,
} from "./claims";

/**
 * Decoders of the four claim operation results (D3-4a, lead decision L7),
 * for the controller's release projection and, once the operations are
 * mounted, the browser client and the operator CLI. Browser-safe: it imports
 * only the shared claim contract, never an operation, controller or Node
 * module.
 *
 * - `claimResultOf(operation, value)` checks the shape alone: exactly the
 *   operation's keys (`claimResultKeys`), the registration ID grammar, a
 *   claim ID as the acquisition issues it, a worktree path the input contract
 *   accepts, canonical ISO 8601 text of an instant of the claim time domain
 *   (`isClaimInstant`: from the epoch to `CLAIM_INSTANT_MAX_MS`) for
 *   `expiresAt` and `released: true`. It returns a fresh copy built field by
 *   field.
 * - `parseClaimResult(operation, input, value)` also requires agreement with
 *   the request (`input`, parsed again here): the requested registration,
 *   the requested claim for renew and both releases, and the requested
 *   worktree for an acquisition.
 *
 * The value is read through own data properties only, each once; an
 * accessor, an inherited field, a symbol or an extra key is refused. A shape
 * fault is `malformed_result`, a disagreement with the request
 * `mismatched_result`, both a `ClaimResultError`; nothing of the value reaches
 * the error. An input that does not parse is the plain `Error` of
 * `parseClaimInput`.
 *
 * Never part of a result: the holder or anything of its session, the
 * reason, a token or verifier, an owner string and adjacent runtime state.
 */

/** The exact top-level keys of each result, in release order. */
export const claimResultKeys = Object.freeze({
  "claim.acquire": Object.freeze(["registrationId", "claimId", "worktreePath", "expiresAt"] as const),
  "claim.renew": Object.freeze(["registrationId", "claimId", "worktreePath", "expiresAt"] as const),
  "claim.release": Object.freeze(["registrationId", "claimId", "released"] as const),
  "claim.force_release": Object.freeze(["registrationId", "claimId", "released"] as const),
}) satisfies { readonly [N in ClaimOperationId]: readonly (keyof ClaimResults[N])[] };

export type ClaimResultFault = "malformed_result" | "mismatched_result";

/** A refused claim result. Carries only its fault, never the value. */
export class ClaimResultError extends Error {
  readonly reason: ClaimResultFault;
  constructor(reason: ClaimResultFault) {
    super(reason);
    this.name = "ClaimResultError";
    this.reason = reason;
  }
}

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const malformed = () => new ClaimResultError("malformed_result");

function ensure(condition: boolean): void {
  if (!condition) throw malformed();
}

/** The own data properties of a plain record when its keys are exactly `keys`; otherwise `malformed_result`. */
function exact(value: unknown, keys: readonly string[]): Record<string, unknown> {
  ensure(typeof value === "object" && value !== null && !Array.isArray(value));
  const source = value as object;
  const prototype: unknown = Object.getPrototypeOf(source);
  ensure(prototype === Object.prototype || prototype === null);
  const own = Reflect.ownKeys(source);
  ensure(own.length === keys.length && own.every(key => typeof key === "string" && keys.includes(key)));
  const record: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key);
    ensure(!!descriptor && "value" in descriptor && descriptor.enumerable === true);
    record[key] = descriptor!.value;
  }
  return record;
}

const registrationIdOf = (value: unknown): string => { ensure(typeof value === "string" && ID_PATTERN.test(value)); return value as string; };
const claimIdOf = (value: unknown): string => { ensure(isClaimId(value)); return value as string; };
const worktreePathOf = (value: unknown): string => { ensure(isClaimWorktreePath(value)); return value as string; };

/** Canonical ISO 8601 text, the form `Date.prototype.toISOString` produces and nothing else, of an instant of the claim time domain. */
function instantOf(value: unknown): string {
  ensure(typeof value === "string" && value.length === 24);
  const time = Date.parse(value as string);
  // Before the epoch is refused too: a canonical 1969 text is 24 characters long, but no claim instant.
  ensure(isClaimInstant(time));
  ensure(new Date(time).toISOString() === value);
  return value as string;
}

function held(value: unknown, keys: readonly string[]): ClaimHeldResult {
  const raw = exact(value, keys);
  return { registrationId: registrationIdOf(raw.registrationId), claimId: claimIdOf(raw.claimId), worktreePath: worktreePathOf(raw.worktreePath), expiresAt: instantOf(raw.expiresAt) };
}

function released(value: unknown, keys: readonly string[]): ClaimReleasedResult {
  const raw = exact(value, keys);
  const result = { registrationId: registrationIdOf(raw.registrationId), claimId: claimIdOf(raw.claimId) };
  ensure(raw.released === true);
  return { ...result, released: true };
}

const known = (name: unknown): name is ClaimOperationId => typeof name === "string" && Object.prototype.hasOwnProperty.call(claimResultKeys, name);

/**
 * The shape-checked fresh copy of a success `value` of `operation`. Throws
 * `ClaimResultError` (`malformed_result`) for anything else, an unknown
 * operation included.
 */
export function claimResultOf<N extends ClaimOperationId>(operation: N, value: unknown): ClaimResults[N] {
  if (!known(operation)) throw malformed();
  const keys: readonly string[] = claimResultKeys[operation];
  const result = operation === "claim.acquire" || operation === "claim.renew" ? held(value, keys) : released(value, keys);
  return result as unknown as ClaimResults[N];
}

/**
 * The checked fresh copy of a success `value` of `operation` for the request
 * `input`, as the module comment describes. Throws `ClaimResultError` for a
 * refused result and the plain `Error` of `parseClaimInput` for an input that
 * does not parse or an unknown operation.
 */
export function parseClaimResult<N extends ClaimOperationId>(operation: N, input: ClaimInput<N>, value: unknown): ClaimResults[N] {
  // Parsing again also refuses an unknown operation, before the value is looked at.
  const request = parseClaimInput(operation, input) as ClaimInput<ClaimOperationId>;
  const result = claimResultOf(operation, value);
  const checked: ClaimHeldResult | ClaimReleasedResult = result;
  const agrees = checked.registrationId === request.registrationId
    && (!("claimId" in request) || checked.claimId === request.claimId)
    && (!("worktreePath" in request) || ("worktreePath" in checked && checked.worktreePath === request.worktreePath));
  if (!agrees) throw new ClaimResultError("mismatched_result");
  return result;
}
