import {
  accountId, isProjectRole, isRoleRevision, projectId, projectRoles, ROLE_LIST_LIMIT, roleDefinitions,
  type AccountId, type AccountKind, type ProjectId, type ProjectRole, type Role, type RoleChangeResult, type RoleListItem, type RoleListResult,
} from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { ACCOUNT_GET_GRANTS_LIMIT } from "./accounts";
import { trustedAuthor, verifyAuthorRow } from "./author";
import { OperationError, portFailure } from "./errors";
import type { AdmittedCommitScope, MutationOperation, ReadOperation } from "./operation";
import { canonicalJson, pick } from "./release";
import { installation, onProject, type OperationRequirement } from "./requirements";
import { absorb, isThenable } from "./synchronous";

/**
 * Role administration (D3-1b): `role.list`, `role.grant`, `role.revoke`,
 * `admin_role.grant` and `admin_role.revoke` (dispositions 3.11 and 4.8).
 *
 * Project roles need `roles:manage` on the project (a maintainer of that
 * project, or an admin, who holds maintainer everywhere); the installation
 * `admin` role needs `installation accounts:manage`, which no project role
 * yields (`575a4fe8`, point 5). Every operation is human-only
 * (`agents: false`), never on the worker listener, and administers
 * better-auth accounts: in open and token mode the runner answers
 * `unavailable`/`accounts_not_enabled` before anything is read
 * (`requiresAccounts`). The four mutations need a fresh login (full authority
 * is exempt), retain their result for replay and declare their commit point.
 *
 * Every mutation is a compare-and-set on a role revision the caller read
 * (`role.list` for a project, `account.get` for `admin`): a different current
 * revision is `conflict`/`role_revision_conflict`, also when the write would
 * change nothing. A redundant write that matches it changes nothing and keeps
 * the revision. Granting needs an active account of the role's recipient
 * kind and, for a project role, an active project; revoking is allowed on a
 * disabled account and an archived project. The last active admin's role is
 * revoked only by the trusted operator (section 4.8), checked here and again
 * inside the write's transaction (`protectLastAdmin`).
 *
 * Each mutation is one admitted phase on the store owner's sole connection:
 * the facts are read, the commit point is crossed (the durable `started`
 * record, outside any transaction) and the change runs in one store
 * transaction that re-reads the same facts, with no await in between. The
 * runner then decides again before it releases the result, so a caller who
 * removed its own authority (self-demotion) gets the refusal of the release,
 * with the effect committed, and no replay.
 *
 * Surfaces: the API on TCP and the unix socket (H), MCP (`M†`, filtered to
 * full authority by the request adapter) and the CLI (C).
 */

/** The store's role port (`SqliteStateStore.roleAdministration()`). Synchronous; every answer is validated here. */
export interface RoleAdministrationStore {
  /**
   * `{ kind, status, projectStatus, revision, held, otherActiveAdmin, grantCount }`
   * of an account and one role: raw stored kind and status (null when no
   * principal), the project's status (null for `admin` or a missing
   * project), the scope's revision, whether the role is held, whether another
   * active human admin exists, and how many grants the account holds in all.
   */
  facts(accountId: string, projectId: string | null, role: string): unknown;
  /** `{ revision, items }`: accounts holding a role on the project, after `after`, sorted by ID, at most `limit`. */
  page(projectId: string, after: string | null, limit: number): unknown;
  /** One transaction: re-reads the facts, refuses a different revision (and the last admin when protected), writes, audits; `{ changed, revision }`. */
  change(input: RoleChangeRequest): unknown;
}

export interface RoleChangeRequest {
  accountId: string;
  projectId: string | null;
  role: string;
  grant: boolean;
  expectedRevision: string;
  protectLastAdmin: boolean;
  at: string;
  author: { principalId: string; authenticationMethod: string };
}

export interface RoleOperationPorts {
  store: RoleAdministrationStore;
  /** The stored `{ kind, status }` of a principal, for the author (`SqliteStateStore.accountAdministration()`). */
  principals: { principal(id: string): unknown };
}

/** Most grants an account may hold: the bound `account.get` releases whole (it refuses, never truncates, above it). */
export const ROLE_GRANTS_LIMIT = ACCOUNT_GET_GRANTS_LIMIT;

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** Every principal kind the schema allows; only `human` and `agent` are accounts. */
const PRINCIPAL_KINDS: readonly unknown[] = Object.freeze(["owner", "human", "agent", "worker", "installation", "operator"]);

const invalid = (reason: string) => new OperationError("invalid_request", reason);
const corrupt = (reason: string) => new OperationError("internal", reason);
const conflict = (reason: string) => new OperationError("conflict", reason);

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

/** A plain object whose own keys are all in `allowed`, each a data property. */
function plainObject(raw: unknown, allowed: readonly string[], failure: (unexpected: boolean) => OperationError): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw failure(false);
  const prototype: unknown = Object.getPrototypeOf(raw);
  if (prototype !== Object.prototype && prototype !== null) throw failure(false);
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || !allowed.includes(key)) throw failure(true);
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);
    if (!descriptor || !("value" in descriptor)) throw failure(false);
  }
  return raw as Record<string, unknown>;
}
/** Input: a key outside `allowed` is `unexpected_input`, anything else malformed `invalid_input`. */
const inputObject = (raw: unknown, allowed: readonly string[]) => plainObject(raw, allowed, unexpected => invalid(unexpected ? "unexpected_input" : "invalid_input"));
/** Released or retained data: exactly the named keys, as data properties. */
function storedObject(raw: unknown, keys: readonly string[], reason: string): Record<string, unknown> {
  const value = plainObject(raw, keys, () => corrupt(reason));
  if (Object.keys(value).length !== keys.length) throw corrupt(reason);
  return value;
}

function inputAccountId(value: unknown, reason: string): AccountId {
  if (typeof value !== "string" || !ID.test(value)) throw invalid(reason);
  return accountId(value);
}
function inputProjectId(value: unknown): ProjectId {
  if (typeof value !== "string" || !ID.test(value)) throw invalid("invalid_project_id");
  return projectId(value);
}
function inputRevision(value: unknown): string {
  if (!isRoleRevision(value)) throw invalid("invalid_revision");
  return value;
}
/** An account ID as released: never the reserved operator author. */
function releasedAccountId(value: unknown, reason: string): AccountId {
  if (typeof value !== "string" || !ID.test(value) || value === OPERATOR_PRINCIPAL_ID) throw corrupt(reason);
  return accountId(value);
}
const isAccountKind = (value: unknown): value is AccountKind => value === "human" || value === "agent";
function flag(value: unknown, reason: string): boolean {
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  throw corrupt(reason);
}
/** Distinct project roles in the contract's order, at least one. */
function orderedRoles(value: unknown, reason: string): ProjectRole[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > projectRoles.length) throw corrupt(reason);
  let last = -1;
  for (const role of value) {
    const index = projectRoles.indexOf(role as ProjectRole);
    if (!isProjectRole(role) || index <= last) throw corrupt(reason);
    last = index;
  }
  return [...value] as ProjectRole[];
}

// ---------------------------------------------------------------------------
// Released DTOs

const ITEM_KEYS = Object.freeze(["accountId", "kind", "status", "roles"] as const);
const LIST_KEYS = Object.freeze(["projectId", "revision", "items", "nextCursor"] as const);
const CHANGE_KEYS = Object.freeze(["projectId", "accountId", "role", "granted", "changed", "revision"] as const);

function itemOf(value: unknown, reason: string): RoleListItem {
  const source = storedObject(value, ITEM_KEYS, reason);
  const kind = source.kind, status = source.status;
  if (!isAccountKind(kind) || (status !== "active" && status !== "disabled")) throw corrupt(reason);
  return pick({ accountId: releasedAccountId(source.accountId, reason), kind, status, roles: orderedRoles(source.roles, reason) }, ITEM_KEYS);
}

/** A released `role.list` page: strictly ascending account IDs, a cursor naming the last item of a full page. */
function listOf(value: unknown): RoleListResult {
  const reason = "invalid_role_list";
  const source = storedObject(value, LIST_KEYS, reason);
  const project = source.projectId, revision = source.revision, items = source.items, cursor = source.nextCursor;
  if (typeof project !== "string" || !ID.test(project) || !isRoleRevision(revision)) throw corrupt(reason);
  if (!Array.isArray(items) || items.length > ROLE_LIST_LIMIT || (cursor !== null && (typeof cursor !== "string" || !ID.test(cursor)))) throw corrupt(reason);
  const copies = items.map(item => itemOf(item, reason));
  for (let index = 1; index < copies.length; index++) if (copies[index].accountId <= copies[index - 1].accountId) throw corrupt(reason);
  if (cursor !== null && (copies.length === 0 || copies[copies.length - 1].accountId !== cursor)) throw corrupt(reason);
  return pick({ projectId: projectId(project), revision, items: copies, nextCursor: cursor as string | null }, LIST_KEYS);
}

type ChangeOperationId = "role.grant" | "role.revoke" | "admin_role.grant" | "admin_role.revoke";
const GRANTS: Readonly<Record<ChangeOperationId, boolean>> = Object.freeze({
  "role.grant": true, "role.revoke": false, "admin_role.grant": true, "admin_role.revoke": false,
});

/**
 * A released change of `operation`: a project role on a project for `role.*`,
 * `admin` with no project for `admin_role.*`, the resulting state the
 * operation writes, and a valid revision.
 */
function changeOf(operation: ChangeOperationId, value: unknown): RoleChangeResult {
  const reason = "invalid_role_change";
  const source = storedObject(value, CHANGE_KEYS, reason);
  const project = source.projectId, role = source.role, granted = source.granted, changed = source.changed, revision = source.revision;
  const installationRole = operation.startsWith("admin_role.");
  if (installationRole ? project !== null || role !== "admin" : typeof project !== "string" || !ID.test(project) || !isProjectRole(role)) throw corrupt(reason);
  if (granted !== GRANTS[operation] || typeof changed !== "boolean" || !isRoleRevision(revision)) throw corrupt(reason);
  return pick({
    projectId: project === null ? null : projectId(project), accountId: releasedAccountId(source.accountId, reason), role: role as Role,
    granted: granted as boolean, changed, revision,
  }, CHANGE_KEYS);
}

// ---------------------------------------------------------------------------
// Store answers

interface Facts {
  kind: AccountKind | null;
  status: "active" | "revoked" | null;
  projectStatus: "active" | "archived" | null;
  revision: string;
  held: boolean;
  otherActiveAdmin: boolean;
  grantCount: number;
}

/**
 * The facts of one account and role. A missing principal and a principal that
 * is no account (worker, installation, the reserved operator) have kind
 * `null`; a stored `owner` (retired at schema 57) is `internal`.
 */
function factsOf(raw: unknown, project: boolean): Facts {
  const reason = "invalid_stored_grant";
  if (typeof raw !== "object" || raw === null) throw corrupt(reason);
  const kind = own(raw, "kind"), status = own(raw, "status"), projectStatus = own(raw, "projectStatus"), revision = own(raw, "revision");
  const grantCount = own(raw, "grantCount");
  if (kind !== null && !PRINCIPAL_KINDS.includes(kind)) throw corrupt("invalid_stored_account");
  if (kind === "owner") throw corrupt("invalid_stored_account");
  if ((kind === null) !== (status === null) || (status !== null && status !== "active" && status !== "revoked")) throw corrupt("invalid_stored_account");
  if (project ? projectStatus !== null && projectStatus !== "active" && projectStatus !== "archived" : projectStatus !== null) throw corrupt(reason);
  if (!isRoleRevision(revision) || !Number.isSafeInteger(grantCount) || (grantCount as number) < 0) throw corrupt(reason);
  const held = flag(own(raw, "held"), reason), otherActiveAdmin = flag(own(raw, "otherActiveAdmin"), reason);
  if (held && (grantCount as number) < 1) throw corrupt(reason);
  return {
    kind: isAccountKind(kind) ? kind : null, status: kind !== null && isAccountKind(kind) ? status as "active" | "revoked" : null,
    projectStatus: projectStatus as Facts["projectStatus"], revision, held, otherActiveAdmin, grantCount: grantCount as number,
  };
}

/** One stored `role.list` row: an account (never a stored owner, worker or operator) with its project roles. */
function storedItem(row: unknown): RoleListItem {
  const reason = "invalid_stored_grant";
  const kind = own(row, "kind"), status = own(row, "status");
  if (!isAccountKind(kind) || (status !== "active" && status !== "revoked")) throw corrupt("invalid_stored_account");
  return itemOf({
    accountId: releasedAccountId(own(row, "accountId"), "invalid_stored_account"), kind, status: status === "active" ? "active" : "disabled",
    roles: orderedRoles(own(row, "roles"), reason),
  }, reason);
}

/**
 * A write of the port past the commit point. A throw passes through unchanged
 * (the runner reports it as an unknown outcome); a thenable is absorbed and is
 * `internal`/`role_write_not_synchronous`, never a success.
 */
function written(value: unknown): unknown {
  if (isThenable(value)) { absorb(value); throw corrupt("role_write_not_synchronous"); }
  return value;
}

// ---------------------------------------------------------------------------
// Definitions

const LIST_REQUIREMENT: OperationRequirement = Object.freeze({ require: onProject("roles:manage", "project"), agents: false });
const PROJECT_REQUIREMENT: OperationRequirement = Object.freeze({ require: onProject("roles:manage", "project"), agents: false, freshLogin: true });
const ADMIN_REQUIREMENT: OperationRequirement = Object.freeze({ require: installation("accounts:manage"), agents: false, freshLogin: true });
/** Never the worker listener. MCP (`M†`) is filtered to full authority by its request adapter. */
const EXCLUDED = Object.freeze(["worker"] as const);
const projectResource = (input: { projectId: ProjectId }) => Object.freeze({ project: Object.freeze({ kind: "project" as const, id: input.projectId }) });
const NO_RESOURCES = () => Object.freeze({});

interface ListInput { projectId: ProjectId; limit: number; cursor: AccountId | null }
interface ProjectChangeInput { projectId: ProjectId; accountId: AccountId; role: ProjectRole; expectedRevision: string }
interface AdminChangeInput { accountId: AccountId; expectedRevision: string }

function listOperation(ports: RoleOperationPorts): ReadOperation<ListInput, RoleListResult, RoleListResult> {
  return {
    id: "role.list", kind: "read", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: LIST_REQUIREMENT,
    parse(raw) {
      const input = inputObject(raw, ["projectId", "limit", "cursor"]);
      const project = inputProjectId(input.projectId);
      const limit = input.limit === undefined ? ROLE_LIST_LIMIT : input.limit;
      if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > ROLE_LIST_LIMIT) throw invalid("invalid_limit");
      const cursor = input.cursor === undefined || input.cursor === null ? null : inputAccountId(input.cursor, "invalid_cursor");
      return { projectId: project, limit: limit as number, cursor };
    },
    resources: projectResource,
    read(input: ListInput): RoleListResult {
      const answer = port(() => ports.store.page(input.projectId, input.cursor, input.limit + 1), "role_read_failed");
      const revision = own(answer, "revision"), rows = own(answer, "items");
      if (!isRoleRevision(revision) || !Array.isArray(rows) || rows.length > input.limit + 1) throw corrupt("invalid_stored_grant");
      const items = rows.map(storedItem);
      // The store's order is the cursor's order: strictly ascending IDs after the cursor.
      let previous: string | null = input.cursor;
      for (const item of items) {
        if (previous !== null && item.accountId <= previous) throw corrupt("invalid_stored_grant");
        previous = item.accountId;
      }
      const page = items.slice(0, input.limit);
      return { projectId: input.projectId, revision, items: page, nextCursor: items.length > input.limit ? page[page.length - 1].accountId : null };
    },
    publicKeys: LIST_KEYS,
    project: listOf,
  };
}

/** The author of a mutation (S2 attribution), verified against its stored row before the commit point. */
function verifiedAuthor(ports: RoleOperationPorts, scope: AdmittedCommitScope) {
  const author = trustedAuthor(scope.authority);
  verifyAuthorRow(author, port(() => ports.principals.principal(author.principalId), "principal_read_failed"));
  return { principalId: author.principalId, authenticationMethod: author.authenticationMethod };
}

interface Change { projectId: ProjectId | null; accountId: AccountId; role: Role; grant: boolean; expectedRevision: string }

/** The one effect of every role mutation; see the module comment for its preconditions. */
function changeRole(ports: RoleOperationPorts, change: Change, scope: AdmittedCommitScope): RoleChangeResult {
  // 1. Preconditions, all in this admitted phase.
  const author = verifiedAuthor(ports, scope);
  const facts = factsOf(port(() => ports.store.facts(change.accountId, change.projectId, change.role), "role_read_failed"), change.projectId !== null);
  // A worker, the installation principal and the reserved operator author are not accounts.
  if (facts.kind === null) throw new OperationError("not_found", "account_not_found");
  const recipient = roleDefinitions[change.role].recipient;
  if (change.grant && recipient !== "any" && recipient !== facts.kind) throw invalid("invalid_role_recipient");
  // The compare-and-set: also a redundant write decided on a stale revision is refused.
  if (facts.revision !== change.expectedRevision) throw conflict("role_revision_conflict");
  // The resolver found the project in this phase; its store row is gone only if the store is inconsistent.
  if (change.projectId !== null && facts.projectStatus === null) throw new OperationError("not_found", "project_not_found");
  if (change.grant) {
    // Also a redundant grant: a grant is never confirmed to a disabled account or on an archived project.
    if (facts.status !== "active") throw conflict("account_disabled");
    if (change.projectId !== null && facts.projectStatus !== "active") throw conflict("project_archived");
    if (!facts.held && facts.grantCount >= ROLE_GRANTS_LIMIT) throw conflict("role_limit_reached");
  }
  // Only the trusted live operator (its socket or lock revalidated in this phase) may revoke the last active admin.
  // A project role named `operator` is an ordinary role of a human account and changes nothing here.
  const operator = scope.authority.actor.kind === "operator";
  const protectLastAdmin = change.role === "admin" && !change.grant && !operator;
  if (protectLastAdmin && facts.held && facts.kind === "human" && facts.status === "active" && !facts.otherActiveAdmin) throw conflict("last_admin");
  const at = new Date(scope.now).toISOString();
  // 2. The durable `started` record, never inside the role transaction.
  scope.commit();
  // 3. One transaction re-reads the same facts, writes the grant or its removal, and audits.
  const outcome = written(ports.store.change({
    accountId: change.accountId, projectId: change.projectId, role: change.role, grant: change.grant,
    expectedRevision: change.expectedRevision, protectLastAdmin, at, author,
  }));
  const changed = own(outcome, "changed"), revision = own(outcome, "revision");
  // A redundant write changes nothing and keeps the revision; a change always moves it.
  if (typeof changed !== "boolean" || changed !== (facts.held !== change.grant) || !isRoleRevision(revision)
    || (changed ? revision === change.expectedRevision : revision !== change.expectedRevision)) throw corrupt("invalid_role_outcome");
  return { projectId: change.projectId, accountId: change.accountId, role: change.role, granted: change.grant, changed, revision };
}

function projectChangeOperation(ports: RoleOperationPorts, id: "role.grant" | "role.revoke"): MutationOperation<ProjectChangeInput, RoleChangeResult, RoleChangeResult> {
  const grant = GRANTS[id];
  return {
    id, kind: "mutation", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: PROJECT_REQUIREMENT,
    retain: true,
    parse(raw) {
      const input = inputObject(raw, ["projectId", "accountId", "role", "expectedRevision"]);
      const project = inputProjectId(input.projectId), account = inputAccountId(input.accountId, "invalid_account_id");
      // Project roles only: `admin` is `admin_role.*`, never a project grant.
      if (!isProjectRole(input.role)) throw invalid("invalid_role");
      return { projectId: project, accountId: account, role: input.role, expectedRevision: inputRevision(input.expectedRevision) };
    },
    resources: projectResource,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run: (input: ProjectChangeInput, scope: AdmittedCommitScope) => changeRole(ports, { ...input, grant }, scope),
    },
    publicKeys: CHANGE_KEYS,
    project: result => changeOf(id, result),
  };
}

function adminChangeOperation(ports: RoleOperationPorts, id: "admin_role.grant" | "admin_role.revoke"): MutationOperation<AdminChangeInput, RoleChangeResult, RoleChangeResult> {
  const grant = GRANTS[id];
  return {
    id, kind: "mutation", excludedListeners: EXCLUDED, requiresAccounts: true, requirement: ADMIN_REQUIREMENT,
    retain: true,
    parse(raw) {
      const input = inputObject(raw, ["accountId", "expectedRevision"]);
      return { accountId: inputAccountId(input.accountId, "invalid_account_id"), expectedRevision: inputRevision(input.expectedRevision) };
    },
    resources: NO_RESOURCES,
    effect: {
      mode: "admitted",
      commitPoint: "declared",
      run: (input: AdminChangeInput, scope: AdmittedCommitScope) => changeRole(ports, { ...input, projectId: null, role: "admin", grant }, scope),
    },
    publicKeys: CHANGE_KEYS,
    project: result => changeOf(id, result),
  };
}

/** The five role operation IDs, sorted. */
export const ROLE_OPERATION_IDS = Object.freeze(["admin_role.grant", "admin_role.revoke", "role.grant", "role.list", "role.revoke"] as const);
export type RoleOperationId = typeof ROLE_OPERATION_IDS[number];

/** Strict validators of each released DTO, the same ones the projections apply. */
const RELEASED: Readonly<Record<RoleOperationId, (value: unknown) => object>> = Object.freeze({
  "role.list": listOf,
  "role.grant": (value: unknown) => changeOf("role.grant", value),
  "role.revoke": (value: unknown) => changeOf("role.revoke", value),
  "admin_role.grant": (value: unknown) => changeOf("admin_role.grant", value),
  "admin_role.revoke": (value: unknown) => changeOf("admin_role.revoke", value),
});

/**
 * Whether `value` is exactly a DTO that `operationId` releases: every field
 * the contract names and nothing else, each one valid, as its projection
 * would write it. For a client of the private socket (the CLI), which must
 * neither echo nor accept a reply the operation could not have released.
 * `false` for any other operation ID.
 */
export function isReleasedRoleResult(operationId: string, value: unknown): boolean {
  const validate = typeof operationId === "string" && Object.prototype.hasOwnProperty.call(RELEASED, operationId)
    ? RELEASED[operationId as RoleOperationId] : undefined;
  if (!validate) return false;
  try { return canonicalJson(validate(value)) === canonicalJson(value); } catch { return false; }
}

/** The five frozen definitions over bootstrap's ports. */
export function createRoleOperations(ports: RoleOperationPorts) {
  const store = ports?.store, principals = ports?.principals;
  if (!store || !principals || typeof principals.principal !== "function"
    || ["facts", "page", "change"].some(name => typeof (store as unknown as Record<string, unknown>)[name] !== "function")) {
    throw new TypeError("Invalid role operation ports.");
  }
  return Object.freeze({
    list: Object.freeze(listOperation(ports)),
    grant: Object.freeze(projectChangeOperation(ports, "role.grant")),
    revoke: Object.freeze(projectChangeOperation(ports, "role.revoke")),
    adminGrant: Object.freeze(adminChangeOperation(ports, "admin_role.grant")),
    adminRevoke: Object.freeze(adminChangeOperation(ports, "admin_role.revoke")),
  });
}
