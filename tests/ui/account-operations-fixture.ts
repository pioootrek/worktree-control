import type {
  AccountCreateResult, AccountDetail, AccountDisableResult, AccountGetResult, AccountId, AccountListResult, AccountProjectRoles, AccountSummary,
  AccountTokenSummary,
} from "../../src/features/account-admin/account-admin-client";

/**
 * Fixture-side state of the four account operations for the static-export
 * browser tests. Answers follow the released contract (docs/authorization-
 * contract.md, account administration): the direct success shape, the public
 * error envelope, ascending-ID pages of at most 20, retained results per
 * idempotency key, and the last-admin rule. The shapes are typed against the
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

export interface AccountOperationsFixture {
  accounts: Map<string, AccountDetail>;
  /** `disabled` answers accounts_not_enabled (open/token mode); `denied` a current-authority refusal. */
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
}

export const SELF_ID = "acct-1";
export const PROJECT = "fixture-web";
const project = PROJECT as AccountProjectRoles["projectId"];
const NOW = "2030-01-01T00:00:00.000Z";
export const LONG_LABEL = `Deployment runner for the nightly release pipeline ${"x".repeat(80)} end`;

export const publicError = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ status, json: { error: { category, status, reason, retry, effect } } });
const isMutation = (operation: string) => operation === "account.create" || operation === "account.disable";

function token(index: number, overrides: Partial<AccountTokenSummary> = {}): AccountTokenSummary {
  return { tokenId: `tok-${String(index).padStart(2, "0")}`, label: `token ${index}`, status: "active", createdAt: NOW, expiresAt: null, revokedAt: null, ...overrides };
}

function account(accountId: string, values: Partial<AccountDetail> & Pick<AccountDetail, "kind">): AccountDetail {
  return {
    accountId: accountId as AccountId, status: "active", enrollment: values.kind === "human" ? "active" : null, tokens: [], tokensTruncated: false,
    roles: { installation: [], projects: [] }, ...values,
  };
}

/** 23 accounts: two pages. The signed-in human `acct-1` is the only installation admin. */
export function accountOperationsFixture(): AccountOperationsFixture {
  const accounts = new Map<string, AccountDetail>();
  const add = (detail: AccountDetail) => accounts.set(detail.accountId, detail);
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
  return { accounts, mode: "allowed", loginStale: false, override: null, calls: [], retained: new Map(), created: 0, dropAnswers: new Set() };
}

const summary = (detail: AccountDetail): AccountSummary => ({
  accountId: detail.accountId, kind: detail.kind, status: detail.status, enrollment: detail.enrollment, tokens: detail.tokens, tokensTruncated: detail.tokensTruncated,
});

/** Default answer of one account operation, as the controller releases it. */
export function answerAccountOperation(f: AccountOperationsFixture, call: AccountOperationCall): FixtureAnswer {
  f.calls.push(call);
  const overridden = f.override?.(call);
  if (overridden) return overridden;
  const { operation, body, key } = call;
  if (!["account.list", "account.get", "account.create", "account.disable"].includes(operation)) return publicError("not_found", 404, "operation_not_found", "none", null);
  if (f.mode === "disabled") return publicError("unavailable", 503, "accounts_not_enabled", "none", isMutation(operation) ? "not_started" : null);
  if (f.mode === "denied") return publicError("forbidden", 403, "permission_denied", "none", isMutation(operation) ? "not_started" : null);
  if (key !== null && !isMutation(operation)) return publicError("invalid_request", 400, "idempotency_not_supported", "none", null);
  if (isMutation(operation) && f.loginStale) return publicError("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started");
  const fingerprint = JSON.stringify([operation, body]);
  if (key !== null) {
    const retained = f.retained.get(`${operation}:${key}`);
    if (retained) return retained.fingerprint === fingerprint ? retained.answer : publicError("conflict", 409, "idempotency_conflict", "none", "not_started");
  }
  const answer = run(f, operation, body);
  if (key !== null && answer.status === 200) f.retained.set(`${operation}:${key}`, { fingerprint, answer });
  if (f.dropAnswers.delete(operation)) return "abort";
  return answer;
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
      const json: AccountGetResult = { account: found };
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
  }
  return publicError("not_found", 404, "operation_not_found", "none", null);
}
