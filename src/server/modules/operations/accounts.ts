import {
  ACCOUNT_LIST_LIMIT, ACCOUNT_TOKENS_LIMIT, accountId, isRole, isRoleRevision, projectId, roles,
  type AccountCreateResult, type AccountDetail, type AccountDisableResult, type AccountEnrollment, type AccountGetResult, type AccountId, type AccountKind,
  type AccountListResult, type AccountProjectRoles, type AccountRoles, type AccountSummary, type AccountTokenSummary, type Role,
} from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { trustedAuthor, verifyAuthorRow } from "./author";
import { OperationError, portFailure } from "./errors";
import type { AdmittedCommitScope, MutationOperation, ReadOperation } from "./operation";
import { canonicalJson, pick } from "./release";
import { installation, type OperationRequirement } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * Account administration (D3-1a): `account.list`, `account.get`,
 * `account.create` and `account.disable` (dispositions 3.11 and 4.8).
 *
 * Every one requires `installation accounts:manage`, is human-only
 * (`agents: false`) and administers better-auth accounts: in open and token
 * mode the runner answers `unavailable`/`accounts_not_enabled` on the live
 * authority of each phase, before anything else is read (`requiresAccounts`).
 * Both mutations also need a fresh login (full authority is exempt), retain
 * their result for replay and declare their commit point.
 *
 * Built once by bootstrap over the store's account administration port
 * (`SqliteStateStore.accountAdministration()`) and an ID generator. It reads
 * and writes nothing else. Every answer of the port is validated here; a
 * stored `owner` principal (retired at schema 57) is never an account and is
 * refused as `internal`/`invalid_stored_account`.
 *
 * Each mutation is one admitted phase on the store owner's sole connection:
 * the preconditions are read, the commit point is crossed (the durable
 * `started` record, outside any transaction) and the write runs in one store
 * transaction that re-reads the same preconditions, with no await anywhere in
 * between, so no other writer can change them.
 *
 * Surfaces: the API on TCP and the unix socket (H), MCP (`M†`) and the CLI
 * (C). Never the worker listener. On MCP the request adapter lists and
 * dispatches these tools for a full-authority caller only (dispositions 3.11,
 * `M†`): in open and token mode that caller gets `accounts_not_enabled`; in
 * better-auth mode MCP accepts agent tokens only, so no caller there sees or
 * reaches them, and `agents: false` would refuse one anyway.
 */

/**
 * The store port. Synchronous; every answer is validated by the operation. A
 * read that throws or answers a thenable is `internal`; so is a write that
 * answers a thenable (or, for `create`, anything at all), as an unknown outcome
 * past the commit point.
 */
export interface AccountAdministrationStore {
  principal(id: string): unknown;
  page(after: string | null, limit: number, tokens: number): unknown;
  account(id: string, tokens: number): unknown;
  grants(id: string): unknown;
  /** The revision of the account's installation `admin` role (`0` or 32 lowercase hex digits), also when it holds none. */
  adminRevision(id: string): unknown;
  disableFacts(id: string): unknown;
  create(id: string, kind: AccountKind, at: string, author: { principalId: string; authenticationMethod: string }): void;
  disable(id: string, change: {
    protectLastAdmin: boolean; at: string; sessionLimit: number; author: { principalId: string; authenticationMethod: string };
  }): unknown;
}

export interface AccountOperationPorts {
  store: AccountAdministrationStore;
  /** A new account's ID (`randomUUID` in production). */
  id(): string;
}

/**
 * Most provider sessions one disable removes: the installation's whole
 * native session row bound (`CONTROLLER_AUTHENTICATION_POLICY.sessionRows`,
 * compared by a test), so one call reclaims every session the controller can
 * have issued. More stored rows (only from an older bound) are reported as
 * `sessionsRemaining` and removed by a repeated disable; they carry no
 * authority once the account is disabled.
 */
export const ACCOUNT_DISABLE_SESSION_LIMIT = 4096;
/** Most stored grants one `account.get` releases; equal to the store's read bound, which refuses first. */
export const ACCOUNT_GET_GRANTS_LIMIT = 5 * 1000 + 1;
/** A stored token label, as the legacy issuers bound it. */
const TOKEN_LABEL_LENGTH = 120;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const TOKEN_ID = /^[0-9a-f-]{36}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ENROLLMENTS: readonly unknown[] = Object.freeze(["absent", "active", "revoked"]);
/** Every principal kind the schema allows; only `human` and `agent` are accounts. */
const PRINCIPAL_KINDS: readonly unknown[] = Object.freeze(["owner", "human", "agent", "worker", "installation", "operator"]);

const invalid = (reason: string) => new OperationError("invalid_request", reason);
const corrupt = (reason: string) => new OperationError("internal", reason);
const notFound = () => new OperationError("not_found", "account_not_found");

/** Data value of an own property, never an accessor and never anything inherited. */
function own(source: unknown, key: string): unknown {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A synchronous port answer; a throw or thenable is `internal`/`reason`. */
function port<T>(call: () => T, reason: string): T {
  let value: T;
  try { value = call(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(value)) { absorb(value); throw corrupt(reason); }
  return value;
}

/**
 * A write of the port past the commit point. A throw passes through unchanged
 * (the runner reports it as an unknown outcome); a thenable is absorbed, so its
 * settlement reaches nothing, and is `internal`/`account_write_not_synchronous`,
 * never a success: the write's outcome is unknown. `create` answers nothing.
 */
function written<T>(value: T, nothing: boolean): T {
  if (isThenable(value)) { absorb(value); throw corrupt("account_write_not_synchronous"); }
  if (nothing && value !== undefined) throw corrupt("account_write_not_synchronous");
  return value;
}

/** A plain object whose own keys are all in `allowed`, each a data property. */
function exactObject(raw: unknown, allowed: readonly string[], failure: () => OperationError): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw failure();
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) throw failure();
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || !allowed.includes(key)) throw failure();
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !("value" in descriptor)) throw failure();
  }
  return raw as Record<string, unknown>;
}
/** Input: a plain object of data properties; a key outside `allowed` is `unexpected_input`. */
function inputObject(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw invalid("invalid_input");
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) throw invalid("invalid_input");
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || !allowed.includes(key)) throw invalid("unexpected_input");
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !("value" in descriptor)) throw invalid("invalid_input");
  }
  return raw as Record<string, unknown>;
}
/** Retained or released data: exactly the named keys, as data properties. */
const storedObject = (raw: unknown, keys: readonly string[], reason: string) => {
  const value = exactObject(raw, keys, () => corrupt(reason));
  if (Object.keys(value).length !== keys.length) throw corrupt(reason);
  return value;
};

const isAccountKind = (value: unknown): value is AccountKind => value === "human" || value === "agent";
/** A canonical instant as `toISOString` writes it, and a real one. */
function instant(value: unknown, reason: string): string {
  if (typeof value !== "string" || !INSTANT.test(value)) throw corrupt(reason);
  const time = Date.parse(value);
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) throw corrupt(reason);
  return value;
}
function storedAccountId(value: unknown, reason = "invalid_stored_account"): AccountId {
  if (typeof value !== "string" || !ID.test(value) || value === OPERATOR_PRINCIPAL_ID) throw corrupt(reason);
  return accountId(value);
}
function inputAccountId(value: unknown, reason: string): AccountId {
  if (typeof value !== "string" || !ID.test(value)) throw invalid(reason);
  return accountId(value);
}

const TOKEN_KEYS = Object.freeze(["tokenId", "label", "status", "createdAt", "expiresAt", "revokedAt"] as const);
const SUMMARY_KEYS = Object.freeze(["accountId", "kind", "status", "enrollment", "tokens", "tokensTruncated"] as const);
const DETAIL_KEYS = Object.freeze([...SUMMARY_KEYS, "roles", "adminRevision"] as const);
const ROLES_KEYS = Object.freeze(["installation", "projects"] as const);
const PROJECT_ROLES_KEYS = Object.freeze(["projectId", "roles"] as const);
const DISABLED_ACCOUNT_KEYS = Object.freeze(["accountId", "kind", "status"] as const);
const DISABLE_KEYS = Object.freeze(["account", "changed", "revokedTokens", "reclaimedSessions", "sessionsRemaining"] as const);

/** One released token: the six named fields, consistent with each other. */
function tokenOf(value: unknown, reason: string): AccountTokenSummary {
  const source = storedObject(value, TOKEN_KEYS, reason);
  const { tokenId, label, status } = source;
  if (typeof tokenId !== "string" || !TOKEN_ID.test(tokenId) || typeof label !== "string" || label.length < 1 || label.length > TOKEN_LABEL_LENGTH
    || (status !== "active" && status !== "revoked")) throw corrupt(reason);
  const createdAt = instant(source.createdAt, reason);
  const expiresAt = source.expiresAt === null ? null : instant(source.expiresAt, reason);
  const revokedAt = source.revokedAt === null ? null : instant(source.revokedAt, reason);
  if ((status === "revoked") !== (revokedAt !== null)) throw corrupt(reason);
  return pick({ tokenId, label, status, createdAt, expiresAt, revokedAt }, TOKEN_KEYS);
}

/**
 * One released summary, validated whether it comes from the store's
 * normalization below, a fresh result or a retained one: exactly the named
 * fields, a human without tokens and with an enrollment, an agent with
 * tokens and none.
 */
function summaryOf(value: unknown, keys: readonly string[] = SUMMARY_KEYS, reason = "invalid_account"): AccountSummary {
  const source = storedObject(value, keys, reason);
  const id = storedAccountId(source.accountId, reason), kind = source.kind, status = source.status, enrollment = source.enrollment;
  const tokens = source.tokens, truncated = source.tokensTruncated;
  if (!isAccountKind(kind) || (status !== "active" && status !== "disabled") || typeof truncated !== "boolean"
    || !Array.isArray(tokens) || tokens.length > ACCOUNT_TOKENS_LIMIT || (truncated && tokens.length !== ACCOUNT_TOKENS_LIMIT)) throw corrupt(reason);
  if (kind === "human" ? !ENROLLMENTS.includes(enrollment) || tokens.length !== 0 || truncated : enrollment !== null) throw corrupt(reason);
  const copies = tokens.map(token => tokenOf(token, reason));
  if (new Set(copies.map(token => token.tokenId)).size !== copies.length) throw corrupt(reason);
  return pick({ accountId: id, kind, status, enrollment: enrollment as AccountEnrollment | null, tokens: copies, tokensTruncated: truncated }, SUMMARY_KEYS);
}

/** The roles as released: `admin` or nothing, then projects in ascending ID order with distinct roles in the contract's order. */
function rolesOf(value: unknown, reason: string): AccountRoles {
  const source = storedObject(value, ROLES_KEYS, reason);
  const installationRoles = source.installation, projects = source.projects;
  if (!Array.isArray(installationRoles) || installationRoles.length > 1 || (installationRoles.length === 1 && installationRoles[0] !== "admin")) throw corrupt(reason);
  if (!Array.isArray(projects) || projects.length > ACCOUNT_GET_GRANTS_LIMIT) throw corrupt(reason);
  let previous: string | null = null;
  const copies = projects.map((entry): AccountProjectRoles => {
    const item = storedObject(entry, PROJECT_ROLES_KEYS, reason);
    const id = item.projectId, held = item.roles;
    if (typeof id !== "string" || !ID.test(id) || (previous !== null && id <= previous)) throw corrupt(reason);
    previous = id;
    if (!Array.isArray(held) || held.length < 1) throw corrupt(reason);
    let last = -1;
    for (const role of held) {
      const index = roles.indexOf(role as Role);
      if (!isRole(role) || role === "admin" || index <= last) throw corrupt(reason);
      last = index;
    }
    return pick({ projectId: projectId(id), roles: [...held] as Role[] }, PROJECT_ROLES_KEYS);
  });
  return pick({ installation: installationRoles.length ? ["admin" as const] : [], projects: copies }, ROLES_KEYS);
}

/** The released detail: a summary, its roles and the revision of its `admin` role. */
function detailOf(value: unknown): AccountDetail {
  const summary = summaryOf(value, DETAIL_KEYS);
  const adminRevision = own(value, "adminRevision");
  if (!isRoleRevision(adminRevision)) throw corrupt("invalid_account");
  return pick({ ...summary, roles: rolesOf(own(value, "roles"), "invalid_account"), adminRevision }, DETAIL_KEYS);
}

// ---------------------------------------------------------------------------
// Store answers

/** A stored principal row of the reads: an account, or `null` when it is no account at all. */
function storedSummary(row: unknown): AccountSummary {
  const id = own(row, "id"), kind = own(row, "kind"), status = own(row, "status"), enrollment = own(row, "enrollment"), tokens = own(row, "tokens");
  // `owner` is retired at schema 57: never an account, never treated as a human.
  if (!isAccountKind(kind) || (status !== "active" && status !== "revoked") || !Array.isArray(tokens)) throw corrupt("invalid_stored_account");
  if (tokens.length > ACCOUNT_TOKENS_LIMIT + 1) throw corrupt("invalid_stored_account");
  const truncated = tokens.length > ACCOUNT_TOKENS_LIMIT;
  const released = tokens.slice(0, ACCOUNT_TOKENS_LIMIT).map(token => ({
    tokenId: own(token, "id"), label: own(token, "label"), status: own(token, "status"),
    createdAt: canonicalStored(own(token, "createdAt")), expiresAt: nullableStored(own(token, "expiresAt")), revokedAt: nullableStored(own(token, "revokedAt")),
  }));
  if (kind === "human" && released.length > 0) throw corrupt("invalid_stored_account");
  return summaryOf({
    accountId: id, kind, status: status === "active" ? "active" : "disabled",
    enrollment: kind === "human" ? enrollment : null, tokens: released, tokensTruncated: truncated,
  }, SUMMARY_KEYS, "invalid_stored_account");
}
/** A stored instant normalized to its canonical form; anything unparseable stays as it is and is refused. */
function canonicalStored(value: unknown): unknown {
  if (typeof value !== "string" || value.length > 64) return value;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : value;
}
const nullableStored = (value: unknown) => value === null ? null : canonicalStored(value);

/** Every stored grant of an account, grouped for release. Anything outside the table's domain is `internal`. */
function storedRoles(rows: unknown): AccountRoles {
  if (!Array.isArray(rows) || rows.length > ACCOUNT_GET_GRANTS_LIMIT) throw corrupt("invalid_stored_grant");
  let admin = false;
  const projects = new Map<string, Set<Role>>();
  for (const row of rows) {
    const role = own(row, "role"), scope = own(row, "scopeKind"), project = own(row, "projectId");
    if (!isRole(role)) throw corrupt("invalid_stored_grant");
    if (scope === "installation" && role === "admin" && project === null) {
      if (admin) throw corrupt("invalid_stored_grant");
      admin = true;
      continue;
    }
    if (scope !== "project" || role === "admin" || typeof project !== "string" || !ID.test(project)) throw corrupt("invalid_stored_grant");
    const held = projects.get(project) ?? new Set<Role>();
    if (held.has(role)) throw corrupt("invalid_stored_grant");
    held.add(role);
    projects.set(project, held);
  }
  const ordered = [...projects.keys()].sort((left, right) => left < right ? -1 : left > right ? 1 : 0);
  return rolesOf({
    installation: admin ? ["admin"] : [],
    projects: ordered.map(id => ({ projectId: id, roles: roles.filter(role => projects.get(id)!.has(role)) })),
  }, "invalid_stored_grant");
}

/** The stored kind of a principal for the mutations: an account kind, `null` for none, or a refusal. */
function accountKindOf(kind: unknown): AccountKind | null {
  if (!PRINCIPAL_KINDS.includes(kind)) throw corrupt("invalid_stored_account");
  if (kind === "owner") throw corrupt("invalid_stored_account");
  return isAccountKind(kind) ? kind : null;
}
const flag = (value: unknown): boolean => {
  if (value === 1 || value === true) return true;
  if (value === 0 || value === false) return false;
  throw corrupt("invalid_stored_account");
};

// ---------------------------------------------------------------------------
// Definitions

const READ_REQUIREMENT: OperationRequirement = Object.freeze({ require: installation("accounts:manage"), agents: false });
const MUTATION_REQUIREMENT: OperationRequirement = Object.freeze({ require: installation("accounts:manage"), agents: false, freshLogin: true });
/** Never the worker listener. MCP (`M†`) is filtered to full authority by its request adapter. */
const EXCLUDED = Object.freeze(["worker"] as const);
const NO_RESOURCES = () => Object.freeze({});

interface ListInput { limit: number; cursor: AccountId | null }
interface AccountInput { accountId: AccountId }
interface CreateInput { kind: AccountKind }

const LIST_KEYS = Object.freeze(["items", "nextCursor"] as const);
const GET_KEYS = Object.freeze(["account"] as const);
const CREATE_KEYS = Object.freeze(["account"] as const);

function listOperation(ports: AccountOperationPorts): ReadOperation<ListInput, AccountListResult, AccountListResult> {
  return {
    id: "account.list", kind: "read", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: READ_REQUIREMENT,
    parse(raw) {
      const input = inputObject(raw, ["limit", "cursor"]);
      const limit = input.limit === undefined ? ACCOUNT_LIST_LIMIT : input.limit;
      if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > ACCOUNT_LIST_LIMIT) throw invalid("invalid_limit");
      const cursor = input.cursor === undefined || input.cursor === null ? null : inputAccountId(input.cursor, "invalid_cursor");
      return { limit: limit as number, cursor };
    },
    resources: NO_RESOURCES,
    read(input: ListInput): AccountListResult {
      const rows = port(() => ports.store.page(input.cursor, input.limit, ACCOUNT_TOKENS_LIMIT), "account_read_failed");
      if (!Array.isArray(rows) || rows.length > input.limit + 1) throw corrupt("invalid_stored_account");
      const items = rows.slice(0, input.limit).map(storedSummary);
      // The store's order is the cursor's order: strictly ascending IDs after the cursor.
      let previous: string | null = input.cursor;
      for (const item of items) {
        if (previous !== null && item.accountId <= previous) throw corrupt("invalid_stored_account");
        previous = item.accountId;
      }
      if (rows.length > input.limit) storedSummary(rows[input.limit]);
      return { items, nextCursor: rows.length > input.limit ? items[items.length - 1].accountId : null };
    },
    publicKeys: LIST_KEYS,
    project(result) {
      const items = own(result, "items"), cursor = own(result, "nextCursor");
      if (!Array.isArray(items) || items.length > ACCOUNT_LIST_LIMIT || (cursor !== null && (typeof cursor !== "string" || !ID.test(cursor)))) throw corrupt("invalid_account");
      return pick({ items: items.map(item => summaryOf(item)), nextCursor: cursor as string | null }, LIST_KEYS);
    },
  };
}

function getOperation(ports: AccountOperationPorts): ReadOperation<AccountInput, AccountGetResult, AccountGetResult> {
  return {
    id: "account.get", kind: "read", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: READ_REQUIREMENT,
    parse(raw) {
      const input = inputObject(raw, ["accountId"]);
      return { accountId: inputAccountId(input.accountId, "invalid_account_id") };
    },
    resources: NO_RESOURCES,
    read(input: AccountInput): AccountGetResult {
      const row = port(() => ports.store.account(input.accountId, ACCOUNT_TOKENS_LIMIT), "account_read_failed");
      if (row === null) throw notFound();
      const summary = storedSummary(row);
      if (summary.accountId !== input.accountId) throw corrupt("invalid_stored_account");
      // The stored grants (management), also of a disabled account; a decision would see none of them.
      const grants = storedRoles(port(() => ports.store.grants(input.accountId), "grants_read_failed"));
      // The compare-and-set revision of `admin_role.grant` and `admin_role.revoke`, read in the same phase.
      const adminRevision = port(() => ports.store.adminRevision(input.accountId), "grants_read_failed");
      if (!isRoleRevision(adminRevision)) throw corrupt("invalid_stored_grant");
      return { account: { ...summary, roles: grants, adminRevision } };
    },
    publicKeys: GET_KEYS,
    project(result) {
      return pick({ account: detailOf(own(result, "account")) }, GET_KEYS);
    },
  };
}

/** The author of a mutation (S2 attribution), verified against its stored row before the commit point. */
function verifiedAuthor(ports: AccountOperationPorts, scope: AdmittedCommitScope) {
  const author = trustedAuthor(scope.authority);
  verifyAuthorRow(author, port(() => ports.store.principal(author.principalId), "principal_read_failed"));
  return { principalId: author.principalId, authenticationMethod: author.authenticationMethod };
}

function createOperation(ports: AccountOperationPorts): MutationOperation<CreateInput, AccountSummary, AccountCreateResult> {
  return {
    id: "account.create", kind: "mutation", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: MUTATION_REQUIREMENT,
    retain: true,
    parse(raw) {
      const input = inputObject(raw, ["kind"]);
      if (!isAccountKind(input.kind)) throw invalid("invalid_account_kind");
      return { kind: input.kind };
    },
    resources: NO_RESOURCES,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run(input: CreateInput, scope: AdmittedCommitScope): AccountSummary {
        // 1. Preconditions: the author, a generated ID that names no principal (never the reserved operator), the phase clock.
        const author = verifiedAuthor(ports, scope);
        const id = port(() => ports.id(), "account_id_failed");
        if (typeof id !== "string" || !ID.test(id) || id === OPERATOR_PRINCIPAL_ID) throw corrupt("account_id_failed");
        if (port(() => ports.store.principal(id), "principal_read_failed") !== null) throw corrupt("account_id_collision");
        const at = new Date(scope.now).toISOString();
        // 2. The durable `started` record, never inside the account transaction.
        scope.commit();
        // 3. The account and its audit row; no token, grant, enrollment or implicit admin.
        written(ports.store.create(id, input.kind, at, author), true);
        return {
          accountId: accountId(id), kind: input.kind, status: "active", enrollment: input.kind === "human" ? "absent" : null, tokens: [], tokensTruncated: false,
        };
      },
    },
    publicKeys: CREATE_KEYS,
    project(result) {
      const account = summaryOf(result);
      if (account.status !== "active" || account.tokens.length !== 0 || (account.enrollment !== null && account.enrollment !== "absent")) throw corrupt("invalid_account");
      return pick({ account }, CREATE_KEYS);
    },
  };
}

function disableOperation(ports: AccountOperationPorts): MutationOperation<AccountInput, AccountDisableResult, AccountDisableResult> {
  return {
    id: "account.disable", kind: "mutation", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: MUTATION_REQUIREMENT,
    retain: true,
    parse(raw) {
      const input = inputObject(raw, ["accountId"]);
      return { accountId: inputAccountId(input.accountId, "invalid_account_id") };
    },
    resources: NO_RESOURCES,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run(input: AccountInput, scope: AdmittedCommitScope): AccountDisableResult {
        // 1. Preconditions, all in this admitted phase: the author, the account and the last active admin.
        const author = verifiedAuthor(ports, scope);
        const facts = port(() => ports.store.disableFacts(input.accountId), "account_read_failed");
        if (facts === null) throw notFound();
        const kind = accountKindOf(own(facts, "kind")), status = own(facts, "status");
        // A worker, the installation principal and the reserved operator author are not accounts.
        if (kind === null) throw notFound();
        if (status !== "active" && status !== "revoked") throw corrupt("invalid_stored_account");
        const admin = flag(own(facts, "admin")), otherActiveAdmin = flag(own(facts, "otherActiveAdmin"));
        // Only the trusted live operator (its socket or lock revalidated in this phase) may disable the last active admin.
        // A project role named `operator` is an ordinary role of a human account and changes nothing here.
        const operator = scope.authority.actor.kind === "operator";
        if (!operator && kind === "human" && status === "active" && admin && !otherActiveAdmin) throw new OperationError("conflict", "last_admin");
        const at = new Date(scope.now).toISOString();
        // 2. The durable `started` record, never inside the disable transaction.
        scope.commit();
        // 3. One transaction re-reads the same preconditions, disables, revokes credentials, reclaims sessions and audits.
        const outcome = written(ports.store.disable(input.accountId, { protectLastAdmin: !operator, at, sessionLimit: ACCOUNT_DISABLE_SESSION_LIMIT, author }), false);
        const count = (value: unknown, maximum: number) => {
          if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) throw corrupt("invalid_disable_outcome");
          return value as number;
        };
        const changed = own(outcome, "changed"), remaining = own(outcome, "sessionsRemaining");
        if (own(outcome, "kind") !== kind || typeof changed !== "boolean" || typeof remaining !== "boolean") throw corrupt("invalid_disable_outcome");
        return {
          account: { accountId: input.accountId, kind, status: "disabled" }, changed,
          revokedTokens: count(own(outcome, "revokedTokens"), Number.MAX_SAFE_INTEGER),
          reclaimedSessions: count(own(outcome, "reclaimedSessions"), ACCOUNT_DISABLE_SESSION_LIMIT), sessionsRemaining: remaining,
        };
      },
    },
    publicKeys: DISABLE_KEYS,
    project: disabledOf,
  };
}

/** The released disable outcome: exactly the named fields, each valid. */
function disabledOf(result: unknown): AccountDisableResult {
  const source = storedObject(result, DISABLE_KEYS, "invalid_account");
  const account = storedObject(source.account, DISABLED_ACCOUNT_KEYS, "invalid_account");
  const kind = account.kind, changed = source.changed, revoked = source.revokedTokens, reclaimed = source.reclaimedSessions, remaining = source.sessionsRemaining;
  if (!isAccountKind(kind) || account.status !== "disabled" || typeof changed !== "boolean" || typeof remaining !== "boolean"
    || !Number.isSafeInteger(revoked) || (revoked as number) < 0 || !Number.isSafeInteger(reclaimed) || (reclaimed as number) < 0
    || (reclaimed as number) > ACCOUNT_DISABLE_SESSION_LIMIT) throw corrupt("invalid_account");
  return pick({
    account: pick({ accountId: storedAccountId(account.accountId, "invalid_account"), kind, status: "disabled" as const }, DISABLED_ACCOUNT_KEYS),
    changed, revokedTokens: revoked as number, reclaimedSessions: reclaimed as number, sessionsRemaining: remaining,
  }, DISABLE_KEYS);
}

/** The four account operation IDs, sorted. */
export const ACCOUNT_OPERATION_IDS = Object.freeze(["account.create", "account.disable", "account.get", "account.list"] as const);
export type AccountOperationId = typeof ACCOUNT_OPERATION_IDS[number];

/** Strict validators of each released DTO, the same ones the projections apply. */
const RELEASED: Readonly<Record<AccountOperationId, (value: unknown) => object>> = Object.freeze({
  "account.list": (value: unknown) => {
    const source = storedObject(value, LIST_KEYS, "invalid_account");
    const items = source.items, cursor = source.nextCursor;
    if (!Array.isArray(items) || items.length > ACCOUNT_LIST_LIMIT || (cursor !== null && (typeof cursor !== "string" || !ID.test(cursor)))) throw corrupt("invalid_account");
    const copies = items.map(item => summaryOf(item));
    // A cursor names the last item of a full page, and the page is in strictly ascending ID order.
    for (let index = 1; index < copies.length; index++) if (copies[index].accountId <= copies[index - 1].accountId) throw corrupt("invalid_account");
    if (cursor !== null && (copies.length === 0 || copies[copies.length - 1].accountId !== cursor)) throw corrupt("invalid_account");
    return pick({ items: copies, nextCursor: cursor as string | null }, LIST_KEYS);
  },
  "account.get": (value: unknown) => pick({ account: detailOf(storedObject(value, GET_KEYS, "invalid_account").account) }, GET_KEYS),
  "account.create": (value: unknown) => {
    const account = summaryOf(storedObject(value, CREATE_KEYS, "invalid_account").account);
    if (account.status !== "active" || account.tokens.length !== 0 || (account.enrollment !== null && account.enrollment !== "absent")) throw corrupt("invalid_account");
    return pick({ account }, CREATE_KEYS);
  },
  "account.disable": (value: unknown) => disabledOf(value),
});

/**
 * Whether `value` is exactly a DTO that `operation` releases: every field the
 * contract names and nothing else, each one valid, as its projection would
 * write it. For a client of the private socket (the CLI), which must neither
 * echo nor accept a reply the operation could not have released.
 */
export function isReleasedAccountResult(operation: AccountOperationId, value: unknown): boolean {
  const validate = Object.prototype.hasOwnProperty.call(RELEASED, operation) ? RELEASED[operation] : undefined;
  if (!validate) return false;
  try { return canonicalJson(validate(value)) === canonicalJson(value); } catch { return false; }
}

/** The four frozen definitions over bootstrap's ports. */
export function createAccountOperations(ports: AccountOperationPorts) {
  const store = ports?.store;
  if (typeof ports?.id !== "function" || !store || ["principal", "page", "account", "grants", "adminRevision", "disableFacts", "create", "disable"]
    .some(name => typeof (store as unknown as Record<string, unknown>)[name] !== "function")) {
    throw new TypeError("Invalid account operation ports.");
  }
  return Object.freeze({
    list: Object.freeze(listOperation(ports)),
    get: Object.freeze(getOperation(ports)),
    create: Object.freeze(createOperation(ports)),
    disable: Object.freeze(disableOperation(ports)),
  });
}
