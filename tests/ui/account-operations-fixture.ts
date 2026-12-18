import { createHmac, randomBytes } from "node:crypto";

import {
  projectRoles,
  type AccountCreateResult, type AccountDetail, type AccountDisableResult, type AccountGetResult, type AccountId, type AccountListResult,
  type AccountProjectRoles, type AccountProviderReceipt, type AccountSummary, type AccountTokenIssueResult, type AccountTokenReceipt, type AccountTokenRevokeResult,
  type AccountTokenSummary, type ProjectRole, type RoleChangeResult, type RoleListResult,
} from "../../src/features/account-admin/account-admin-client";

/**
 * Fixture-side state of the account and role operations for the
 * static-export browser tests. Answers follow the released contract
 * (docs/authorization-contract.md, account and role administration): the
 * direct success shape, the public error envelope, ascending-ID pages of at
 * most 20, retained results per idempotency key, role revisions with
 * `role_revision_conflict`, and the last-admin rule. Authority follows the
 * stored roles of the signed-in account: `accounts:manage` while it is an
 * active admin, `roles:manage` on a project while it is an admin or that
 * project's maintainer. A project is visible to an admin and to any holder of
 * a role on it; an invisible one answers `not_found`/`resource_not_found`
 * before any permission check, as the controller masks it. A role mutation is
 * decided again before its answer is released, and so is a token issue or
 * revocation, as the controller's release admits every mutation again: a
 * caller that lost the authority, by its own change (a self-demotion or
 * self-revocation) or another administrator's before the release, gets the
 * refusal with the effect `committed`, and a replay of its key is refused
 * before replay. A stored role its holder's kind may not be granted (an
 * agent's `maintainer` or `admin`) is still released so it can be revoked,
 * and it gives no authority. An agent token issue revokes every active token
 * of an active agent (a disabled one is `conflict`/`account_disabled`, 409,
 * before any effect, as `account-tokens.ts` refuses it) and delivers the new
 * token once: like the controller's
 * secret-safe retention, a replay of its key answers the receipt alone,
 * without a `token` key. `account.enroll` and `account.recover` act on human
 * accounts only, validate as the provider does (an email trimmed in
 * lowercase, a name, a password of 12 to 256 code units never trimmed) and
 * answer a receipt of the account ID and a provider revision; their release is
 * decided again like a token's, and their retained answer is keyed by a
 * digest of the input, never the password itself. The shapes are typed against the
 * contract through the browser client's re-exports, so a drift fails the
 * typecheck. Real authority, freshness and transport checks are proven by
 * the installed transport tests, not here.
 */
export type FixtureAnswer = { status: number; json: unknown } | "abort" | "hold";

export interface AccountOperationCall {
  operation: string;
  body: Record<string, unknown>;
  key: string | null;
  authorization: string | null;
  productToken: string | null;
  cookie: string | null;
}

/** An account as stored; `account.get` adds its admin revision. */
export type StoredAccount = Omit<AccountDetail, "adminRevision">;

export interface AccountOperationsFixture {
  accounts: Map<string, StoredAccount>;
  /**
   * `disabled` answers accounts_not_enabled (open/token mode) to every
   * operation; `denied` refuses `accounts:manage` whatever the stored roles,
   * leaving project role authority to a stored maintainer role.
   */
  mode: "allowed" | "denied" | "disabled";
  /** Mutations answer login_stale while set. */
  loginStale: boolean;
  /** Checked first for every call; null falls through to the default behaviour. */
  override: ((call: AccountOperationCall) => FixtureAnswer | null) | null;
  calls: AccountOperationCall[];
  retained: Map<string, { fingerprint: string; answer: { status: number; json: unknown } }>;
  created: number;
  /** Operations whose next answer is committed and retained, then lost: the connection drops before the reply. */
  dropAnswers: Set<string>;
  /**
   * Operations whose next keyed call meets an earlier delivery of the same key
   * still running at the controller: that delivery commits and retains its
   * result (as `dropAnswers` does, its own answer reaching no one), and this
   * call answers `conflict`/`request_in_progress`, 409, effect `not_started`,
   * as the runner reports a `started` record.
   */
  inProgressAnswers: Set<string>;
  /** Role revision per project; absent is `0`. */
  projectRevisions: Map<string, string>;
  /** Admin-role revision per account; absent is `0`. */
  adminRevisions: Map<string, string>;
  revisions: number;
  /**
   * Decide again before releasing a role or token mutation's answer, as the
   * controller does (default). Off, a committed self-revocation answers 200
   * and only the next read is refused: a control for the released-result path.
   */
  releaseChecks: boolean;
  /**
   * Runs after a mutation committed and before its answer is released: the
   * moment another administrator can change this account's authority, so
   * the release decides on it. Not called for a dropped answer.
   */
  beforeRelease: ((call: AccountOperationCall) => void) | null;
  /** Every token this fixture issued, in order: the secret is kept here only so a test can look for it where it must not be. */
  issued: Array<{ accountId: string; tokenId: string; token: string }>;
  /** The provider email of each enrolled account, for `email_in_use`. */
  emails: Map<string, string>;
  /**
   * Every enrollment and recovery that committed, in order, without the
   * password: a test proves the effect, and how often it happened, from here.
   */
  providerChanges: Array<{ operation: "account.enroll" | "account.recover"; accountId: string; factors: "preserve" | "reset" | null; revision: string }>;
  /** `account.enroll` and `account.recover` answer 503 `provider_unavailable` while false. */
  providerAvailable: boolean;
  /** `account.recover` answers 503 `recovery_unavailable` while false. */
  recoveryAvailable: boolean;
  /**
   * Called when a recovery commits, with its account: the provider ends that
   * account's sessions. A test wires it to the signed-in session.
   */
  onRecovered: ((accountId: string) => void) | null;
}

export const SELF_ID = "acct-1";
export const PROJECT = "fixture-web";
/** A second project on which only the agent holds a role. */
export const OTHER_PROJECT = "fixture-api";
const project = PROJECT as AccountProjectRoles["projectId"];
const NOW = "2030-01-01T00:00:00.000Z";
export const LONG_LABEL = `Deployment runner for the nightly release pipeline ${"x".repeat(80)} end`;

export const publicError = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ status, json: { error: { category, status, reason, retry, effect } } });
const OPERATIONS = [
  "account.list", "account.get", "account.create", "account.disable", "role.list", "role.grant", "role.revoke", "admin_role.grant", "admin_role.revoke",
  "account.token_issue", "account.token_revoke", "account.enroll", "account.recover",
];
const isMutation = (operation: string) => !["account.list", "account.get", "role.list"].includes(operation);
/** Mutations whose release this fixture decides again: role, administrator-role, token and provider changes. */
const rechecksRelease = (operation: string) => isMutation(operation) && /^(role|admin_role)\.|^account\.(token_|enroll$|recover$)/.test(operation);
/** The fixture's digest key: a fingerprint is a keyed digest of the input, as the controller keeps it. */
const DIGEST_KEY = randomBytes(32);
const fingerprintOf = (operation: string, body: Record<string, unknown>) => createHmac("sha256", DIGEST_KEY).update(JSON.stringify([operation, body])).digest("hex");

/** A token ID as released: a lowercase UUID; `index` keeps it readable in a test. */
export const tokenIdOf = (index: number) => `00000000-0000-4000-8000-${index.toString(16).padStart(12, "0")}`;

function token(index: number, overrides: Partial<AccountTokenSummary> = {}): AccountTokenSummary {
  return { tokenId: tokenIdOf(index), label: `token ${index}`, status: "active", createdAt: NOW, expiresAt: null, revokedAt: null, ...overrides };
}

function account(accountId: string, values: Partial<StoredAccount> & Pick<StoredAccount, "kind">): StoredAccount {
  return {
    accountId: accountId as AccountId, status: "active", enrollment: values.kind === "human" ? "active" : null, tokens: [], tokensTruncated: false,
    roles: { installation: [], projects: [] }, ...values,
  };
}

/** 23 accounts: two pages. The signed-in human `acct-1` is the only installation admin. */
export function accountOperationsFixture(): AccountOperationsFixture {
  const accounts = new Map<string, StoredAccount>();
  const add = (detail: StoredAccount) => accounts.set(detail.accountId, detail);
  add(account(SELF_ID, { kind: "human", roles: { installation: ["admin"], projects: [] } }));
  add(account("agent-ci", {
    kind: "agent",
    tokens: [token(1, { label: LONG_LABEL, expiresAt: "2031-01-01T00:00:00.000Z" }), ...Array.from({ length: 7 }, (_, index) => token(index + 2)).map((entry, index) => index === 6 ? { ...entry, status: "revoked" as const, revokedAt: NOW } : entry)],
    tokensTruncated: true,
    roles: { installation: [], projects: [{ projectId: project, roles: ["operator", "executor"] }] },
  }));
  add(account("agent-old", { kind: "agent", status: "disabled", tokens: [token(9, { status: "revoked", revokedAt: NOW })] }));
  add(account("human-reader", { kind: "human", enrollment: "absent", roles: { installation: [], projects: [{ projectId: project, roles: ["reader"] }] } }));
  for (let index = 1; index <= 19; index += 1) add(account(`user-${String(index).padStart(2, "0")}`, { kind: "human" }));
  const emails = new Map<string, string>([...accounts.values()].filter(entry => entry.kind === "human" && entry.enrollment === "active")
    .map(entry => [entry.accountId, `${entry.accountId}@example.test`] as const));
  return {
    accounts, mode: "allowed", loginStale: false, override: null, calls: [], retained: new Map(), created: 0, dropAnswers: new Set(), inProgressAnswers: new Set(),
    projectRevisions: new Map(), adminRevisions: new Map(), revisions: 0, releaseChecks: true, beforeRelease: null, issued: [],
    emails, providerChanges: [], providerAvailable: true, recoveryAvailable: true, onRecovered: null,
  };
}

/** Give one account roles on one project, in the contract's order, as stored state (no revision change). */
export function setProjectRoles(f: AccountOperationsFixture, accountId: string, projectId: string, roles: ProjectRole[]): void {
  const target = f.accounts.get(accountId)!;
  const others = target.roles.projects.filter(entry => entry.projectId !== projectId);
  const ordered = projectRoles.filter(role => roles.includes(role));
  const projects = ordered.length ? [...others, { projectId: projectId as AccountProjectRoles["projectId"], roles: ordered }] : others;
  f.accounts.set(accountId, { ...target, roles: { ...target.roles, projects: projects.sort((left, right) => (left.projectId < right.projectId ? -1 : 1)) } });
}

/**
 * The roles an account holds on a project, narrowed to project roles. Stored
 * state types them as any role; one that is not a project role (such as
 * `admin`) is a broken fixture, so it fails loudly instead of being dropped.
 */
function heldProjectRoles(accountId: string, projectId: string, held: readonly string[]): ProjectRole[] {
  return held.map(role => {
    const known = projectRoles.find(candidate => candidate === role);
    if (known === undefined) throw new Error(`Fixture account ${accountId} holds ${JSON.stringify(role)} on project ${projectId}, which is not a project role.`);
    return known;
  });
}

/** A new valid revision: 32 lowercase hex digits. */
export function nextRevision(f: AccountOperationsFixture): string {
  f.revisions += 1;
  return f.revisions.toString(16).padStart(32, "0");
}

const summary = (detail: StoredAccount): AccountSummary => ({
  accountId: detail.accountId, kind: detail.kind, status: detail.status, enrollment: detail.enrollment, tokens: detail.tokens, tokensTruncated: detail.tokensTruncated,
});

/** Default answer of one account operation, as the controller releases it. */
export function answerAccountOperation(f: AccountOperationsFixture, call: AccountOperationCall): FixtureAnswer {
  f.calls.push(call);
  const overridden = f.override?.(call);
  if (overridden) return overridden;
  const { operation, body, key } = call;
  if (!OPERATIONS.includes(operation)) return publicError("not_found", 404, "operation_not_found", "none", null);
  if (f.mode === "disabled") return publicError("unavailable", 503, "accounts_not_enabled", "none", isMutation(operation) ? "not_started" : null);
  const denied = refusal(f, operation, body, isMutation(operation) ? "not_started" : null);
  if (denied) return denied;
  if (key !== null && !isMutation(operation)) return publicError("invalid_request", 400, "idempotency_not_supported", "none", null);
  if (isMutation(operation) && f.loginStale) return publicError("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started");
  const fingerprint = fingerprintOf(operation, body);
  if (key !== null) {
    const retained = f.retained.get(`${operation}:${key}`);
    if (retained) return retained.fingerprint === fingerprint ? retained.answer : publicError("conflict", 409, "idempotency_conflict", "none", "not_started");
  }
  const answer = run(f, operation, body);
  // A token issue retains its receipt only: the token is never stored for a replay. A provider receipt holds IDs only.
  if (key !== null && answer.status === 200) f.retained.set(`${operation}:${key}`, { fingerprint, answer: operation === "account.token_issue" ? receiptOnly(answer) : answer });
  if (f.dropAnswers.delete(operation)) return "abort";
  if (key !== null && f.inProgressAnswers.delete(operation)) return publicError("conflict", 409, "request_in_progress", "none", "not_started");
  if (answer.status === 200 && isMutation(operation)) f.beforeRelease?.(call);
  // The release decides again: the change committed, but a caller it took the authority from never receives the answer.
  if (f.releaseChecks && answer.status === 200 && rechecksRelease(operation)) {
    const released = refusal(f, operation, body, "committed");
    if (released) return released;
  }
  return answer;
}

/**
 * The refusal of the current authority, or null when it permits the call. A
 * project role operation is masked as `not_found` when the project is not
 * visible, then refused as `forbidden` without `roles:manage`.
 */
function refusal(f: AccountOperationsFixture, operation: string, body: Record<string, unknown>, effect: string | null): { status: number; json: unknown } | null {
  if (operation.startsWith("role.")) {
    const projectId = String(body.projectId);
    if (!seesProject(f, projectId)) return publicError("not_found", 404, "resource_not_found", "none", effect);
    return managesRoles(f, projectId) ? null : publicError("forbidden", 403, "permission_denied", "none", effect);
  }
  return managesAccounts(f) ? null : publicError("forbidden", 403, "permission_denied", "none", effect);
}

function receiptOnly(answer: { status: number; json: unknown }): { status: number; json: unknown } {
  const { accountId, tokenId, expiresAt } = answer.json as AccountTokenReceipt;
  const json: AccountTokenReceipt = { accountId, tokenId, expiresAt };
  return { status: answer.status, json };
}

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
/** Text the provider can store: no control characters and no unpaired surrogates. */
const storable = (value: string) => !/[\u0000-\u001f\u007f-\u009f]/.test(value) && !LONE_SURROGATE.test(value);

/** Whether an account of this kind may hold the role: granting checks it, and a stored role of another kind gives no authority. */
const recipientAccepts = (role: string, kind: string) => (role === "maintainer" || role === "admin" ? kind === "human" : role === "executor" ? kind === "agent" : true);

/** A project is visible to an admin and to an account holding any role on it. */
function seesProject(f: AccountOperationsFixture, projectId: string): boolean {
  const self = f.accounts.get(SELF_ID);
  if (!self || self.status !== "active") return false;
  return managesAccounts(f) || self.roles.projects.some(entry => entry.projectId === projectId);
}

/** `accounts:manage`: the signed-in account is an active human admin and the mode does not deny it. */
function managesAccounts(f: AccountOperationsFixture): boolean {
  const self = f.accounts.get(SELF_ID);
  return f.mode === "allowed" && self?.status === "active" && self.roles.installation.includes("admin") && recipientAccepts("admin", self.kind);
}

/** `roles:manage` on one project: an admin, or that project's maintainer. */
function managesRoles(f: AccountOperationsFixture, projectId: string): boolean {
  const self = f.accounts.get(SELF_ID);
  if (!self || self.status !== "active") return false;
  return managesAccounts(f) || (recipientAccepts("maintainer", self.kind) && self.roles.projects.some(entry => entry.projectId === projectId && entry.roles.includes("maintainer")));
}


function run(f: AccountOperationsFixture, operation: string, body: Record<string, unknown>): { status: number; json: unknown } {
  const sorted = [...f.accounts.values()].sort((left, right) => (left.accountId < right.accountId ? -1 : 1));
  switch (operation) {
    case "account.list": {
      const limit = typeof body.limit === "number" ? body.limit : 20;
      const after = typeof body.cursor === "string" ? body.cursor : null;
      const rest = after === null ? sorted : sorted.filter(entry => entry.accountId > after);
      const items = rest.slice(0, limit).map(summary);
      const json: AccountListResult = { items, nextCursor: rest.length > limit ? items.at(-1)!.accountId : null };
      return { status: 200, json };
    }
    case "account.get": {
      const found = f.accounts.get(String(body.accountId));
      if (!found) return publicError("not_found", 404, "account_not_found", "none", null);
      const json: AccountGetResult = { account: { ...found, adminRevision: f.adminRevisions.get(found.accountId) ?? "0" } };
      return { status: 200, json };
    }
    case "account.create": {
      f.created += 1;
      const kind = body.kind === "agent" ? "agent" : "human";
      const created = account(`new-${kind}-${f.created}`, { kind, enrollment: kind === "human" ? "absent" : null });
      f.accounts.set(created.accountId, created);
      const json: AccountCreateResult = { account: summary(created) };
      return { status: 200, json };
    }
    case "account.disable": {
      const target = f.accounts.get(String(body.accountId));
      if (!target) return publicError("not_found", 404, "account_not_found", "none", "not_started");
      const admins = sorted.filter(entry => entry.kind === "human" && entry.status === "active" && entry.roles.installation.includes("admin"));
      if (target.status === "active" && admins.length === 1 && admins[0]!.accountId === target.accountId) {
        return publicError("conflict", 409, "last_admin", "none", "not_started");
      }
      const revoked = target.tokens.filter(entry => entry.status === "active").length;
      const changed = target.status === "active";
      f.accounts.set(target.accountId, { ...target, status: "disabled", tokens: target.tokens.map(entry => entry.status === "active" ? { ...entry, status: "revoked", revokedAt: NOW } : entry) });
      const json: AccountDisableResult = {
        account: { accountId: target.accountId, kind: target.kind, status: "disabled" }, changed, revokedTokens: revoked, reclaimedSessions: changed ? 2 : 0, sessionsRemaining: false,
      };
      return { status: 200, json };
    }
    case "role.list": {
      const projectId = String(body.projectId);
      const limit = typeof body.limit === "number" ? body.limit : 20;
      const after = typeof body.cursor === "string" ? body.cursor : null;
      const holders = sorted.flatMap(entry => {
        const held = entry.roles.projects.find(roles => roles.projectId === projectId);
        return held ? [{ accountId: entry.accountId, kind: entry.kind, status: entry.status, roles: heldProjectRoles(entry.accountId, projectId, held.roles) }] : [];
      });
      const rest = after === null ? holders : holders.filter(entry => entry.accountId > after);
      const items = rest.slice(0, limit);
      const json: RoleListResult = {
        projectId: projectId as RoleListResult["projectId"], revision: f.projectRevisions.get(projectId) ?? "0", items,
        nextCursor: rest.length > limit ? items.at(-1)!.accountId : null,
      };
      return { status: 200, json };
    }
    case "role.grant": case "role.revoke": {
      const projectId = String(body.projectId);
      const role = String(body.role) as ProjectRole;
      if ((f.projectRevisions.get(projectId) ?? "0") !== body.expectedRevision) return publicError("conflict", 409, "role_revision_conflict", "none", "not_started");
      const target = f.accounts.get(String(body.accountId));
      if (!target) return publicError("not_found", 404, "account_not_found", "none", "not_started");
      if (!projectRoles.includes(role)) return publicError("invalid_request", 400, "invalid_role", "none", "not_started");
      const granted = operation === "role.grant";
      if (granted && !recipientAccepts(role, target.kind)) return publicError("invalid_request", 400, "invalid_role_recipient", "none", "not_started");
      const held = heldProjectRoles(target.accountId, projectId, target.roles.projects.find(entry => entry.projectId === projectId)?.roles ?? []);
      const changed = held.includes(role) !== granted;
      if (changed) {
        setProjectRoles(f, target.accountId, projectId, granted ? [...held, role] : held.filter(entry => entry !== role));
        f.projectRevisions.set(projectId, nextRevision(f));
      }
      const json: RoleChangeResult = {
        projectId: projectId as RoleListResult["projectId"], accountId: target.accountId, role, granted, changed, revision: f.projectRevisions.get(projectId) ?? "0",
      };
      return { status: 200, json };
    }
    case "admin_role.grant": case "admin_role.revoke": {
      const target = f.accounts.get(String(body.accountId));
      if (!target) return publicError("not_found", 404, "account_not_found", "none", "not_started");
      if ((f.adminRevisions.get(target.accountId) ?? "0") !== body.expectedRevision) return publicError("conflict", 409, "role_revision_conflict", "none", "not_started");
      const granted = operation === "admin_role.grant";
      if (granted && target.kind !== "human") return publicError("invalid_request", 400, "invalid_role_recipient", "none", "not_started");
      const admins = sorted.filter(entry => entry.kind === "human" && entry.status === "active" && entry.roles.installation.includes("admin"));
      if (!granted && target.status === "active" && admins.length === 1 && admins[0]!.accountId === target.accountId) {
        return publicError("conflict", 409, "last_admin", "none", "not_started");
      }
      const changed = target.roles.installation.includes("admin") !== granted;
      if (changed) {
        f.accounts.set(target.accountId, { ...target, roles: { ...target.roles, installation: granted ? ["admin"] : [] } });
        f.adminRevisions.set(target.accountId, nextRevision(f));
      }
      const json: RoleChangeResult = {
        projectId: null, accountId: target.accountId, role: "admin", granted, changed, revision: f.adminRevisions.get(target.accountId) ?? "0",
      };
      return { status: 200, json };
    }
    case "account.token_issue": {
      const target = f.accounts.get(String(body.accountId));
      if (!target) return publicError("not_found", 404, "account_not_found", "none", "not_started");
      if (target.kind !== "agent") return publicError("invalid_request", 400, "invalid_token_recipient", "none", "not_started");
      if (target.status !== "active") return publicError("conflict", 409, "account_disabled", "none", "not_started");
      const expiresAt = typeof body.expiresAt === "string" ? body.expiresAt : null;
      if (expiresAt !== null && Date.parse(expiresAt) <= Date.now()) return publicError("invalid_request", 400, "invalid_token_expiry", "none", "not_started");
      const index = 0x100 + f.issued.length;
      const tokenId = tokenIdOf(index);
      const secret = `wts_${tokenId}_${index.toString(16).padStart(64, "a")}`;
      f.issued.push({ accountId: target.accountId, tokenId, token: secret });
      const label = typeof body.label === "string" ? body.label : "Agent token";
      const now = new Date().toISOString();
      const revokedOld = target.tokens.map(entry => (entry.status === "active" ? { ...entry, status: "revoked" as const, revokedAt: now } : entry));
      const tokens = [{ tokenId, label, status: "active" as const, createdAt: now, expiresAt, revokedAt: null }, ...revokedOld];
      f.accounts.set(target.accountId, { ...target, tokens: tokens.slice(0, 8), tokensTruncated: target.tokensTruncated || tokens.length > 8 });
      const json: AccountTokenIssueResult = { accountId: target.accountId, tokenId, expiresAt, token: secret };
      return { status: 200, json };
    }
    case "account.enroll": case "account.recover": {
      const enrolling = operation === "account.enroll";
      const allowed = enrolling ? ["accountId", "email", "name", "password"] : ["accountId", "newPassword", "factors"];
      if (Object.keys(body).some(key => !allowed.includes(key))) return publicError("invalid_request", 400, "unexpected_input", "none", "not_started");
      if (typeof body.accountId !== "string" || !body.accountId) return publicError("invalid_request", 400, "invalid_account_id", "none", "not_started");
      if (enrolling) {
        const email = body.email;
        if (typeof email !== "string" || email !== email.trim().toLowerCase() || !/^[^\s@]+@[^\s@]+$/.test(email) || email.length > 1024 || !storable(email)) {
          return publicError("invalid_request", 400, "invalid_email", "none", "not_started");
        }
        const name = body.name;
        if (typeof name !== "string" || !name || name !== name.trim() || name.length > 1024 || !storable(name)) return publicError("invalid_request", 400, "invalid_name", "none", "not_started");
      } else if (body.factors !== undefined && body.factors !== "preserve" && body.factors !== "reset") {
        return publicError("invalid_request", 400, "invalid_factors", "none", "not_started");
      }
      const password = enrolling ? body.password : body.newPassword;
      if (typeof password !== "string" || password.length < 12 || password.length > 256 || LONE_SURROGATE.test(password)) {
        return publicError("invalid_request", 400, "invalid_password", "none", "not_started");
      }
      const target = f.accounts.get(body.accountId);
      if (!target) return publicError("not_found", 404, "account_not_found", "none", "not_started");
      if (target.kind !== "human") return publicError("invalid_request", 400, "invalid_account_kind", "none", "not_started");
      if (target.status !== "active") return publicError("conflict", 409, "account_disabled", "none", "not_started");
      if (!f.providerAvailable) return publicError("unavailable", 503, "provider_unavailable", "retry", "not_started");
      if (enrolling) {
        if (target.enrollment !== "absent") return publicError("conflict", 409, "subject_conflict", "none", "not_started");
        const email = String(body.email);
        if ([...f.emails].some(([holder, used]) => used === email && holder !== target.accountId)) return publicError("conflict", 409, "email_in_use", "none", "not_started");
        f.emails.set(target.accountId, email);
        f.accounts.set(target.accountId, { ...target, enrollment: "active" });
      } else {
        if (target.enrollment !== "active") return publicError("conflict", 409, "not_linked", "none", "not_started");
        if (!f.recoveryAvailable) return publicError("unavailable", 503, "recovery_unavailable", "none", "not_started");
      }
      const revision = nextRevision(f);
      const factors = enrolling ? null : body.factors === "reset" ? "reset" : "preserve";
      f.providerChanges.push({ operation: enrolling ? "account.enroll" : "account.recover", accountId: target.accountId, factors, revision });
      if (!enrolling) f.onRecovered?.(target.accountId);
      const json: AccountProviderReceipt = { accountId: target.accountId, revision };
      return { status: 200, json };
    }
    case "account.token_revoke": {
      const target = f.accounts.get(String(body.accountId));
      if (!target) return publicError("not_found", 404, "account_not_found", "none", "not_started");
      const known = target.kind === "agent" ? target.tokens.find(entry => entry.tokenId === body.tokenId) : undefined;
      if (!known) return publicError("not_found", 404, "token_not_found", "none", "not_started");
      const changed = known.status === "active";
      if (changed) {
        const now = new Date().toISOString();
        f.accounts.set(target.accountId, { ...target, tokens: target.tokens.map(entry => (entry === known ? { ...entry, status: "revoked", revokedAt: now } : entry)) });
      }
      const json: AccountTokenRevokeResult = { accountId: target.accountId, tokenId: known.tokenId, changed };
      return { status: 200, json };
    }
  }
  return publicError("not_found", 404, "operation_not_found", "none", null);
}
