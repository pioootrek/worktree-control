import {
  ACCOUNT_LIST_LIMIT, ACCOUNT_TOKENS_LIMIT, accountId as parseAccountId, effectStates, errorCategories, errorCategoryStatus,
  isRole, projectId as parseProjectId, retryDispositions,
  type AccountCreateResult, type AccountDetail, type AccountDisableResult, type AccountEnrollment, type AccountGetResult, type AccountId,
  type AccountKind, type AccountListResult, type AccountProjectRoles, type AccountRoles, type AccountStatus, type AccountSummary,
  type AccountTokenSummary, type EffectState, type ErrorCategory, type PublicOperationError, type RetryDisposition,
} from "@/shared/contracts/operations";

/**
 * The one typed browser client of the four account administration operations
 * (`account.list`, `account.get`, `account.create`, `account.disable`; D3-1a,
 * dispositions 3.11 and 4.8). Both the account-mode dashboard and the
 * installation dashboard use it; it is the only browser module that imports
 * the operations contract.
 *
 * The credential is explicit and exclusive:
 * - `session`: the same-origin HttpOnly provider cookie, never a header;
 * - `installation`: the installation bearer (`wsi_…`) and nothing else;
 * - `open`: no credential at all.
 * There is no owner token, product header, Knowledge credential or fallback.
 * Nothing here retries: a mutation is sent once per call, and an explicit
 * retry of the same intent passes the same idempotency key.
 */

export {
  ACCOUNT_LIST_LIMIT, ACCOUNT_TOKENS_LIMIT,
  type AccountCreateResult, type AccountDetail, type AccountDisableResult, type AccountEnrollment, type AccountGetResult, type AccountId,
  type AccountKind, type AccountListResult, type AccountProjectRoles, type AccountRoles, type AccountStatus, type AccountSummary,
  type AccountTokenSummary, type EffectState, type ErrorCategory, type PublicOperationError, type RetryDisposition,
};

export type AccountAdminCredential =
  | { kind: "session" }
  | { kind: "installation"; token: string }
  | { kind: "open" };

export type AccountOperationId = "account.list" | "account.get" | "account.create" | "account.disable";

const INSTALLATION_TOKEN = /^wsi_[A-Za-z0-9._~+/=-]{1,4096}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
const REASON = /^[a-z0-9_]{1,80}$/;

/**
 * The credential the installation dashboard may use, or null when it holds
 * none that may administer accounts (a Knowledge, agent or legacy product
 * token): such a credential is never sent here.
 */
export function installationCredential(token: string, openAccess: string): AccountAdminCredential | null {
  if (token === openAccess) return { kind: "open" };
  return INSTALLATION_TOKEN.test(token) ? { kind: "installation", token } : null;
}

/** One stable key per user intent; an explicit retry of that intent reuses it. */
export function newIntentKey(): string {
  return crypto.randomUUID();
}

/** The released public error of an operation, or one the client derived from a transport failure or a malformed answer. */
export class AccountOperationError extends Error {
  readonly category: ErrorCategory;
  readonly status: number;
  readonly reason: string;
  readonly retry: RetryDisposition;
  readonly effect: EffectState | null;
  constructor(error: PublicOperationError) {
    super(`Account operation failed (${error.category}/${error.reason}).`);
    this.name = "AccountOperationError";
    this.category = error.category;
    this.status = error.status;
    this.reason = error.reason;
    this.retry = error.retry;
    this.effect = error.effect;
  }
}

const mutation = (operation: AccountOperationId) => operation === "account.create" || operation === "account.disable";

/** A failure whose effect is not known to be absent: the user must inspect before any retry. */
function unknownOutcome(reason: string): AccountOperationError {
  return new AccountOperationError({ category: "outcome_unknown", status: errorCategoryStatus.outcome_unknown, reason, retry: "inspect_first", effect: "unknown" });
}

function parsePublicError(value: unknown, httpStatus: number): PublicOperationError | null {
  if (typeof value !== "object" || value === null) return null;
  const error = (value as { error?: unknown }).error;
  if (typeof error !== "object" || error === null) return null;
  const { category, status, reason, retry, effect } = error as Record<string, unknown>;
  if (!(errorCategories as readonly unknown[]).includes(category)) return null;
  // The envelope's status is the answer's own status; a different one is not a released error.
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 599 || status !== httpStatus) return null;
  if (typeof reason !== "string" || !REASON.test(reason)) return null;
  if (!(retryDispositions as readonly unknown[]).includes(retry)) return null;
  if (effect !== null && !(effectStates as readonly unknown[]).includes(effect)) return null;
  return { category: category as ErrorCategory, status, reason, retry: retry as RetryDisposition, effect: effect as EffectState | null };
}

/**
 * A non-2xx answer without the released envelope (a proxy page, a truncated
 * body). For a read it is a plain failure. For a mutation nothing in it proves
 * that no effect happened: the effect stays unknown and nothing claims a
 * retry is safe. A 401 or 403 keeps its category so the session or the
 * authority is still treated as lost, but never as a refusal before effects.
 */
function derivedError(operation: AccountOperationId, status: number): AccountOperationError {
  const category: ErrorCategory = status === 401 ? "unauthenticated" : status === 403 ? "forbidden" : status === 404 ? "not_found"
    : status === 429 ? "rate_limited" : "unavailable";
  if (mutation(operation)) {
    if (category !== "unauthenticated" && category !== "forbidden") return unknownOutcome("malformed_error");
    return new AccountOperationError({ category, status, reason: "malformed_error", retry: "inspect_first", effect: "unknown" });
  }
  const retry: RetryDisposition = category === "unauthenticated" ? "reauthenticate" : category === "unavailable" || category === "rate_limited" ? "retry" : "none";
  return new AccountOperationError({ category, status, reason: "malformed_error", retry, effect: null });
}

class Malformed extends Error {}
const fail = (): never => { throw new Malformed("malformed account answer"); };
const object = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : fail());
const text = (value: unknown, max = 512): string => (typeof value === "string" && value.length > 0 && value.length <= max ? value : fail());
const instant = (value: unknown): string => {
  const raw = text(value, 64);
  return Number.isFinite(Date.parse(raw)) ? raw : fail();
};
const nullableInstant = (value: unknown): string | null => (value === null ? null : instant(value));
const bool = (value: unknown): boolean => (typeof value === "boolean" ? value : fail());
const count = (value: unknown): number => (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : fail());
const brandedAccountId = (value: unknown): AccountId => { try { return parseAccountId(value); } catch { return fail(); } };
const array = (value: unknown, max: number): unknown[] => (Array.isArray(value) && value.length <= max ? value : fail());
const kindOf = (value: unknown): AccountKind => (value === "human" || value === "agent" ? value : fail());

function parseToken(value: unknown): AccountTokenSummary {
  const token = object(value);
  const status = token.status === "active" || token.status === "revoked" ? token.status : fail();
  // A label may be empty; it is bounded, never rendered as markup.
  const label = typeof token.label === "string" && token.label.length <= 512 ? token.label : fail();
  return {
    tokenId: text(token.tokenId, 160), label, status,
    createdAt: instant(token.createdAt), expiresAt: nullableInstant(token.expiresAt), revokedAt: nullableInstant(token.revokedAt),
  };
}

function parseSummary(value: unknown): AccountSummary {
  const account = object(value);
  const kind = kindOf(account.kind);
  const status: AccountStatus = account.status === "active" || account.status === "disabled" ? account.status : fail();
  const enrollment: AccountEnrollment | null = kind === "agent"
    ? (account.enrollment === null ? null : fail())
    : (account.enrollment === "absent" || account.enrollment === "active" || account.enrollment === "revoked" ? account.enrollment : fail());
  const tokens = array(account.tokens, ACCOUNT_TOKENS_LIMIT).map(parseToken);
  if (kind === "human" && tokens.length > 0) fail();
  return { accountId: brandedAccountId(account.accountId), kind, status, enrollment, tokens, tokensTruncated: bool(account.tokensTruncated) };
}

function parseRoles(value: unknown): AccountRoles {
  const roles = object(value);
  const installation = array(roles.installation, 1).map(role => (role === "admin" ? "admin" as const : fail()));
  const projects = array(roles.projects, 5001).map((entry): AccountProjectRoles => {
    const item = object(entry);
    const project = (() => { try { return parseProjectId(item.projectId); } catch { return fail(); } })();
    const held = array(item.roles, 5).map(role => (isRole(role) && role !== "admin" ? role : fail()));
    return { projectId: project, roles: held.length ? held : fail() };
  });
  return { installation, projects };
}

function parseResult(operation: AccountOperationId, value: unknown): unknown {
  const body = object(value);
  switch (operation) {
    case "account.list": {
      const items = array(body.items, ACCOUNT_LIST_LIMIT).map(parseSummary);
      const nextCursor = body.nextCursor === null ? null : text(body.nextCursor, 160);
      return { items, nextCursor } satisfies AccountListResult;
    }
    case "account.get":
      return { account: { ...parseSummary(body.account), roles: parseRoles(object(body.account).roles) } } satisfies AccountGetResult;
    case "account.create": {
      const account = parseSummary(body.account);
      // A created account holds no token, role or enrollment and starts active.
      if (account.status !== "active" || account.tokens.length || account.tokensTruncated || (account.kind === "human" && account.enrollment !== "absent")) fail();
      return { account } satisfies AccountCreateResult;
    }
    case "account.disable": {
      const account = object(body.account);
      return {
        account: { accountId: brandedAccountId(account.accountId), kind: kindOf(account.kind), status: account.status === "disabled" ? "disabled" : fail() },
        changed: bool(body.changed), revokedTokens: count(body.revokedTokens), reclaimedSessions: count(body.reclaimedSessions),
        sessionsRemaining: bool(body.sessionsRemaining),
      } satisfies AccountDisableResult;
    }
  }
}

function headersFor(credential: AccountAdminCredential, key: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  if (credential.kind === "installation") {
    if (!INSTALLATION_TOKEN.test(credential.token)) throw new TypeError("Only an installation token may administer accounts.");
    headers.Authorization = `Bearer ${credential.token}`;
  }
  if (key !== undefined) {
    if (!IDEMPOTENCY_KEY.test(key)) throw new TypeError("Invalid idempotency key.");
    headers["Idempotency-Key"] = key;
  }
  return headers;
}

/**
 * One POST of one operation; resolves only with a validated, field-copied
 * result that `matches` the request (the requested account, the chosen kind).
 * An answer about anything else is malformed: for a mutation its effect is
 * unknown. An abort rejects with the AbortError.
 */
async function send<T>(credential: AccountAdminCredential, operation: AccountOperationId, input: unknown,
  options: { key?: string; signal?: AbortSignal; matches?: (result: T) => boolean }): Promise<T> {
  const headers = headersFor(credential, options.key);
  let response: Response;
  try {
    response = await fetch(`/api/operations/${operation}`, {
      method: "POST",
      cache: "no-store",
      // Account mode carries the HttpOnly cookie; the bearer and open modes send no ambient credential at all.
      credentials: credential.kind === "session" ? "same-origin" : "omit",
      redirect: "error",
      headers,
      body: JSON.stringify(input),
      signal: options.signal,
    });
  } catch (cause) {
    if (options.signal?.aborted) throw cause;
    // The request may have reached the server; a mutation's outcome is then unknown.
    if (mutation(operation)) throw unknownOutcome("transport_failed");
    throw new AccountOperationError({ category: "unavailable", status: 503, reason: "transport_failed", retry: "retry", effect: null });
  }
  let body: unknown;
  try { body = await response.json(); } catch (cause) {
    if (options.signal?.aborted) throw cause;
    body = undefined;
  }
  if (!response.ok) {
    const error = parsePublicError(body, response.status);
    throw error ? new AccountOperationError(error) : derivedError(operation, response.status);
  }
  let result: T;
  try { result = parseResult(operation, body) as T; } catch {
    if (mutation(operation)) throw unknownOutcome("malformed_response");
    throw new AccountOperationError({ category: "internal", status: 500, reason: "malformed_response", retry: "none", effect: null });
  }
  if (options.matches && !options.matches(result)) {
    if (mutation(operation)) throw unknownOutcome("mismatched_response");
    throw new AccountOperationError({ category: "internal", status: 500, reason: "mismatched_response", retry: "none", effect: null });
  }
  return result;
}

/** The typed operations for one credential. Reads take no key; each mutation takes the caller's intent key. */
export function accountOperations(credential: AccountAdminCredential) {
  return {
    list: (input: { cursor?: string | null; limit?: number }, signal?: AbortSignal) =>
      send<AccountListResult>(credential, "account.list", {
        ...(input.limit !== undefined ? { limit: input.limit } : {}),
        ...(input.cursor ? { cursor: input.cursor } : {}),
      }, { signal }),
    get: (accountId: AccountId, signal?: AbortSignal) => send<AccountGetResult>(credential, "account.get", { accountId },
      { signal, matches: result => result.account.accountId === accountId }),
    create: (input: { kind: AccountKind }, key: string, signal?: AbortSignal) =>
      send<AccountCreateResult>(credential, "account.create", { kind: input.kind },
        { key, signal, matches: result => result.account.kind === input.kind }),
    disable: (accountId: AccountId, key: string, signal?: AbortSignal) =>
      send<AccountDisableResult>(credential, "account.disable", { accountId },
        { key, signal, matches: result => result.account.accountId === accountId }),
  };
}
export type AccountOperations = ReturnType<typeof accountOperations>;

export const isAbort = (cause: unknown) => cause instanceof DOMException && cause.name === "AbortError";
export const isOperationError = (cause: unknown): cause is AccountOperationError => cause instanceof AccountOperationError;
/** The credential is no longer valid (expired, revoked, signed out or a disabled account). */
export const isUnauthenticated = (cause: unknown) => isOperationError(cause) && cause.category === "unauthenticated";
/** Open and token installations: account administration is disabled by mode, not by the caller's rights. */
export const isAccountsDisabled = (cause: unknown) => isOperationError(cause) && cause.reason === "accounts_not_enabled";
/** Current authority refuses the caller (a missing permission or an agent), as opposed to a stale login. */
export const isForbidden = (cause: unknown) => isOperationError(cause) && cause.category === "forbidden";
export const isLoginStale = (cause: unknown) => isOperationError(cause) && cause.category === "login_stale";
export const isLastAdmin = (cause: unknown) => isOperationError(cause) && cause.reason === "last_admin";
export const isAccountNotFound = (cause: unknown) => isOperationError(cause) && cause.category === "not_found" && cause.reason === "account_not_found";
/** The effect may have happened: never retried blindly; the user inspects first, and an explicit retry reuses the intent key. */
export const mayHaveTakenEffect = (cause: unknown) => isOperationError(cause)
  && (cause.category === "outcome_unknown" || cause.effect === "committed" || cause.effect === "unknown" || cause.effect === "cleanup_unconfirmed");
/** The server states that the effect happened (its cleanup may still be unconfirmed); an unknown effect is not confirmation. */
export const tookEffect = (cause: unknown) => isOperationError(cause) && (cause.effect === "committed" || cause.effect === "cleanup_unconfirmed");
/** The same key is still running or its first attempt ended without a known outcome. */
export const isRequestInProgress = (cause: unknown) => isOperationError(cause) && cause.reason === "request_in_progress";
