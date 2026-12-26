import type { ProjectWorker } from "./remote-results";
/**
 * Browser-safe vocabulary of the unified authorization contract (Knowledge
 * task 040062b4, contract v1). Unreleased: nothing in the product reads it yet.
 *
 * The permission list and the six roles are closed. There are no wildcards and
 * no custom roles; changing either is a contract change, not configuration.
 * Every exported list and table is frozen, so no holder can widen it.
 */

declare const brand: unique symbol;
type Brand<T, Name extends string> = T & { readonly [brand]: Name };

/** Durable project identity. Never interchangeable with a registration ID. */
export type ProjectId = Brand<string, "ProjectId">;
/** One machine registration of a project. */
export type RegistrationId = Brand<string, "RegistrationId">;
/** A human or agent account. */
export type AccountId = Brand<string, "AccountId">;

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
function brandId<T extends string>(value: unknown, kind: string): T {
  if (typeof value !== "string" || !ID_PATTERN.test(value)) throw new TypeError(`Invalid ${kind}.`);
  return value as T;
}
export const projectId = (value: unknown): ProjectId => brandId<ProjectId>(value, "project ID");
export const registrationId = (value: unknown): RegistrationId => brandId<RegistrationId>(value, "registration ID");
export const accountId = (value: unknown): AccountId => brandId<AccountId>(value, "account ID");

export const projectPermissions = Object.freeze([
  "project:read", "project:manage",
  "logs:read", "storage:read", "storage:manage",
  "config:read", "config:write", "profiles:select",
  "claims:manage", "runtime:control", "runtime:administer",
  "tests:run", "tests:read",
  "knowledge:read", "knowledge:write", "knowledge:approve", "knowledge:export", "knowledge:import",
  "attachments:read", "attachments:write",
  "secrets:read", "secrets:write",
  "roles:manage", "worker:execute",
] as const);
export type ProjectPermission = typeof projectPermissions[number];

export const installationPermissions = Object.freeze([
  "accounts:manage", "projects:create",
  "capacity:read", "capacity:write", "settings:write",
  "backups:manage", "workers:manage", "diagnostics:read", "vault:recover",
] as const);
export type InstallationPermission = typeof installationPermissions[number];

export type Permission = ProjectPermission | InstallationPermission;
export const permissions: readonly Permission[] = Object.freeze([...projectPermissions, ...installationPermissions]);
export type PermissionScope = "project" | "installation";

export function permissionScope(permission: Permission): PermissionScope {
  return (installationPermissions as readonly string[]).includes(permission) ? "installation" : "project";
}
export function isProjectPermission(value: unknown): value is ProjectPermission {
  return typeof value === "string" && (projectPermissions as readonly string[]).includes(value);
}
export function isInstallationPermission(value: unknown): value is InstallationPermission {
  return typeof value === "string" && (installationPermissions as readonly string[]).includes(value);
}

export const roles = Object.freeze(["reader", "operator", "maintainer", "secrets", "executor", "admin"] as const);
export type Role = typeof roles[number];
/** Which account kind may hold a role. Checked when granting and again on every evaluation. */
export type RoleRecipient = "any" | "human" | "agent";

export interface RoleDefinition {
  /** A project role is granted on one project; the installation role on the installation. */
  scope: PermissionScope;
  recipient: RoleRecipient;
  /**
   * For a project role: its permissions on that project. For `admin`: its
   * installation permissions plus the project permissions it holds on every
   * project. A project grant never yields an installation permission.
   */
  permissions: readonly Permission[];
}

const reader = ["project:read", "logs:read", "storage:read", "config:read", "tests:read", "knowledge:read", "attachments:read"] as const;
const operator = [...reader, "claims:manage", "runtime:control", "tests:run", "profiles:select", "knowledge:write", "attachments:write"] as const;
const maintainer = [...operator, "config:write", "storage:manage", "roles:manage", "knowledge:approve", "knowledge:export",
  "knowledge:import", "project:manage", "runtime:administer"] as const;

/** Contract v1 role table. `admin` inherits maintainer everywhere but never `secrets`. */
export const roleDefinitions: Readonly<Record<Role, Readonly<RoleDefinition>>> = Object.freeze({
  reader: Object.freeze({ scope: "project", recipient: "any", permissions: Object.freeze([...reader]) }),
  operator: Object.freeze({ scope: "project", recipient: "any", permissions: Object.freeze([...operator]) }),
  maintainer: Object.freeze({ scope: "project", recipient: "human", permissions: Object.freeze([...maintainer]) }),
  secrets: Object.freeze({ scope: "project", recipient: "any", permissions: Object.freeze(["secrets:read", "secrets:write"] as const) }),
  executor: Object.freeze({ scope: "project", recipient: "agent", permissions: Object.freeze(["worker:execute"] as const) }),
  admin: Object.freeze({ scope: "installation", recipient: "human", permissions: Object.freeze([...installationPermissions, ...maintainer]) }),
});

export function isRole(value: unknown): value is Role {
  return typeof value === "string" && (roles as readonly string[]).includes(value);
}

export const actorKinds = Object.freeze(["installation", "operator", "human", "agent"] as const);
export type ActorKind = typeof actorKinds[number];
/** `installation` and `operator` hold full authority; human and agent are evaluated by grants. */
export const fullAuthorityKinds: readonly ActorKind[] = Object.freeze(["installation", "operator"]);

/** Target modes. The former `legacy` mode is not part of the contract and accepts nothing. */
export const authenticationModes = Object.freeze(["open", "token", "better-auth"] as const);
export type AuthenticationMode = typeof authenticationModes[number];
/**
 * Listener boundaries. `api` is the TCP HTTP API (including the browser), `mcp`
 * the TCP MCP endpoint, `worker` the remote-worker protocol, `unix` the local
 * socket, `offline` a CLI invocation holding the exclusive controller lock.
 */
export const listenerKinds = Object.freeze(["api", "mcp", "worker", "unix", "offline"] as const);
export type ListenerKind = typeof listenerKinds[number];

/** Fresh-login window: `0 <= now - authenticatedAt < 600000` from current provider evidence. */
export const FRESH_LOGIN_WINDOW_MS = 600_000;

export const errorCategories = Object.freeze([
  "unauthenticated", "forbidden", "login_stale", "not_found", "invalid_request", "conflict", "claim_held",
  "rate_limited", "busy", "unavailable", "internal", "payload_too_large", "gone", "outcome_unknown",
] as const);
export type ErrorCategory = typeof errorCategories[number];

/**
 * Default status per category. Transport-boundary statuses (405, media type,
 * framing, provider 502) stay in the adapter and are not categories.
 * `outcome_unknown` uses 409 so that generic clients never retry it as a 503.
 */
export const errorCategoryStatus: Readonly<Record<ErrorCategory, number>> = Object.freeze({
  unauthenticated: 401, forbidden: 403, login_stale: 403, not_found: 404, invalid_request: 400, conflict: 409,
  claim_held: 409, rate_limited: 429, busy: 503, unavailable: 503, internal: 500, payload_too_large: 413, gone: 410,
  outcome_unknown: 409,
});

/**
 * - `retry`: the same request may be repeated; execution never began.
 * - `reauthenticate`: authenticate again, then repeat.
 * - `inspect_first`: an effect may have happened or its cleanup is unconfirmed; inspect before any retry.
 * - `none`: repeating the same request will not succeed or must not be done.
 */
export const retryDispositions = Object.freeze(["retry", "reauthenticate", "inspect_first", "none"] as const);
export type RetryDisposition = typeof retryDispositions[number];

/** For mutations. Reads report `null`. */
export const effectStates = Object.freeze(["not_started", "committed", "unknown", "cleanup_unconfirmed"] as const);
export type EffectState = typeof effectStates[number];

/** The released shape of every error, on every transport. */
export interface PublicOperationError {
  category: ErrorCategory;
  status: number;
  /** Machine-readable, stable, never a localized message. */
  reason: string;
  retry: RetryDisposition;
  effect: EffectState | null;
}

/**
 * `exempt`: installation and operator need no fresh login. `satisfied` /
 * `stale`: current provider evidence of a human session. `unavailable`: an
 * agent can never satisfy a fresh-login requirement.
 */
export type FreshLoginState = "exempt" | "satisfied" | "stale" | "unavailable";

/** Result of `session.describe`: a hint for clients, never a cached authorization decision. */
export interface SessionDescription {
  actor: { kind: ActorKind; accountId: AccountId | null };
  mode: AuthenticationMode;
  listener: ListenerKind;
  fullAuthority: boolean;
  installationPermissions: InstallationPermission[];
  /**
   * A prefix of projects visible to the caller, sorted by ID: a project on which the
   * account holds at least one active role (any of the five project roles), every
   * project for `admin`, every project for full authority. Visibility grants no
   * permission: `permissions` lists what is actually held there, which may be
   * only `worker:execute` or `secrets:*`. At most 500 entries, fewer when the
   * operation's serialized-DTO byte budget is reached; see `projectsTruncated`.
   */
  projects: { projectId: ProjectId; permissions: ProjectPermission[] }[];
  /** True when more visible projects exist than this bounded description lists. */
  projectsTruncated: boolean;
  freshLogin: { state: FreshLoginState; validUntil: string | null };
}

/** Runtime phase of a registration's managed server (`RuntimePhase` of the runtime contract). */
export type RegistrationPhase = "stopped" | "starting" | "running" | "stopping" | "failed";
/**
 * Claim relation of the caller. `own` means a claim held by the caller's
 * exact coordination session. A second session of the same account sees `other`.
 */
export type ClaimRelation = "none" | "own" | "other";

/** Registration fields every holder of `project:read` on its project receives. */
export interface RegistrationSummary {
  registrationId: RegistrationId;
  name: string;
  port: number;
  phase: RegistrationPhase;
  /** The running worktree, otherwise the selected one, otherwise null. */
  worktreePath: string | null;
  claim: ClaimRelation;
  /** The claimed path, independent of the runtime placement. Omitted when unclaimed. */
  claimWorktreePath?: string;
  /**
   * The registration's observed mapping version, the `expectedMappingVersion`
   * of `registration.detach` and `registration.move`. Null for a stored row
   * not stamped yet, which neither mutation accepts. Never a project revision.
   */
  mappingVersion: number | null;
}

/**
 * Why the managed server of a `failed` registration is not running. The browser
 * localizes the code; `unknown` is a failure the runtime did not classify.
 */
export interface RegistrationFailure {
  code: "port_in_use" | "missing_dev_script" | "missing_dependency" | "invalid_arguments" | "missing_executable" | "resource_limit" | "startup_timeout" | "process_exit" | "unknown";
  /** Redacted, bounded output of the failed start. Only with `logs:read` on the project. */
  details?: string;
}
/** Placement detail of one registration. Detail only, except on a parentless list item which has no detail page. */
export interface RegistrationPlacementDetail {
  /** Null unless the phase is `failed`. */
  failure: RegistrationFailure | null;
  /** Only with `config:read` on the project. */
  repositoryPath?: string;
}
/** Detail only, except on a parentless list item which has no detail page. */
export interface RegistrationPlacementFacts {
  selectedWorktreePath: string | null;
  startedAt: string | null;
  managedServer: boolean;
}
/** Detail only, except on a parentless list item which has no detail page. */
export interface RegistrationClaimActions {
  /** Only the exact owning session with claims:manage. Expiry is an ISO instant. */
  ownClaim?: { claimId: string; worktreePath: string; expiresAt: string };
  /** Another session's claim, only for non-agent administrators on API or online unix. */
  forceReleaseClaimId?: string;
}

/** One `project.list` item: a project, or (full authority only) a parentless registration with `projectId` null. */
export interface ProjectListItem {
  projectId: ProjectId | null;
  /** The project's name; for a parentless item, the registration's name. */
  name: string;
  /** Knowledge status of the project; null for a parentless item. */
  status: "active" | "archived" | null;
  /** Sorted by registration ID, at most `MAX_PROJECT_REGISTRATIONS`. */
  registrations: Array<RegistrationSummary & RegistrationClaimActions & Partial<RegistrationPlacementDetail & RegistrationPlacementFacts>>;
  registrationsTruncated: boolean;
}
export interface ProjectListResult { items: ProjectListItem[]; nextCursor: string | null }

/**
 * Holder identity of an active claim (dispositions 4.9), released only with
 * `claims:manage` on the project. Identity only: never the claim's reason,
 * owner string, times, lease or credential.
 */
export interface ClaimHolder {
  kind: ActorKind;
  /** The holder's account, when the claim is bound to one that the contract can name; otherwise null. */
  accountId: AccountId | null;
}
/** `project.status` detail of one registration. Gated fields are absent, never null, when not released. */
export interface RegistrationStatus extends RegistrationSummary, RegistrationClaimActions, RegistrationPlacementDetail, RegistrationPlacementFacts {
  /** Only with `config:read` on the project. */
  launch?: { executable: string; args: string[] };
  /** Only with `claims:manage` on the project, and only when a claim exists. */
  claimHolder?: ClaimHolder;
}
/**
 * Input of `project.status`. `afterRegistrationId` starts the registration page
 * strictly after that ID in registration ID order; it need not name an existing
 * registration. Absent or null starts at the first.
 */
export interface ProjectStatusInput { projectId: ProjectId; compact?: boolean; afterRegistrationId?: RegistrationId | null }
export interface ProjectStatusResult {
  projectId: ProjectId;
  name: string;
  status: "active" | "archived";
  /** Safe Knowledge metadata (OPEN-13): revision and whether the caller may write Knowledge there. Never content. */
  revision: number;
  writable: boolean;
  compact: boolean;
  /** Detail entries, or summary entries when `compact`; sorted by registration ID, at most `MAX_PROJECT_REGISTRATIONS`, after `afterRegistrationId`. */
  registrations: Array<RegistrationStatus | RegistrationSummary>;
  /** More registrations follow this page: ask again with the last one's ID as `afterRegistrationId`. */
  registrationsTruncated: boolean;
  /** The workers that verify pushed commits of this project, by worker ID. Only with `tests:run`, and never in the compact form. */
  workers?: ProjectWorker[];
}

/**
 * Input of `project.worktrees`: a project, for all its registrations, or one
 * registration, which also reaches a parentless one (full authority only).
 * `afterWorktreePath` continues one registration's listing after that tree, in
 * Git's order; a tree Git no longer lists is `conflict`/`resource_changed`.
 */
export type ProjectWorktreesInput =
  | { projectId: ProjectId; insights?: boolean }
  | { registrationId: RegistrationId; insights?: boolean; afterWorktreePath?: string };
/**
 * What decides whether a tree may be cleaned up, released only on `insights: true`.
 * Null means Git could not answer: a caller treats the tree as in use.
 */
export interface WorktreeInsights {
  lastCommitAt: string | null;
  /** Whether the branch is merged into `mergedInto`; false for the default branch itself. */
  merged: boolean | null;
  mergedInto: string | null;
  isDefaultBranch: boolean | null;
  /** The controller's last recorded launch of this registration from the tree. */
  lastLaunchedAt: string | null;
}
/** Field allowlist of one discovered worktree (dispositions, row `project.worktrees`). */
export interface DiscoveredWorktree {
  path: string;
  branch: string | null;
  head: string;
  shortHead: string;
  detached: boolean;
  locked: boolean;
  prunable: boolean;
  /** Null when Git could not read the tree's status (its registration is then `partial`). */
  dirty: boolean | null;
  insights?: WorktreeInsights;
}
export interface RegistrationWorktrees {
  registrationId: RegistrationId;
  /**
   * `complete`: every released tree has its status. `partial`: Git listed the
   * trees but could not read the status of at least one (`dirty: null`).
   * `unavailable`: the listing failed; nothing about the failure is released.
   */
  discovery: "complete" | "partial" | "unavailable";
  worktrees: DiscoveredWorktree[];
  worktreesTruncated: boolean;
}
export interface ProjectWorktreesResult {
  /** The registration's project for a registration-addressed read; null for a parentless registration. */
  projectId: ProjectId | null;
  registrations: RegistrationWorktrees[];
  registrationsTruncated: boolean;
}

/**
 * A thread as `knowledge.create_thread` releases it: eight named fields, the
 * stored values. `createdBy` is the stored principal ID (an account ID, or
 * `installation` for the installation and the operator).
 */
export interface KnowledgeThreadDto {
  id: string;
  projectId: ProjectId;
  title: string;
  body: string;
  revision: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}
export interface KnowledgeCreateThreadResult { thread: KnowledgeThreadDto }

/**
 * Account administration (D3-1a; dispositions 3.11 and 4.8). Every account
 * operation acts on better-auth accounts; in open and token mode it answers
 * `unavailable`/`accounts_not_enabled`. The DTOs below are the complete
 * release: never a credential, verifier, provider subject, session, secret or
 * usage time.
 */
export type AccountKind = "human" | "agent";
/** `disabled` is a stored `revoked` principal: it holds no authority, and its history and grants are kept. */
export type AccountStatus = "active" | "disabled";
/**
 * Provider enrollment of a human (an active, only revoked, or no provider
 * subject mapping); `null` for an agent. Never the subject itself.
 */
export type AccountEnrollment = "absent" | "active" | "revoked";

/** Most accounts one `account.list` page releases. */
export const ACCOUNT_LIST_LIMIT = 20;
/** Most agent tokens released per account, active ones first, then newest. */
export const ACCOUNT_TOKENS_LIMIT = 8;

/** Metadata of one agent token. The token, its verifier and its last use are never released. */
export interface AccountTokenSummary {
  tokenId: string;
  label: string;
  status: "active" | "revoked";
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
}
export interface AccountSummary {
  accountId: AccountId;
  kind: AccountKind;
  status: AccountStatus;
  enrollment: AccountEnrollment | null;
  /** At most `ACCOUNT_TOKENS_LIMIT`; always empty for a human. */
  tokens: AccountTokenSummary[];
  tokensTruncated: boolean;
}
export interface AccountListResult { items: AccountSummary[]; nextCursor: string | null }

/** Project roles of one project, in the contract's role order. */
export interface AccountProjectRoles { projectId: ProjectId; roles: Role[] }
/**
 * Every role the account holds as stored, also while it is disabled (the
 * stored grants, not the effective permissions of a decision). Never
 * truncated: a read that cannot release them all refuses.
 */
export interface AccountRoles {
  installation: Array<Extract<Role, "admin">>;
  /** Sorted by project ID. */
  projects: AccountProjectRoles[];
}
export interface AccountDetail extends AccountSummary {
  roles: AccountRoles;
  /** Revision of the account's installation `admin` role: the `expectedRevision` of `admin_role.grant` and `admin_role.revoke`. */
  adminRevision: RoleRevision;
}
export interface AccountGetResult { account: AccountDetail }

/** A created account holds no token, role or enrollment. */
export interface AccountCreateResult { account: AccountSummary }

export interface AccountDisableResult {
  account: { accountId: AccountId; kind: AccountKind; status: "disabled" };
  /** False when the account was already disabled; the cleanup still ran. */
  changed: boolean;
  /** Active credentials this call revoked. */
  revokedTokens: number;
  /** Provider sessions this call removed. */
  reclaimedSessions: number;
  /** More provider sessions are stored than one call removes; repeating the disable removes them. They carry no authority. */
  sessionsRemaining: boolean;
}

/**
 * Agent token administration (D3-1c; dispositions 3.11 and 4.3). Like account
 * administration it acts on better-auth accounts only; in open and token mode
 * it answers `unavailable`/`accounts_not_enabled`. An agent account holds one
 * active token: `account.token_issue` replaces it atomically and delivers the
 * new token once.
 */
export interface AccountTokenIssueInput {
  accountId: AccountId;
  /** Absent: `Agent token`. Otherwise 1 to 120 UTF-16 code units after trimming, without control characters. */
  label?: string;
  /** Absent or null: no expiry. Otherwise a future canonical UTC instant (`YYYY-MM-DDTHH:mm:ss.sssZ`). */
  expiresAt?: string | null;
}
/** What `account.token_issue` retains and a replay returns: never the token. */
export interface AccountTokenReceipt { accountId: AccountId; tokenId: string; expiresAt: string | null }
/**
 * The first response carries the token, once. A replay of the same request
 * returns the receipt alone, without a `token` key, also after a later issue
 * replaced that token: it never presents a superseded token as current.
 */
export type AccountTokenIssueResult = (AccountTokenReceipt & { token: string }) | AccountTokenReceipt;

export interface AccountTokenRevokeInput { accountId: AccountId; tokenId: string }
/** `changed` is false when the token was already revoked. */
export interface AccountTokenRevokeResult { accountId: AccountId; tokenId: string; changed: boolean }

/**
 * Provider account administration (D3-1d; dispositions 3.11, 4.3 and 4.8):
 * `account.enroll` and `account.recover`. Like account administration they
 * act on better-auth accounts only; in open and token mode they answer
 * `unavailable`/`accounts_not_enabled`. Both carry a password and are
 * secret-bearing: what is retained and replayed is the receipt alone.
 */
/** Most UTF-16 code units of an email or a name, after trimming. */
export const ACCOUNT_PROVIDER_TEXT_LENGTH = 1024;
/** Fewest and most UTF-16 code units of a password, which is never trimmed or normalized. */
export const ACCOUNT_PASSWORD_MIN_LENGTH = 12;
export const ACCOUNT_PASSWORD_MAX_LENGTH = 256;
/**
 * Enrolls a human account with the provider. `email` is trimmed and
 * lowercased and must look like `local@domain`; `name` is trimmed. Both are
 * 1 to 1024 code units without control characters or lone surrogates.
 * Factor enrollment stays with the provider ceremonies.
 */
export interface AccountEnrollInput { accountId: AccountId; email: string; name: string; password: string }
/**
 * Gives an enrolled human account a new password. `factors` absent or
 * `preserve` keeps its factors; `reset` removes them. It does not by itself
 * re-enable a disabled account.
 */
export interface AccountRecoverInput { accountId: AccountId; newPassword: string; factors?: "preserve" | "reset" }
/**
 * The whole result of `account.enroll` and `account.recover`, first response
 * and replay alike. `revision` (32 lowercase hexadecimal digits) is a random
 * ID of this administration change, recorded in its audit event. It names
 * the change only: never the password, the email, factor data or whether a
 * later change superseded it.
 */
export interface AccountProviderReceipt { accountId: AccountId; revision: string }

/**
 * Role administration (D3-1b; dispositions 3.11 and 4.8). Like account
 * administration it acts on better-auth accounts only; in open and token mode
 * it answers `unavailable`/`accounts_not_enabled`. Project roles are granted
 * and revoked per project (`role.*`, `roles:manage` on the project); the
 * installation `admin` role only through `admin_role.*` (`accounts:manage`).
 */
export type ProjectRole = Exclude<Role, "admin">;
/** The five project roles, in the contract's role order. */
export const projectRoles: readonly ProjectRole[] = Object.freeze(roles.filter((role): role is ProjectRole => role !== "admin"));
export function isProjectRole(value: unknown): value is ProjectRole {
  return typeof value === "string" && (projectRoles as readonly string[]).includes(value);
}

/**
 * An opaque role revision: exactly `0` (nothing was ever granted in that
 * scope) or 32 lowercase hexadecimal digits. Every role mutation names the
 * revision it was decided on (`expectedRevision`); a different current
 * revision is `conflict`/`role_revision_conflict`, also when the write would
 * change nothing.
 */
export type RoleRevision = string;
export function isRoleRevision(value: unknown): value is RoleRevision {
  return typeof value === "string" && /^(?:0|[0-9a-f]{32})$/.test(value);
}

/** Most accounts one `role.list` page releases. */
export const ROLE_LIST_LIMIT = 20;

/** One account holding at least one role on the project, also while it is disabled. */
export interface RoleListItem {
  accountId: AccountId;
  kind: AccountKind;
  status: AccountStatus;
  /** Distinct, in the contract's role order; never empty. */
  roles: ProjectRole[];
}
export interface RoleListResult {
  projectId: ProjectId;
  /** The project's role revision: the `expectedRevision` of `role.grant` and `role.revoke` on it. */
  revision: RoleRevision;
  /** Sorted by account ID. */
  items: RoleListItem[];
  nextCursor: string | null;
}

/** Input of `role.grant` and `role.revoke`. */
export interface RoleChangeInput { projectId: ProjectId; accountId: AccountId; role: ProjectRole; expectedRevision: RoleRevision }
/** Input of `admin_role.grant` and `admin_role.revoke`. */
export interface AdminRoleChangeInput { accountId: AccountId; expectedRevision: RoleRevision }

/**
 * Result of every role mutation. `projectId` is null and `role` is `admin`
 * for the installation role. `granted` is the resulting state; `changed` is
 * false for a redundant write, which leaves `revision` as it was.
 */
export interface RoleChangeResult {
  projectId: ProjectId | null;
  accountId: AccountId;
  role: Role;
  granted: boolean;
  changed: boolean;
  revision: RoleRevision;
}

/**
 * Coordination sessions (D1c-1; dispositions 3.1 and 4.3). Unmounted. Each
 * operation takes exactly `{}`: the listener presents the session separately,
 * and no payload names an owner. Times are canonical UTC instants
 * (`YYYY-MM-DDTHH:mm:ss.sssZ`); a session ID is a lowercase version-4 UUID.
 */
export const COORDINATION_OPERATION_IDS = Object.freeze(["coordination.close", "coordination.open", "coordination.renew"] as const);
export type CoordinationOperationId = typeof COORDINATION_OPERATION_IDS[number];

/** What `coordination.open` retains and a replay of its key returns, also after the session expired: never the secret. */
export interface CoordinationOpenReceipt { sessionId: string }
/**
 * The first response carries the secret (`wcs_<sessionId>_<64 hex>`) and the
 * first-use deadline, once. A replay returns the receipt alone. A lost first
 * response is repaired by opening a new session under a new key.
 */
export type CoordinationOpenResult = (CoordinationOpenReceipt & { secret: string; expiresAt: string }) | CoordinationOpenReceipt;
/** The renewed deadline; the session's identity and generation are unchanged. */
export interface CoordinationRenewResult { sessionId: string; expiresAt: string }
/** The original terminal result; a repeat close during the receipt's retention returns the same one. */
export interface CoordinationCloseResult { sessionId: string; closedAt: string }
