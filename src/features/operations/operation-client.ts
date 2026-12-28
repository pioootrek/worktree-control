import {
  effectStates, errorCategories, errorCategoryStatus, retryDispositions,
  type ActorKind, type AuthenticationMode, type EffectState, type ErrorCategory, type RetryDisposition,
} from "@/shared/contracts/operations";
import { EVENTS_SUBSCRIBE } from "@/shared/contracts/event-operations";

/**
 * How the dashboard sends one operation: one same-origin `POST /api/operations/{id}`. The credential rules, the reading
 * of an answer and the errors of every family are here. Only the end of a tab's coordination session
 * (`coordination/tab-coordination.ts`) and the frames of the event stream (`events/event-stream.ts`) are handled beside it. The families that use it (the
 * project reads client, the account administration client, the Knowledge client) keep what an operation takes and
 * what its answer must say. It imports the operations contract only, never a controller module.
 *
 * The credential is explicit and exclusive, and is never stored here:
 * - `session`: the same-origin HttpOnly provider cookie, never a header;
 * - `installation`: the installation bearer (`wsi_…`) and no cookie;
 * - `open`: no credential at all and no cookie;
 * - `agent`: the agent bearer (`wts_…`) and no cookie.
 * A bearer that does not have its kind's exact grammar is never sent. There is no fallback to another credential, no
 * retry of a refused request and no redirect; nothing is cached.
 *
 * Every failure is an `OperationError`, which carries only a status, a fixed or released reason and the released
 * classification, never a body, a token or a cause. Cancellation rejects with the signal's reason. A 401 refuses by
 * its status: its body, which only names the reason, is awaited for at most one second from the headers.
 */

/** What a session sends its operations with. */
export type OperationCredential =
  | { kind: "session" }
  | { kind: "installation"; token: string }
  | { kind: "open" }
  | { kind: "agent"; token: string };

/**
 * A failed operation. `status` is the released status of a controller error, the
 * HTTP status of a refusal without a released error, or 0 when there was no
 * usable answer (a transport failure, a redirect, a malformed or mismatched
 * success, an input this client will not send). `reason` is the released
 * reason or one of this client's fixed reasons. `category` and `retry` are
 * null when the client has no answer to take them from, except for its own
 * retryable coordination failures (category `unavailable`, retry `retry`):
 * `coordination_capacity`, `coordination_lost` and the retryable
 * `coordination_unavailable` (see the project reads client).
 */
export class OperationError extends Error {
  readonly status: number;
  readonly reason: string;
  readonly category: ErrorCategory | null;
  readonly retry: RetryDisposition | null;
  /** A write's effect: released with its refusal, or `unknown` for an unclassified failure after it was sent; otherwise null. */
  readonly effect: EffectState | null;
  constructor(status: number, reason: string, category: ErrorCategory | null = null, retry: RetryDisposition | null = null,
    effect: EffectState | null = null) {
    super(`Operation failed (${reason}).`);
    this.name = "OperationError";
    this.status = status;
    this.reason = reason;
    this.category = category;
    this.retry = retry;
    this.effect = effect;
  }
}

/** The HTTP transport's response ceiling, in UTF-8 bytes. */
export const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * How long a 401's body may take to arrive, counted once from its headers. The status already ends the
 * session; the body only says why (such as `credential_in_open_mode`), so it is not waited for longer.
 */
const REFUSAL_BODY_BUDGET_MS = 1000;

/** The controller's bearer grammar (`classifyBearer`): exactly 105 characters. */
const INSTALLATION_TOKEN = /^wsi_[0-9a-f-]{36}_[0-9a-f]{64}$/;
const AGENT_TOKEN = /^wts_[0-9a-f-]{36}_[0-9a-f]{64}$/;
const ERROR_REASON = /^[a-z][a-z0-9_]{0,63}$/;
const JSON_TYPE = /^application\/json(?:\s*;\s*charset=utf-8)?$/i;

/** The runner's idempotency key grammar. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** Whether the controller accepts `key` as a write's idempotency key. */
export const isIdempotencyKey = (key: unknown): key is string => typeof key === "string" && IDEMPOTENCY_KEY.test(key);

/**
 * The credential of an installation token, or null when the text is not one in the controller's exact grammar: a token of
 * another kind (a pairing token, an agent or owner token, a typo) is refused here, before anything is sent.
 */
export function installationCredential(token: string): OperationCredential | null {
  return isBearer(token, INSTALLATION_TOKEN) ? { kind: "installation", token } : null;
}
const isBearer = (token: unknown, grammar: RegExp): token is string => typeof token === "string" && token.length === 105 && grammar.test(token);

/** What a credential must produce on the API listener (the acceptance table). */
export interface Expected { mode: AuthenticationMode; actor: ActorKind; fullAuthority: boolean }
export interface Prepared { kind: OperationCredential["kind"]; headers: Record<string, string>; credentials: RequestCredentials; expected: Expected }

export const localError = (reason: string) => new OperationError(0, reason);
export const malformed = () => localError("malformed_response");
export const mismatched = () => localError("mismatched_response");
export const fail = (error: OperationError = malformed()): never => { throw error; };

/** Reads the credential once; anything that is not exactly one of the four kinds is never sent. */
export function prepare(credential: OperationCredential): Prepared {
  const kind = (typeof credential === "object" && credential !== null ? (credential as { kind?: unknown }).kind : undefined) as
    OperationCredential["kind"] | undefined;
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  switch (kind) {
    case "session":
      return { kind, headers, credentials: "same-origin", expected: { mode: "better-auth", actor: "human", fullAuthority: false } };
    case "open":
      return { kind, headers, credentials: "omit", expected: { mode: "open", actor: "installation", fullAuthority: true } };
    case "installation": case "agent": {
      const token: unknown = (credential as { token?: unknown }).token;
      const grammar = kind === "installation" ? INSTALLATION_TOKEN : AGENT_TOKEN;
      if (!isBearer(token, grammar)) throw localError("invalid_credential");
      headers.Authorization = `Bearer ${token}`;
      return kind === "installation"
        ? { kind, headers, credentials: "omit", expected: { mode: "token", actor: "installation", fullAuthority: true } }
        : { kind, headers, credentials: "omit", expected: { mode: "better-auth", actor: "agent", fullAuthority: false } };
    }
    default:
      throw localError("invalid_credential");
  }
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
}
export function checkAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw abortReason(signal);
}

const STOPPED = Symbol("stopped");
type Stop = Promise<typeof STOPPED>;

/**
 * Settles with `STOPPED` once the 401 budget, started now, is spent or the caller cancels, whichever comes
 * first. It never rejects. `release` clears the timer and the abort listener; call it once the body is read.
 */
function refusalDeadline(signal: AbortSignal | undefined): { stopped: Stop; release: () => void } {
  let release: () => void = () => undefined;
  const stopped = new Promise<typeof STOPPED>(resolve => {
    const stop = () => resolve(STOPPED);
    const timer = setTimeout(stop, REFUSAL_BODY_BUDGET_MS);
    signal?.addEventListener("abort", stop, { once: true });
    release = () => { clearTimeout(timer); signal?.removeEventListener("abort", stop); };
    if (signal?.aborted) stop();
  });
  return { stopped, release };
}

/**
 * The body as text, or null when it is larger than the transport ceiling, not UTF-8, or `stopped` settled
 * first. A body read no further is cancelled without waiting for its source to settle the cancellation,
 * which it may never do; a read still pending then ends with the cancellation and is no longer looked at.
 */
async function boundedText(response: Response, stopped?: Stop, limit = MAX_RESPONSE_BYTES): Promise<string | null> {
  const body = response.body;
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abandon = () => { void reader.cancel().catch(() => undefined); return null; };
  for (;;) {
    // Racing attaches a handler to the read, so a read that fails after the race is lost never goes unhandled.
    const next = stopped ? await Promise.race([reader.read(), stopped]) : await reader.read();
    if (next === STOPPED) return abandon();
    const { done, value } = next;
    if (done) break;
    if (!ArrayBuffer.isView(value)) return abandon();
    size += value.byteLength;
    if (size > limit) return abandon();
    chunks.push(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    // A byte-order mark is kept, so JSON.parse refuses it like any other stray character.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch { return null; }
}

/**
 * The body as parsed JSON, or `undefined` when it is not JSON of an acceptable
 * size (at most `limit` bytes) and type. A body that breaks off is a transport
 * failure, except under a 401: the status alone is the controller's refusal,
 * so its body is treated as malformed and nothing of what arrived is read.
 * The same holds for a 401 body that is not complete when its budget runs
 * out. Cancellation, also while a 401 body is awaited, rejects with the
 * signal's reason.
 */
async function jsonBody(response: Response, signal: AbortSignal | undefined, limit = MAX_RESPONSE_BYTES): Promise<unknown> {
  // Only a 401 is bounded in time: every other answer keeps the transport's own behaviour.
  const deadline = response.status === 401 ? refusalDeadline(signal) : null;
  let raw: string | null;
  try { raw = await boundedText(response, deadline?.stopped, limit); } catch {
    checkAborted(signal);
    if (response.status === 401) return undefined;
    throw localError("transport_failed");
  } finally { deadline?.release(); }
  checkAborted(signal);
  if (raw === null || !JSON_TYPE.test(response.headers.get("Content-Type") ?? "")) return undefined;
  try { return JSON.parse(raw) as unknown; } catch { return undefined; }
}

/** A JSON object (never an array) with exactly these keys. */
export function exact(value: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw malformed();
  const keys = Object.keys(value);
  if (!required.every(key => keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) throw malformed();
  return value as Record<string, unknown>;
}

/**
 * The outcome rules every released error keeps (the controller's release check): an unknown effect is exactly the
 * `outcome_unknown` category; once execution began nothing is `busy` and no retry is safe; an effect that may have
 * happened, or whose cleanup is unconfirmed, is inspected before any retry.
 */
function keepsOutcomeRules(category: ErrorCategory, retry: RetryDisposition, effect: EffectState | null): boolean {
  if ((effect === "unknown") !== (category === "outcome_unknown")) return false;
  const began = effect !== null && effect !== "not_started";
  if (began && (category === "busy" || retry === "retry")) return false;
  return !((effect === "unknown" || effect === "cleanup_unconfirmed") && retry !== "inspect_first");
}

/**
 * The released error of a refusal, or null when the body is not one the
 * controller can release: the exact envelope and fields, closed vocabularies,
 * the category's own status equal to the answer's, and the outcome rules. A
 * read reports no effect. Nothing in a body that fails any of these is believed.
 */
function releasedError(body: unknown, httpStatus: number, mutation: boolean): OperationError | null {
  try {
    const { category, status, reason, retry, effect } = exact(exact(body, ["error"]).error, ["category", "status", "reason", "retry", "effect"]);
    if (!isOneOf(errorCategories, category) || !isOneOf(retryDispositions, retry)) return null;
    if (effect !== null && (!mutation || !isOneOf(effectStates, effect))) return null;
    if (status !== errorCategoryStatus[category] || status !== httpStatus) return null;
    if (typeof reason !== "string" || !ERROR_REASON.test(reason) || !keepsOutcomeRules(category, retry, effect)) return null;
    return new OperationError(status, reason, category, retry, effect);
  } catch { return null; }
}
const isOneOf = <T extends string>(allowed: readonly T[], value: unknown): value is T => (allowed as readonly unknown[]).includes(value);

/** A refusal without a released error: only the answer's own status is used, never what its body claims. */
function derivedError(status: number): OperationError {
  const category: ErrorCategory | null = status === 401 ? "unauthenticated" : status === 403 ? "forbidden" : status === 404 ? "not_found"
    : status === 413 ? "payload_too_large" : status === 429 ? "rate_limited" : status >= 500 && status <= 599 ? "unavailable" : null;
  const retry: RetryDisposition | null = category === "unauthenticated" ? "reauthenticate"
    : category === "unavailable" || category === "rate_limited" ? "retry" : category === null ? null : "none";
  return new OperationError(Number.isSafeInteger(status) && status >= 100 && status <= 599 ? status : 0, "malformed_error", category, retry);
}

/** The singleton request header that presents a coordination secret. */
const COORDINATION_HEADER = "Coordination-Session";

/** The header that carries a write's idempotency key; never sent with a read. */
const IDEMPOTENCY_HEADER = "Idempotency-Key";

/** One request under the credential's rules. */
const requestInit = (prepared: Prepared, headers: Record<string, string>, body: string, signal: AbortSignal | undefined): RequestInit => ({
  method: "POST",
  mode: "same-origin",
  cache: "no-store",
  // Only a session carries the HttpOnly cookie; bearer and open requests send no ambient credential at all.
  credentials: prepared.credentials,
  redirect: "error",
  // Not "no-referrer": under it a same-origin POST may carry `Origin: null` (Fetch, append a request
  // `Origin` header), which the cookie boundary refuses. "strict-origin" keeps the real Origin and limits
  // any Referer to the origin alone, never a path or query.
  referrerPolicy: "strict-origin",
  headers: { ...prepared.headers, ...headers },
  body,
  signal,
});

/**
 * Opens `events.subscribe`, the one operation that answers with a stream, and gives its response as it is: the caller
 * (`event-stream.ts`) reads the status and the frames. It never presents the tab's coordination session.
 */
export async function openEventStream(credential: OperationCredential, signal: AbortSignal): Promise<Response> {
  return fetch(`/api/operations/${EVENTS_SUBSCRIBE}`, requestInit(prepare(credential), { Accept: "text/event-stream" }, "{}", signal));
}

/**
 * One POST of one operation. Resolves with the parsed JSON of a 200 answer; never
 * follows a redirect. `presentation` adds `Coordination-Session` beside the credential; `mutation` admits a
 * refusal's effect state; `idempotencyKey` adds `Idempotency-Key`; `serialized` is the body when already encoded;
 * `responseBytes` is the operation's own answer bound, when it has one.
 */
export async function post(prepared: Prepared, operation: string,
  input: object,
  signal: AbortSignal | undefined,
  options: { presentation?: string; mutation?: boolean; idempotencyKey?: string; serialized?: string; responseBytes?: number } = {}): Promise<unknown> {
  checkAborted(signal);
  let response: Response;
  try {
    response = await fetch(`/api/operations/${operation}`, requestInit(prepared, {
      ...(options.presentation === undefined ? {} : { [COORDINATION_HEADER]: options.presentation }),
      ...(options.idempotencyKey === undefined ? {} : { [IDEMPOTENCY_HEADER]: options.idempotencyKey }),
    }, options.serialized ?? JSON.stringify(input), signal));
  } catch {
    checkAborted(signal);
    throw localError("transport_failed");
  }
  checkAborted(signal);
  const redirect = response.redirected || response.type === "opaqueredirect" || (response.status >= 300 && response.status <= 399);
  if (redirect || response.type === "opaque" || response.type === "error" || (response.ok && response.status !== 200)) {
    await response.body?.cancel().catch(() => undefined);
    throw localError(redirect ? "redirected" : "malformed_response");
  }
  const body = await jsonBody(response, signal, options.responseBytes);
  if (response.status !== 200) throw releasedError(body, response.status, options.mutation === true) ?? derivedError(response.status);
  return body === undefined ? fail() : body;
}

/** A plain JSON object (never an array) as the caller gave it. */
export function plainInput(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw localError("invalid_input");
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw localError("invalid_input");
  return value as Record<string, unknown>;
}

/**
 * A write failure the controller did not classify, after the request was sent: its effect is unknown. That
 * is no usable answer (status 0) and every refusal without a released error (`malformed_error`), whatever
 * its status: a torn or rewritten 4xx may follow the commit as well as precede it. A 401 among them stays a
 * 401, so the lost login is still reported. Nothing in it says that a retry is safe. A released refusal keeps its
 * own effect (null at a boundary).
 */
export function sentWriteFailure(error: unknown): unknown {
  if (!(error instanceof OperationError) || error.effect !== null) return error;
  if (error.status === 0 || error.reason === "malformed_error") {
    return new OperationError(error.status, error.reason, error.category, "inspect_first", "unknown");
  }
  return error;
}
