import type { AccountKind, AccountStatus, AccountSummary, AccountTokenSummary, RoleListItem } from "./account-admin-client";

/** The controller keeps a token `active` after its expiry passed; it no longer works all the same. */
export type TokenState = AccountTokenSummary["status"] | "expired";

export function tokenState(token: AccountTokenSummary, now: number): TokenState {
  return token.status === "active" && token.expiresAt !== null && Date.parse(token.expiresAt) <= now ? "expired" : token.status;
}

/** Tokens that work now; `more` when the released list was cut among the active ones, so there may be others. */
export function liveTokens(account: Pick<AccountSummary, "tokens" | "tokensTruncated">, now: number): { count: number; more: boolean } {
  return {
    count: account.tokens.filter(token => tokenState(token, now) === "active").length,
    more: account.tokensTruncated && account.tokens.every(token => token.status === "active"),
  };
}

export interface AccountFilter {
  /** Part of an account ID, or of the ID or label of one of its tokens. */
  query: string;
  kind: AccountKind | "all";
  status: AccountStatus | "all";
}
export const NO_ACCOUNT_FILTER: AccountFilter = { query: "", kind: "all", status: "all" };

const includes = (text: string, query: string) => text.toLowerCase().includes(query);

/** The accounts of the loaded page that match. */
export function filterAccounts(items: readonly AccountSummary[], filter: AccountFilter): AccountSummary[] {
  const query = filter.query.trim().toLowerCase();
  return items.filter(account => (filter.kind === "all" || account.kind === filter.kind)
    && (filter.status === "all" || account.status === filter.status)
    && (includes(account.accountId, query) || account.tokens.some(token => includes(token.tokenId, query) || includes(token.label, query))));
}

/** The holders of the loaded page whose account ID matches. */
export function filterHolders(items: readonly RoleListItem[], text: string): RoleListItem[] {
  const query = text.trim().toLowerCase();
  return items.filter(item => includes(item.accountId, query));
}
