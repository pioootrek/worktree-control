import { describe, expect, it } from "vitest";

import type { AccountId, AccountSummary, AccountTokenSummary, RoleListItem } from "./account-admin-client";
import { NO_ACCOUNT_FILTER, filterAccounts, filterHolders, liveTokens, tokenState } from "./account-admin-model";

const NOW = Date.parse("2030-06-01T12:00:00.000Z");
const token = (values: Partial<AccountTokenSummary> = {}): AccountTokenSummary => ({
  tokenId: "tok-1", label: "CI runner", status: "active", createdAt: "2030-01-01T00:00:00.000Z", expiresAt: null, revokedAt: null, ...values,
});
const account = (accountId: string, values: Partial<AccountSummary> = {}): AccountSummary => ({
  accountId: accountId as AccountId, kind: "human", status: "active", enrollment: "active", tokens: [], tokensTruncated: false, ...values,
});
const ids = (items: readonly { accountId: AccountId }[]) => items.map(item => item.accountId);

describe("tokens that work now", () => {
  it("tells an expired token from an active one, and keeps a revoked one revoked", () => {
    expect(tokenState(token(), NOW)).toBe("active");
    expect(tokenState(token({ expiresAt: "2030-06-01T12:00:00.001Z" }), NOW)).toBe("active");
    expect(tokenState(token({ expiresAt: "2030-06-01T12:00:00.000Z" }), NOW)).toBe("expired");
    expect(tokenState(token({ status: "revoked", expiresAt: "2030-01-02T00:00:00.000Z" }), NOW)).toBe("revoked");
  });

  it("counts only them, and says there may be more only when the list was cut among active tokens", () => {
    const tokens = [token(), token({ expiresAt: "2030-02-01T00:00:00.000Z" })];
    expect(liveTokens({ tokens, tokensTruncated: false }, NOW)).toEqual({ count: 1, more: false });
    expect(liveTokens({ tokens, tokensTruncated: true }, NOW)).toEqual({ count: 1, more: true });
    expect(liveTokens({ tokens: [...tokens, token({ status: "revoked" })], tokensTruncated: true }, NOW)).toEqual({ count: 1, more: false });
  });
});

describe("filters of the loaded page", () => {
  const items = [
    account("Ada"), account("bot", { kind: "agent", enrollment: null, tokens: [token()] }), account("old-bot", { kind: "agent", enrollment: null, status: "disabled" }),
  ];

  it("finds an account by a part of its ID or by one of its tokens", () => {
    expect(ids(filterAccounts(items, NO_ACCOUNT_FILTER))).toEqual(["Ada", "bot", "old-bot"]);
    expect(ids(filterAccounts(items, { ...NO_ACCOUNT_FILTER, query: " ada " }))).toEqual(["Ada"]);
    expect(ids(filterAccounts(items, { ...NO_ACCOUNT_FILTER, query: "ci RUN" }))).toEqual(["bot"]);
    expect(ids(filterAccounts(items, { ...NO_ACCOUNT_FILTER, query: "tok-1" }))).toEqual(["bot"]);
  });

  it("combines the kind and the state with the text", () => {
    expect(ids(filterAccounts(items, { ...NO_ACCOUNT_FILTER, kind: "agent" }))).toEqual(["bot", "old-bot"]);
    expect(ids(filterAccounts(items, { query: "bot", kind: "agent", status: "disabled" }))).toEqual(["old-bot"]);
    expect(ids(filterAccounts(items, { query: "bot", kind: "human", status: "all" }))).toEqual([]);
  });

  it("finds a holder of project roles by a part of the account ID", () => {
    const holders: RoleListItem[] = [
      { accountId: "ada" as AccountId, kind: "human", status: "active", roles: ["reader"] },
      { accountId: "bot" as AccountId, kind: "agent", status: "active", roles: ["operator"] },
    ];
    expect(ids(filterHolders(holders, ""))).toEqual(["ada", "bot"]);
    expect(ids(filterHolders(holders, "BO"))).toEqual(["bot"]);
  });
});
