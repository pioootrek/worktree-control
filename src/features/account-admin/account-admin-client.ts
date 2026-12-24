import {
  ACCOUNT_LIST_LIMIT, ACCOUNT_PASSWORD_MAX_LENGTH, ACCOUNT_PASSWORD_MIN_LENGTH, ACCOUNT_PROVIDER_TEXT_LENGTH, ACCOUNT_TOKENS_LIMIT, ROLE_LIST_LIMIT,
  accountId as parseAccountId, effectStates, errorCategories, errorCategoryStatus, isProjectRole, isRole, isRoleRevision,
  projectId as parseProjectId, projectPermissions, projectRoles, retryDispositions, roleDefinitions, roles as contractRoles,
  type AccountCreateResult, type AccountDetail, type AccountDisableResult, type AccountEnrollInput, type AccountEnrollment, type AccountGetResult,
  type AccountId, type AccountKind, type AccountListResult, type AccountProjectRoles, type AccountProviderReceipt, type AccountRecoverInput,
  type AccountRoles, type AccountStatus, type AccountSummary, type AccountTokenIssueInput, type AccountTokenIssueResult, type AccountTokenReceipt,
  type AccountTokenRevokeInput, type AccountTokenRevokeResult, type AccountTokenSummary, type AdminRoleChangeInput, type EffectState,
  type ErrorCategory, type ProjectId, type ProjectPermission, type ProjectRole, type PublicOperationError, type RetryDisposition, type Role, type RoleChangeInput,
  type RoleChangeResult, type RoleListItem, type RoleListResult, type RoleRevision,
} from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";

/**
 * The one typed browser client of the account and role administration
 * operations: `account.list`, `account.get`, `account.create`,
 * `account.disable` (D3-1a), `role.list`, `role.grant`, `role.revoke`,
 * `admin_role.grant`, `admin_role.revoke` (D3-1b; dispositions 3.11 and 4.8),
 * `account.token_issue`, `account.token_revoke` (D3-1c; dispositions
 * 3.11 and 4.3) and `account.enroll`, `account.recover` (D3-1d; dispositions
 * 3.11, 4.3 and 4.8).
 * Both the account-mode dashboard and the installation dashboard use it. It
 * and the project reads client (`features/projects/project-reads-client.ts`)
 * are the only browser modules that import the operations contract.
 *
 * The credential is explicit and exclusive:
 * - `session`: the same-origin HttpOnly provider cookie, never a header;
 * - `installation`: the installation bearer (`wsi_…`) and nothing else;
 * - `open`: no credential at all.
 * There is no owner token, product header, Knowledge credential or fallback.
 * Nothing here retries: a mutation is sent once per call, and an explicit
 * retry of the same intent passes the same idempotency key (for a token issue,
 * with the same input through `retryTokenIssue`).
 *
 * An issued agent token is the only secret this client receives. It is
 * returned to the caller once, field-copied from a validated answer, and is
 * never placed in an error, a URL, a header or any storage here.
 *
 * A password is the only secret this client sends: in the JSON body of one
 * `account.enroll` or `account.recover` request, exactly as the user typed it
 * (never trimmed or normalized), and nowhere else. A validation error names
 * the field, never its value; the answer is a receipt of IDs only.
 */

export {
  ACCOUNT_LIST_LIMIT, ACCOUNT_TOKENS_LIMIT, ROLE_LIST_LIMIT, projectRoles,
  type AccountCreateResult, type AccountDetail, type AccountDisableResult, type AccountEnrollInput, type AccountEnrollment, type AccountGetResult,
  type AccountId, type AccountKind, type AccountListResult, type AccountProjectRoles, type AccountProviderReceipt, type AccountRecoverInput,
  type AccountRoles, type AccountStatus, type AccountSummary, type AccountTokenIssueInput, type AccountTokenIssueResult, type AccountTokenReceipt,
  type AccountTokenRevokeInput, type AccountTokenRevokeResult, type AccountTokenSummary, type AdminRoleChangeInput, type EffectState,
  type ErrorCategory, type ProjectId, type ProjectPermission, type ProjectRole, type PublicOperationError, type RetryDisposition, type Role, type RoleChangeInput,
  type RoleChangeResult, type RoleListItem, type RoleListResult, type RoleRevision,
};

export type AccountAdminCredential =
  | { kind: "session" }
  | { kind: "installation"; token: string }
  | { kind: "open" };

export type AccountOperationId = "account.list" | "account.get" | "account.create" | "account.disable"
  | "role.list" | "role.grant" | "role.revoke" | "admin_role.grant" | "admin_role.revoke"
  | "account.token_issue" | "account.token_revoke" | "account.enroll" | "account.recover";

/** Whether `account.recover` keeps the account's verification code and passkeys (the default) or removes them. */
export type RecoveryFactors = NonNullable<AccountRecoverInput["factors"]>;

const INSTALLATION_TOKEN = /^wsi_[A-Za-z0-9._~+/=-]{1,4096}$/;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** A released error reason, by the controller's own rule. */
const ERROR_REASON = /^[a-z][a-z0-9_]{0,63}$/;
/** A token ID as input and as released: a lowercase UUID, the middle part of the token itself. */
const TOKEN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** An agent token: `wts_<token ID>_<64 lowercase hexadecimal digits>`. */
const AGENT_TOKEN = /^wts_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[0-9a-f]{64}$/;
const CANONICAL_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const LOCAL_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?$/;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** A deliberately simple address: one `@` with no whitespace on either side; the provider decides the rest. */
const EMAIL = /^[^\s@]+@[^\s@]+$/;
/** The provider revision of an enrollment or recovery receipt: 32 lowercase hexadecimal digits. */
const PROVIDER_REVISION = /^[0-9a-f]{32}$/;

/** Most UTF-16 code units of an enrollment email or name, after trimming. */
export const ENROLLMENT_TEXT_MAX = ACCOUNT_PROVIDER_TEXT_LENGTH;
/** Fewest and most UTF-16 code units of a password, counted exactly as typed. */
export const PASSWORD_MIN = ACCOUNT_PASSWORD_MIN_LENGTH;
export const PASSWORD_MAX = ACCOUNT_PASSWORD_MAX_LENGTH;

/** Why an enrollment email or name cannot be sent, judged on the value as it would be sent. */
export type EnrollmentTextProblem = "required" | "length" | "control" | "format";
/** Why a password cannot be sent. */
export type PasswordProblem = "short" | "long" | "surrogate";

/** The email as it is sent: trimmed and in lowercase. */
export const enrollmentEmail = (value: string) => value.trim().toLowerCase();
/** The name as it is sent: trimmed. */
export const enrollmentName = (value: string) => value.trim();
const textProblem = (value: string): EnrollmentTextProblem | null => {
  if (!value) return "required";
  if (value.length > ENROLLMENT_TEXT_MAX) return "length";
  return CONTROL_CHARACTER.test(value) || LONE_SURROGATE.test(value) ? "control" : null;
};
/** Why the typed email cannot be sent, or null when its normalized form can. */
export function emailProblem(typed: string): EnrollmentTextProblem | null {
  const email = enrollmentEmail(typed);
  return textProblem(email) ?? (EMAIL.test(email) ? null : "format");
}
/** Why the typed name cannot be sent, or null when its trimmed form can. */
export function nameProblem(typed: string): EnrollmentTextProblem | null {
  return textProblem(enrollmentName(typed));
}
/** Why a password cannot be sent, or null when it can. It is never trimmed: every code unit counts. */
export function passwordProblem(password: string): PasswordProblem | null {
  if (password.length < PASSWORD_MIN) return "short";
  if (password.length > PASSWORD_MAX) return "long";
  return LONE_SURROGATE.test(password) ? "surrogate" : null;
}

/** The label the server gives a token issued without one. */
export const DEFAULT_TOKEN_LABEL = "Agent token";
/** Most UTF-16 code units of a token label, after trimming. */
export const TOKEN_LABEL_MAX = 120;

/**
 * Why a label the user typed cannot label a token, or null when it can. It is
 * judged after trimming, as it is sent; an empty label is valid and means the
 * server's default.
 */
export function tokenLabelProblem(value: string): "length" | "control" | null {
  const label = value.trim();
  if (label.length > TOKEN_LABEL_MAX) return "length";
  return CONTROL_CHARACTER.test(label) || LONE_SURROGATE.test(label) ? "control" : null;
}
/** A canonical UTC instant, `YYYY-MM-DDTHH:mm:ss.sssZ`, naming a real time. */
export function isCanonicalInstant(value: unknown): value is string {
  if (typeof value !== "string" || !CANONICAL_INSTANT.test(value)) return false;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value;
}
/**
 * The canonical UTC instant of a `datetime-local` value (the user's local
 * time), or null when it names none or one outside the canonical range.
 */
export function localInstant(value: string): string | null {
  if (!LOCAL_DATE_TIME.test(value)) return null;
  // A date-time without an offset is local time.
  const time = new Date(value).getTime();
  if (!Number.isFinite(time)) return null;
  const instant = new Date(time).toISOString();
  return isCanonicalInstant(instant) ? instant : null;
}
/** An issue result that delivers the token; a replayed receipt has no `token` key. */
export const deliversToken = (result: AccountTokenIssueResult): result is AccountTokenReceipt & { token: string } => "token" in result;

/**
 * The credential the installation dashboard may use, or null when it holds
 * none that may administer accounts (a Knowledge, agent or legacy product
 * token): such a credential is never sent here.
 */
export function installationCredential(token: string, openAccess: string): AccountAdminCredential | null {
  if (token === openAccess) return { kind: "open" };
  return INSTALLATION_TOKEN.test(token) ? { kind: "installation", token } : null;
}

/** A typed account ID, or null when the text is not one (surrounding whitespace is not trimmed: an ID is exact). */
export function toAccountId(value: string): AccountId | null {
  try { return parseAccountId(value); } catch { return null; }
}
/** A typed durable project ID, or null when the text is not one. */
export function toProjectId(value: string): ProjectId | null {
  try { return parseProjectId(value); } catch { return null; }
}
/** Which account kind may hold a project role: `maintainer` only a human, `executor` only an agent. */
export function roleRecipient(role: ProjectRole): "any" | AccountKind {
  return roleDefinitions[role].recipient;
}
/**
 * Whether an account of this kind may be granted the role. It restricts
 * granting only: a stored role of another kind is still released by
 * `role.list` and `account.get` so it can be revoked, and it gives no
 * authority.
 */
export function recipientAccepts(role: Role, kind: AccountKind): boolean {
  const recipient = roleDefinitions[role].recipient;
  return recipient === "any" || recipient === kind;
}
/**
 * What these project roles let an active account of this kind do on the
 * project, in the contract's order. A role its kind cannot hold gives nothing.
 */
export function rolePermissions(held: readonly ProjectRole[], kind: AccountKind): ProjectPermission[] {
  const given = new Set<string>(held.filter(role => recipientAccepts(role, kind)).flatMap(role => roleDefinitions[role].permissions));
  return projectPermissions.filter(permission => given.has(permission));
}
/**
 * Project roles that let the holder widen access or read secrets: `maintainer`
 * grants roles on the project, `secrets` reads and writes its secrets. Granting
 * one, or taking one's own `maintainer` away, needs a typed confirmation.
 */
export const isSensitiveProjectRole = (role: ProjectRole) => role === "maintainer" || role === "secrets";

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

const mutation = (operation: AccountOperationId) => operation !== "account.list" && operation !== "account.get" && operation !== "role.list";

/** A failure whose effect is not known to be absent: the user must inspect before any retry. */
function unknownOutcome(reason: string): AccountOperationError {
  return new AccountOperationError({ category: "outcome_unknown", status: errorCategoryStatus.outcome_unknown, reason, retry: "inspect_first", effect: "unknown" });
}

/** The released failure body is `{ error }` and its error has exactly these fields, as the controller releases them. */
const ENVELOPE_KEYS: readonly string[] = ["error"];
const ERROR_KEYS: readonly string[] = ["category", "status", "reason", "retry", "effect"];
/** A JSON object (never an array) with exactly these keys. */
const withKeys = (value: unknown, keys: readonly string[]): value is Record<string, unknown> => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const own = Object.keys(value);
  return own.length === keys.length && own.every(key => keys.includes(key));
};

/**
 * The outcome rules every released error keeps (the controller's release
 * check): an unknown effect is exactly the `outcome_unknown` category; once
 * execution began nothing is `busy` and no retry is safe; an effect that may
 * have happened, or whose cleanup is unconfirmed, is inspected before any
 * retry. An error that breaks one is not one the controller can release.
 */
function keepsOutcomeRules({ category, retry, effect }: PublicOperationError): boolean {
  if ((effect === "unknown") !== (category === "outcome_unknown")) return false;
  const began = effect !== null && effect !== "not_started";
  if (began && (category === "busy" || retry === "retry")) return false;
  return !((effect === "unknown" || effect === "cleanup_unconfirmed") && retry !== "inspect_first");
}

/**
 * The released error of a non-2xx answer, or null when the body is not one the
 * controller can release: the exact envelope and fields, closed vocabularies,
 * the category's own status (which is also the answer's status) and the
 * outcome rules. Nothing in a body that fails any of these is believed.
 */
function parsePublicError(value: unknown, httpStatus: number): PublicOperationError | null {
  if (!withKeys(value, ENVELOPE_KEYS)) return null;
  const error = value.error;
  if (!withKeys(error, ERROR_KEYS)) return null;
  const { category, status, reason, retry, effect } = error;
  if (typeof category !== "string" || !(errorCategories as readonly string[]).includes(category)) return null;
  // The status is the category's own and the answer's own; any other pairing is not a released error.
  if (typeof status !== "number" || status !== errorCategoryStatus[category as ErrorCategory] || status !== httpStatus) return null;
  if (typeof reason !== "string" || !ERROR_REASON.test(reason)) return null;
  if (typeof retry !== "string" || !(retryDispositions as readonly string[]).includes(retry)) return null;
  if (effect !== null && (typeof effect !== "string" || !(effectStates as readonly string[]).includes(effect))) return null;
  const released: PublicOperationError = {
    category: category as ErrorCategory, status, reason, retry: retry as RetryDisposition, effect: effect as EffectState | null,
  };
  return keepsOutcomeRules(released) ? released : null;
}

/**
 * A non-2xx answer without a released error (a proxy page, a truncated body,
 * an envelope the controller cannot release); only the answer's own status is
 * used, never anything the body claims. For a read it is a plain failure.
 * For a mutation nothing in it proves that no effect happened: the effect
 * stays unknown and nothing claims a retry is safe. A 401 or 403 keeps its category so the session or the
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
/** A released account ID: never the reserved operator author, which is not an account. */
const brandedAccountId = (value: unknown): AccountId => {
  if (value === OPERATOR_PRINCIPAL_ID) fail();
  try { return parseAccountId(value); } catch { return fail(); }
};
/** An answer object with exactly these keys: every required one, at most the optional ones, nothing else. */
const exactKeys = (body: Record<string, unknown>, required: readonly string[], optional: readonly string[] = []) => {
  const keys = Object.keys(body);
  if (!required.every(key => keys.includes(key)) || keys.some(key => !required.includes(key) && !optional.includes(key))) fail();
};
const array = (value: unknown, max: number): unknown[] => (Array.isArray(value) && value.length <= max ? value : fail());
const kindOf = (value: unknown): AccountKind => (value === "human" || value === "agent" ? value : fail());
const statusOf = (value: unknown): AccountStatus => (value === "active" || value === "disabled" ? value : fail());
const brandedProjectId = (value: unknown): ProjectId => { try { return parseProjectId(value); } catch { return fail(); } };
const revisionOf = (value: unknown): RoleRevision => (isRoleRevision(value) ? value : fail());
/** Roles as the contract releases them: distinct, in its role order, never empty. */
function orderedRoles<R extends Role>(value: unknown, max: number, accept: (role: unknown) => role is R): R[] {
  const held = array(value, max).map(role => (accept(role) ? role : fail()));
  if (!held.length) fail();
  held.forEach((role, index) => { if (index > 0 && contractRoles.indexOf(held[index - 1]!) >= contractRoles.indexOf(role)) fail(); });
  return held;
}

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
  const status = statusOf(account.status);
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
    return { projectId: brandedProjectId(item.projectId), roles: orderedRoles(item.roles, projectRoles.length, isProjectRole) };
  });
  // Sorted by project ID, each project once.
  projects.forEach((entry, index) => { if (index > 0 && !(projects[index - 1]!.projectId < entry.projectId)) fail(); });
  return { installation, projects };
}

function parseRoleItem(value: unknown): RoleListItem {
  const item = object(value);
  const kind = kindOf(item.kind);
  // A stored role the kind may not be granted is still released, for cleanup; it gives no authority.
  const held = orderedRoles(item.roles, projectRoles.length, isProjectRole);
  return { accountId: brandedAccountId(item.accountId), kind, status: statusOf(item.status), roles: held };
}

function parseRoleChange(value: unknown): RoleChangeResult {
  const body = object(value);
  const projectId = body.projectId === null ? null : brandedProjectId(body.projectId);
  const role = isRole(body.role) ? body.role : fail();
  // The installation role has no project; a project role always names one.
  if ((role === "admin") !== (projectId === null)) fail();
  return { projectId, accountId: brandedAccountId(body.accountId), role, granted: bool(body.granted), changed: bool(body.changed), revision: revisionOf(body.revision) };
}

function parseResult(operation: AccountOperationId, value: unknown): unknown {
  const body = object(value);
  switch (operation) {
    case "account.list": {
      const items = array(body.items, ACCOUNT_LIST_LIMIT).map(parseSummary);
      // The cursor is the page's last account ID as released, so never the reserved operator author.
      const nextCursor = body.nextCursor === null ? null : body.nextCursor === OPERATOR_PRINCIPAL_ID ? fail() : text(body.nextCursor, 160);
      return { items, nextCursor } satisfies AccountListResult;
    }
    case "account.get": {
      const account = object(body.account);
      // Stored roles as they are, also one the kind may not be granted (an agent's `admin` or `maintainer`, a
      // human's `executor`): released for cleanup, they give no authority.
      const detail: AccountDetail = { ...parseSummary(account), roles: parseRoles(account.roles), adminRevision: revisionOf(account.adminRevision) };
      return { account: detail } satisfies AccountGetResult;
    }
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
    case "role.list": {
      const items = array(body.items, ROLE_LIST_LIMIT).map(parseRoleItem);
      // Sorted by account ID, each account once.
      items.forEach((item, index) => { if (index > 0 && !(items[index - 1]!.accountId < item.accountId)) fail(); });
      // The cursor is a released account ID (never the reserved operator author): the next page starts after it.
      const nextCursor = body.nextCursor === null ? null : brandedAccountId(body.nextCursor);
      return { projectId: brandedProjectId(body.projectId), revision: revisionOf(body.revision), items, nextCursor } satisfies RoleListResult;
    }
    case "role.grant": case "role.revoke": case "admin_role.grant": case "admin_role.revoke":
      return parseRoleChange(body);
    case "account.token_issue": {
      // The receipt, plus the token only when this answer delivers it; nothing else is released.
      exactKeys(body, ["accountId", "tokenId", "expiresAt"], ["token"]);
      const tokenId = typeof body.tokenId === "string" && TOKEN_ID.test(body.tokenId) ? body.tokenId : fail();
      const expiresAt = body.expiresAt === null ? null : isCanonicalInstant(body.expiresAt) ? body.expiresAt : fail();
      const receipt: AccountTokenReceipt = { accountId: brandedAccountId(body.accountId), tokenId, expiresAt };
      if (!Object.keys(body).includes("token")) return receipt satisfies AccountTokenIssueResult;
      // The token names the token ID it was issued under; any other one is not this token.
      const token = typeof body.token === "string" ? body.token : fail();
      if (AGENT_TOKEN.exec(token)?.[1] !== tokenId) fail();
      return { ...receipt, token } satisfies AccountTokenIssueResult;
    }
    case "account.token_revoke": {
      exactKeys(body, ["accountId", "tokenId", "changed"]);
      const tokenId = typeof body.tokenId === "string" && TOKEN_ID.test(body.tokenId) ? body.tokenId : fail();
      return { accountId: brandedAccountId(body.accountId), tokenId, changed: bool(body.changed) } satisfies AccountTokenRevokeResult;
    }
    case "account.enroll": case "account.recover": {
      // A secret-safe receipt: the account and the provider revision, nothing else (never an email, name or password).
      exactKeys(body, ["accountId", "revision"]);
      const revision = typeof body.revision === "string" && PROVIDER_REVISION.test(body.revision) ? body.revision : fail();
      return { accountId: brandedAccountId(body.accountId), revision } satisfies AccountProviderReceipt;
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
    /**
     * One page of the accounts holding roles on one project. The answer must
     * name the requested project, stay within the requested size (the
     * operation's default, `ROLE_LIST_LIMIT`, when none is given) and hold
     * only account IDs strictly after the request's cursor. As the server
     * releases it, a non-null `nextCursor` comes only with a full page and
     * names that page's last account ID: a cursor past it would skip
     * accounts, one before it would repeat them. A full final page may still
     * carry `nextCursor: null`. Anything else does not answer this request.
     * Invalid input rejects with a TypeError before anything is sent.
     */
    roles: async (input: { projectId: ProjectId; cursor?: string | null; limit?: number }, signal?: AbortSignal) => {
      const projectId = checkedProject(input.projectId);
      const limit = input.limit ?? ROLE_LIST_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > ROLE_LIST_LIMIT) throw new TypeError("Invalid role list limit.");
      const cursor = input.cursor ? checkedAccount(input.cursor) : null;
      return send<RoleListResult>(credential, "role.list", {
        projectId,
        ...(input.limit !== undefined ? { limit } : {}),
        ...(cursor ? { cursor } : {}),
      }, { signal, matches: result => answersRoleList(result, projectId, limit, cursor) });
    },
    grantRole: (input: RoleChangeInput, key: string, signal?: AbortSignal) => changeProjectRole(credential, "role.grant", input, key, signal),
    revokeRole: (input: RoleChangeInput, key: string, signal?: AbortSignal) => changeProjectRole(credential, "role.revoke", input, key, signal),
    grantAdmin: (input: AdminRoleChangeInput, key: string, signal?: AbortSignal) => changeAdminRole(credential, "admin_role.grant", input, key, signal),
    revokeAdmin: (input: AdminRoleChangeInput, key: string, signal?: AbortSignal) => changeAdminRole(credential, "admin_role.revoke", input, key, signal),
    issueToken: (input: AccountTokenIssueInput, key: string, signal?: AbortSignal) => issueToken(credential, input, key, signal, "new"),
    /**
     * The explicit retry of one issue whose outcome may have taken effect:
     * the caller passes the exact input it first sent under this key, never
     * one recomputed from its fields. The only difference from `issueToken`
     * is that an expiry which has passed since is still sent, so a retained
     * receipt can answer it; the controller refuses it if the request has to
     * run again. Never called on its own.
     */
    retryTokenIssue: (input: AccountTokenIssueInput, key: string, signal?: AbortSignal) => issueToken(credential, input, key, signal, "retry"),
    revokeToken: (input: AccountTokenRevokeInput, key: string, signal?: AbortSignal) => revokeToken(credential, input, key, signal),
    /**
     * Set up the provider sign-in of a human account that has none. An explicit
     * retry of an attempt whose outcome is unknown passes the exact input first
     * sent under the same key.
     */
    enroll: (input: AccountEnrollInput, key: string, signal?: AbortSignal) => enroll(credential, input, key, signal),
    /**
     * Give an enrolled human account a new password, keeping (`preserve`, the
     * server's default when `factors` is absent) or removing (`reset`) its
     * verification code and passkeys. It does not re-enable a disabled
     * account. Recovering the caller's own account ends the caller's session.
     */
    recover: (input: AccountRecoverInput, key: string, signal?: AbortSignal) => recover(credential, input, key, signal),
  };
}

const checkedProject = (value: unknown): ProjectId => { try { return parseProjectId(value); } catch { throw new TypeError("Invalid project ID."); } };
const checkedAccount = (value: unknown): AccountId => { try { return parseAccountId(value); } catch { throw new TypeError("Invalid account ID."); } };
const checkedRevision = (value: unknown): RoleRevision => { if (!isRoleRevision(value)) throw new TypeError("Invalid role revision."); return value; };
/**
 * Whether a parsed `role.list` page (IDs strictly ascending) answers
 * exactly this request; the same rule as the server's released page and the
 * CLI's check of a socket reply.
 */
function answersRoleList(result: RoleListResult, projectId: ProjectId, limit: number, cursor: AccountId | null): boolean {
  const items = result.items;
  if (result.projectId !== projectId || items.length > limit) return false;
  if (cursor !== null && !items.every(item => item.accountId > cursor)) return false;
  return result.nextCursor === null || (items.length === limit && result.nextCursor === items[items.length - 1]!.accountId);
}
/**
 * A change result agrees with the revision it was decided on: `changed: false`
 * leaves that revision as it was, `changed: true` moves it to a different,
 * nonzero one. Anything else contradicts itself, so its effect is unknown.
 */
const revisionAgrees = (result: RoleChangeResult, expected: RoleRevision) =>
  (result.changed ? result.revision !== expected && result.revision !== "0" : result.revision === expected);

/**
 * A project role grant or revocation. Only the four named fields are sent; the
 * answer must describe exactly this project, account and role in the state
 * the request asked for, with a revision that agrees with `changed`, else its
 * effect is unknown.
 */
async function changeProjectRole(credential: AccountAdminCredential, operation: "role.grant" | "role.revoke", input: RoleChangeInput, key: string, signal?: AbortSignal) {
  const body: RoleChangeInput = {
    projectId: checkedProject(input.projectId), accountId: checkedAccount(input.accountId),
    role: isProjectRole(input.role) ? input.role : (() => { throw new TypeError("Invalid project role."); })(),
    expectedRevision: checkedRevision(input.expectedRevision),
  };
  const granted = operation === "role.grant";
  return send<RoleChangeResult>(credential, operation, body, {
    key, signal,
    matches: result => result.projectId === body.projectId && result.accountId === body.accountId && result.role === body.role && result.granted === granted
      && revisionAgrees(result, body.expectedRevision),
  });
}

/** The installation `admin` role of one account; the answer must name no project and that account, with a revision that agrees with `changed`. */
async function changeAdminRole(credential: AccountAdminCredential, operation: "admin_role.grant" | "admin_role.revoke", input: AdminRoleChangeInput, key: string, signal?: AbortSignal) {
  const body: AdminRoleChangeInput = { accountId: checkedAccount(input.accountId), expectedRevision: checkedRevision(input.expectedRevision) };
  const granted = operation === "admin_role.grant";
  return send<RoleChangeResult>(credential, operation, body, {
    key, signal,
    matches: result => result.projectId === null && result.accountId === body.accountId && result.role === "admin" && result.granted === granted
      && revisionAgrees(result, body.expectedRevision),
  });
}

/**
 * Issue the agent's token, replacing its active one. Only the given fields
 * are sent: a label already trimmed, 1 to `TOKEN_LABEL_MAX` code units without
 * control characters, and an expiry that is null or a canonical UTC instant,
 * in the future unless this is a `retry`; anything else rejects with a
 * TypeError before anything is sent. The answer must name this account and
 * the requested expiry (null when none was given), and a delivered token must
 * carry its own token ID, else its effect is unknown. A replay of the same key
 * resolves with the receipt only while the controller retains the result: the
 * token is never delivered twice, and the receipt may describe a token a later
 * issue already replaced. A key the controller has no record of (the first
 * request never reached it, or its record expired) runs as a new issue and
 * replaces whichever token is active then.
 */
async function issueToken(credential: AccountAdminCredential, input: AccountTokenIssueInput, key: string, signal: AbortSignal | undefined, mode: "new" | "retry") {
  const accountId = checkedAccount(input.accountId);
  let label: string | undefined;
  if (input.label !== undefined) {
    if (typeof input.label !== "string" || !input.label || input.label !== input.label.trim() || tokenLabelProblem(input.label)) throw new TypeError("Invalid token label.");
    label = input.label;
  }
  let expiresAt: string | null | undefined;
  if (input.expiresAt !== undefined) {
    if (input.expiresAt !== null && !isCanonicalInstant(input.expiresAt)) throw new TypeError("Invalid token expiry.");
    // A new issue needs a future expiry; a retry resends the original instant as it was, whatever the clock says now.
    if (input.expiresAt !== null && mode === "new" && Date.parse(input.expiresAt) <= Date.now()) throw new TypeError("Invalid token expiry.");
    expiresAt = input.expiresAt;
  }
  const body: AccountTokenIssueInput = {
    accountId, ...(label !== undefined ? { label } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
  const expected = expiresAt ?? null;
  return send<AccountTokenIssueResult>(credential, "account.token_issue", body, {
    key, signal, matches: result => result.accountId === accountId && result.expiresAt === expected,
  });
}

/**
 * Revoke exactly the named token (a lowercase UUID, as `account.get` released
 * it) of the named account, never "the active one"; the answer must name both,
 * else its effect is unknown. `changed: false` means it was already revoked.
 */
async function revokeToken(credential: AccountAdminCredential, input: AccountTokenRevokeInput, key: string, signal?: AbortSignal) {
  const accountId = checkedAccount(input.accountId);
  const tokenId = input.tokenId;
  if (typeof tokenId !== "string" || !TOKEN_ID.test(tokenId)) throw new TypeError("Invalid token ID.");
  const body: AccountTokenRevokeInput = { accountId, tokenId };
  return send<AccountTokenRevokeResult>(credential, "account.token_revoke", body, {
    key, signal, matches: result => result.accountId === accountId && result.tokenId === tokenId,
  });
}

/**
 * Enroll one human account. Only the four fields are sent: an email already
 * normalized (`enrollmentEmail`) and valid, a name already trimmed and valid,
 * and a valid password exactly as typed; anything else rejects with a
 * TypeError, naming the field and never its value, before anything is sent.
 * The receipt must name this account, else its effect is unknown.
 */
async function enroll(credential: AccountAdminCredential, input: AccountEnrollInput, key: string, signal?: AbortSignal) {
  const accountId = checkedAccount(input.accountId);
  const { email, name, password } = input;
  if (typeof email !== "string" || email !== enrollmentEmail(email) || emailProblem(email)) throw new TypeError("Invalid enrollment email.");
  if (typeof name !== "string" || name !== enrollmentName(name) || nameProblem(name)) throw new TypeError("Invalid enrollment name.");
  if (typeof password !== "string" || passwordProblem(password)) throw new TypeError("Invalid password.");
  const body: AccountEnrollInput = { accountId, email, name, password };
  return send<AccountProviderReceipt>(credential, "account.enroll", body, { key, signal, matches: result => result.accountId === accountId });
}

/**
 * Recover one enrolled human account with a new password. Only the given
 * fields are sent: a valid password exactly as typed and, when given, the
 * factor choice. The receipt must name this account, else its effect is
 * unknown.
 */
async function recover(credential: AccountAdminCredential, input: AccountRecoverInput, key: string, signal?: AbortSignal) {
  const accountId = checkedAccount(input.accountId);
  const { newPassword, factors } = input;
  if (typeof newPassword !== "string" || passwordProblem(newPassword)) throw new TypeError("Invalid password.");
  if (factors !== undefined && factors !== "preserve" && factors !== "reset") throw new TypeError("Invalid factor choice.");
  const body: AccountRecoverInput = { accountId, newPassword, ...(factors !== undefined ? { factors } : {}) };
  return send<AccountProviderReceipt>(credential, "account.recover", body, { key, signal, matches: result => result.accountId === accountId });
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
/**
 * The named resource is missing or not visible to the caller; the server
 * answers both alike and so does the browser. An account named as the
 * recipient of a change (`account_not_found`) is not this: it concerns only
 * that request, not what the caller may see.
 */
export const isResourceHidden = (cause: unknown) => isOperationError(cause) && cause.category === "not_found" && cause.reason !== "account_not_found";
/** The role revision the request was decided on is no longer current: nothing changed, the user refreshes and decides again. */
export const isRevisionConflict = (cause: unknown) => isOperationError(cause) && cause.reason === "role_revision_conflict";
/** The effect may have happened: never retried blindly; the user inspects first, and an explicit retry reuses the intent key. */
export const mayHaveTakenEffect = (cause: unknown) => isOperationError(cause)
  && (cause.category === "outcome_unknown" || cause.effect === "committed" || cause.effect === "unknown" || cause.effect === "cleanup_unconfirmed");
/** The server states that the effect happened (its cleanup may still be unconfirmed); an unknown effect is not confirmation. */
export const tookEffect = (cause: unknown) => isOperationError(cause) && (cause.effect === "committed" || cause.effect === "cleanup_unconfirmed");
/** Whether this token ID can be named in `account.token_revoke`. */
export const isRevocableTokenId = (value: string) => TOKEN_ID.test(value);
/** The named token is not one of this account's tokens (unknown, another account's, or not an agent token). */
export const isTokenNotFound = (cause: unknown) => isOperationError(cause) && cause.reason === "token_not_found";
/**
 * The provider refused an enrollment or recovery before any effect, for a
 * reason with its own wording; null for anything else, including the same
 * reasons when the answer does not rule out an effect.
 */
export type ProviderRefusal = "invalid_email" | "invalid_name" | "invalid_password" | "invalid_factors" | "invalid_account_id"
  | "account_not_found" | "invalid_account_kind" | "account_disabled" | "subject_conflict" | "email_in_use" | "not_linked"
  | "provider_unavailable" | "recovery_unavailable";
/** The status each reason is released with; the same reason under another status is not this refusal. */
const PROVIDER_REFUSALS: Readonly<Record<ProviderRefusal, number>> = {
  invalid_email: 400, invalid_name: 400, invalid_password: 400, invalid_factors: 400, invalid_account_id: 400, invalid_account_kind: 400,
  account_not_found: 404, account_disabled: 409, subject_conflict: 409, email_in_use: 409, not_linked: 409,
  provider_unavailable: 503, recovery_unavailable: 503,
};
export function providerRefusal(cause: unknown): ProviderRefusal | null {
  if (!isOperationError(cause) || mayHaveTakenEffect(cause) || !Object.hasOwn(PROVIDER_REFUSALS, cause.reason)) return null;
  const reason = cause.reason as ProviderRefusal;
  return PROVIDER_REFUSALS[reason] === cause.status ? reason : null;
}
/** The same key is still running or its first attempt ended without a known outcome. */
export const isRequestInProgress = (cause: unknown) => isOperationError(cause) && cause.reason === "request_in_progress";
