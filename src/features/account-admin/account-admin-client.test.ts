import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACCOUNT_LIST_LIMIT, ACCOUNT_TOKENS_LIMIT, AccountOperationError, accountOperations, installationCredential, isAccountsDisabled, isForbidden,
  isLastAdmin, isLoginStale, isUnauthenticated, mayHaveTakenEffect, newIntentKey, tookEffect, type AccountId,
} from "./account-admin-client";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const OPEN = "open-mode";
const id = (value: string) => value as AccountId;

function stub(answer: Response | ((init: RequestInit) => Response | Promise<Response>)) {
  const fetch = vi.fn((_input: string, init: RequestInit) => Promise.resolve(typeof answer === "function" ? answer(init) : answer.clone()));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const sent = (fetch: ReturnType<typeof stub>, index = 0) => {
  const [path, init] = fetch.mock.calls[index]!;
  return { path, init, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) as unknown };
};
afterEach(() => vi.unstubAllGlobals());

const agent = {
  accountId: "bot", kind: "agent", status: "active", enrollment: null, tokensTruncated: false,
  tokens: [{ tokenId: "tok-1", label: "CI", status: "active", createdAt: "2030-01-01T00:00:00.000Z", expiresAt: null, revokedAt: null }],
};
const human = { accountId: "ada", kind: "human", status: "active", enrollment: "active", tokens: [], tokensTruncated: false };
const error = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ error: { category, status, reason, retry, effect } });

describe("account administration client: credentials", () => {
  it("account mode sends the same-origin cookie and no credential header", async () => {
    const fetch = stub(json(200, { items: [human], nextCursor: null }));
    await accountOperations({ kind: "session" }).list({});
    const { path, init, headers, body } = sent(fetch);
    expect(path).toBe("/api/operations/account.list");
    expect(init.method).toBe("POST");
    expect(init.credentials).toBe("same-origin");
    expect(init.cache).toBe("no-store");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("x-worktree-control-token")).toBeNull();
    expect(headers.get("idempotency-key")).toBeNull();
    expect(body).toEqual({});
  });

  it("installation mode sends only the installation bearer and omits cookies", async () => {
    const fetch = stub(json(200, { items: [], nextCursor: null }));
    await accountOperations({ kind: "installation", token: "wsi_fixture" }).list({ cursor: "ada", limit: 5 });
    const { init, headers, body } = sent(fetch);
    expect(init.credentials).toBe("omit");
    expect(headers.get("authorization")).toBe("Bearer wsi_fixture");
    expect(headers.get("x-worktree-control-token")).toBeNull();
    expect(body).toEqual({ cursor: "ada", limit: 5 });
  });

  it("open mode sends no credential at all, never the open-mode placeholder", async () => {
    const fetch = stub(json(503, error("unavailable", 503, "accounts_not_enabled", "none", null)));
    const credential = installationCredential(OPEN, OPEN)!;
    expect(credential).toEqual({ kind: "open" });
    await expect(accountOperations(credential).list({})).rejects.toSatisfy(isAccountsDisabled);
    const { init, headers } = sent(fetch);
    expect(init.credentials).toBe("omit");
    expect(headers.get("authorization")).toBeNull();
    expect(JSON.stringify([...headers])).not.toContain(OPEN);
  });

  it("recognizes only the installation token: agent, Knowledge, legacy and malformed tokens are never sent", async () => {
    expect(installationCredential("wsi_abc", OPEN)).toEqual({ kind: "installation", token: "wsi_abc" });
    for (const token of ["", "wts_agent", "ui-fixture-token", "owner-session", "wsi_", "wsi_bad token", "wsi_x\r\nX-Other: 1"]) {
      expect(installationCredential(token, OPEN), token).toBeNull();
    }
    const fetch = stub(json(200, { items: [], nextCursor: null }));
    await expect(accountOperations({ kind: "installation", token: "wts_agent" }).list({})).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("account administration client: mutations", () => {
  it("sends one request per call with the caller's intent key, and never retries", async () => {
    const created = { account: { accountId: "new-1", kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false } };
    const fetch = stub(json(200, created));
    const key = newIntentKey();
    expect(key).toMatch(/^[A-Za-z0-9._:-]{1,128}$/);
    await expect(accountOperations({ kind: "session" }).create({ kind: "agent" }, key)).resolves.toEqual(created);
    const { path, headers, body } = sent(fetch);
    expect(path).toBe("/api/operations/account.create");
    expect(headers.get("idempotency-key")).toBe(key);
    expect(body).toEqual({ kind: "agent" });
    expect(fetch).toHaveBeenCalledTimes(1);
    await expect(accountOperations({ kind: "session" }).create({ kind: "agent" }, "bad key")).rejects.toThrow(TypeError);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("a transport failure of a mutation is an unknown outcome to inspect, never a retryable error", async () => {
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("connection reset"))));
    const cause = await accountOperations({ kind: "session" }).disable(id("bot"), "k-1").catch((value: unknown) => value);
    expect(cause).toBeInstanceOf(AccountOperationError);
    expect(cause).toMatchObject({ category: "outcome_unknown", retry: "inspect_first", effect: "unknown" });
    expect(mayHaveTakenEffect(cause)).toBe(true);
    // A read failure is retryable and carries no effect.
    const read = await accountOperations({ kind: "session" }).get(id("bot")).catch((value: unknown) => value);
    expect(read).toMatchObject({ category: "unavailable", retry: "retry", effect: null });
  });

  it("a malformed success of a mutation is an unknown outcome; of a read, an internal error", async () => {
    stub(json(200, { account: { accountId: "bot", kind: "agent", status: "active" } }));
    expect(await accountOperations({ kind: "session" }).disable(id("bot"), "k").catch((value: unknown) => value))
      .toMatchObject({ category: "outcome_unknown", reason: "malformed_response" });
    expect(await accountOperations({ kind: "session" }).list({}).catch((value: unknown) => value))
      .toMatchObject({ category: "internal", reason: "malformed_response", effect: null });
  });

  it("an aborted request rejects with the abort, so callers can discard it", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn((_: string, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
    })));
    const pending = accountOperations({ kind: "session" }).create({ kind: "human" }, "k", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("account administration client: released shapes", () => {
  it("copies only the released fields of a list, detail and disable result", async () => {
    stub(json(200, { items: [{ ...agent, extra: "x", tokens: [{ ...agent.tokens[0], verifier: "secret", lastUsedAt: "2030" }] }], nextCursor: "bot", more: 1 }));
    const list = await accountOperations({ kind: "session" }).list({});
    expect(list).toEqual({ items: [agent], nextCursor: "bot" });
    expect(JSON.stringify(list)).not.toMatch(/secret|lastUsed|extra/);

    const roles = { installation: ["admin"], projects: [{ projectId: "web", roles: ["reader", "operator"] }] };
    stub(json(200, { account: { ...human, roles, subject: "provider-subject" } }));
    expect(await accountOperations({ kind: "session" }).get(id("ada"))).toEqual({ account: { ...human, roles } });

    const disabled = { account: { accountId: "bot", kind: "agent", status: "disabled" }, changed: true, revokedTokens: 1, reclaimedSessions: 0, sessionsRemaining: false };
    stub(json(200, disabled));
    expect(await accountOperations({ kind: "session" }).disable(id("bot"), "k")).toEqual(disabled);
  });

  it("refuses shapes outside the contract", async () => {
    const tooMany = Array.from({ length: ACCOUNT_LIST_LIMIT + 1 }, (_, index) => ({ ...human, accountId: `h-${index}` }));
    const tokens = Array.from({ length: ACCOUNT_TOKENS_LIMIT + 1 }, (_, index) => ({ ...agent.tokens[0], tokenId: `t-${index}` }));
    for (const body of [
      { items: tooMany, nextCursor: null },
      { items: [{ ...agent, tokens }], nextCursor: null },
      { items: [{ ...human, tokens: agent.tokens }], nextCursor: null },
      { items: [{ ...human, enrollment: null }], nextCursor: null },
      { items: [{ ...agent, enrollment: "active" }], nextCursor: null },
      { items: [{ ...human, kind: "owner" }], nextCursor: null },
      { items: [{ ...human, status: "revoked" }], nextCursor: null },
      { items: [{ ...human, accountId: "../x" }], nextCursor: null },
      { items: [], nextCursor: 3 },
      "<html>",
    ]) {
      stub(json(200, body));
      expect(await accountOperations({ kind: "session" }).list({}).catch((value: unknown) => value), JSON.stringify(body).slice(0, 80))
        .toMatchObject({ reason: "malformed_response" });
    }
    for (const roles of [
      { installation: ["reader"], projects: [] },
      { installation: [], projects: [{ projectId: "web", roles: ["admin"] }] },
      { installation: [], projects: [{ projectId: "web", roles: [] }] },
    ]) {
      stub(json(200, { account: { ...human, roles } }));
      expect(await accountOperations({ kind: "session" }).get(id("ada")).catch((value: unknown) => value)).toMatchObject({ reason: "malformed_response" });
    }
    // A created account must be empty and active.
    stub(json(200, { account: { ...agent } }));
    expect(await accountOperations({ kind: "session" }).create({ kind: "agent" }, "k").catch((value: unknown) => value)).toMatchObject({ category: "outcome_unknown" });
  });

  it("keeps the released error and classifies refusals", async () => {
    const cases: Array<[unknown, (cause: unknown) => boolean]> = [
      [error("unauthenticated", 401, "invalid_credential", "reauthenticate", null), isUnauthenticated],
      [error("forbidden", 403, "permission_denied", "none", null), isForbidden],
      [error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started"), isLoginStale],
      [error("conflict", 409, "last_admin", "none", "not_started"), isLastAdmin],
      [error("unavailable", 503, "accounts_not_enabled", "none", "not_started"), isAccountsDisabled],
    ];
    for (const [body, predicate] of cases) {
      const status = (body as { error: { status: number } }).error.status;
      stub(json(status, body));
      const cause = await accountOperations({ kind: "session" }).disable(id("ada"), "k").catch((value: unknown) => value);
      expect(cause).toMatchObject((body as { error: object }).error);
      expect(predicate(cause), JSON.stringify(body)).toBe(true);
      // A stale login is not a permission refusal, and the reverse.
      if (predicate === isLoginStale) expect(isForbidden(cause)).toBe(false);
      expect(mayHaveTakenEffect(cause)).toBe(false);
    }
  });

  it("derives a safe error from a failure without the released envelope", async () => {
    stub(new Response("<html>bad gateway</html>", { status: 502 }));
    expect(await accountOperations({ kind: "session" }).create({ kind: "human" }, "k").catch((value: unknown) => value))
      .toMatchObject({ category: "outcome_unknown", effect: "unknown" });
    stub(new Response("nope", { status: 401 }));
    expect(await accountOperations({ kind: "session" }).list({}).catch((value: unknown) => value)).toSatisfy(isUnauthenticated);
    stub(json(403, { error: { category: "forbidden", status: 403, reason: "Not A Code", retry: "none", effect: null } }));
    expect(await accountOperations({ kind: "session" }).list({}).catch((value: unknown) => value)).toMatchObject({ category: "forbidden", reason: "malformed_error" });
  });
});

describe("account administration client: answers about the request", () => {
  const session = () => accountOperations({ kind: "session" });
  const failure = (promise: Promise<unknown>) => promise.catch((value: unknown) => value);

  it("a detail about another account is malformed, never shown as the requested one", async () => {
    stub(json(200, { account: { ...human, accountId: "bob", roles: { installation: [], projects: [] } } }));
    expect(await failure(session().get(id("ada")))).toMatchObject({ category: "internal", reason: "mismatched_response", effect: null });
  });

  it("a disable result about another account is an unknown outcome to inspect", async () => {
    stub(json(200, { account: { accountId: "ada", kind: "human", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 1, sessionsRemaining: false }));
    const cause = await failure(session().disable(id("bot"), "k"));
    expect(cause).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response", retry: "inspect_first", effect: "unknown" });
    expect(mayHaveTakenEffect(cause)).toBe(true);
    expect(tookEffect(cause)).toBe(false);
  });

  it("a created account of another kind than chosen is an unknown outcome to inspect", async () => {
    stub(json(200, { account: { ...human, accountId: "new-1", enrollment: "absent" } }));
    expect(await failure(session().create({ kind: "agent" }, "k"))).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response" });
    stub(json(200, { account: { ...agent, accountId: "new-2", tokens: [] } }));
    await expect(session().create({ kind: "agent" }, "k")).resolves.toMatchObject({ account: { accountId: "new-2", kind: "agent" } });
  });

  it("a malformed failure of a mutation keeps its effect unknown and never claims a safe retry", async () => {
    for (const status of [400, 401, 403, 404, 409, 429, 500, 502, 503]) {
      stub(new Response("<html>proxy</html>", { status }));
      for (const call of [() => session().disable(id("bot"), "k"), () => session().create({ kind: "human" }, "k")]) {
        const cause = await failure(call());
        expect(cause, String(status)).toMatchObject({ effect: "unknown", retry: "inspect_first" });
        expect(mayHaveTakenEffect(cause), String(status)).toBe(true);
        expect(tookEffect(cause), String(status)).toBe(false);
        // A lost session or authority stays recognizable, so the surface still ends or clears it.
        expect(isUnauthenticated(cause), String(status)).toBe(status === 401);
        expect(isForbidden(cause), String(status)).toBe(status === 403);
        if (status !== 401 && status !== 403) expect(cause, String(status)).toMatchObject({ category: "outcome_unknown" });
      }
    }
    // A read keeps its plain classification and no effect.
    stub(new Response("nope", { status: 401 }));
    expect(await failure(session().get(id("bot")))).toMatchObject({ category: "unauthenticated", retry: "reauthenticate", effect: null });
  });

  it("an envelope whose status differs from the answer is not a released error", async () => {
    // Taken at face value this would claim that nothing started and a retry is safe.
    stub(json(409, error("unavailable", 503, "database_unavailable", "retry", "not_started")));
    expect(await failure(session().disable(id("bot"), "k"))).toMatchObject({ category: "outcome_unknown", reason: "malformed_error", effect: "unknown" });
    stub(json(503, error("unavailable", 503, "database_unavailable", "retry", "not_started")));
    expect(await failure(session().disable(id("bot"), "k"))).toMatchObject({ category: "unavailable", retry: "retry", effect: "not_started" });
  });

  it("only a stated effect counts as taken", () => {
    const make = (effect: "committed" | "cleanup_unconfirmed" | "unknown" | "not_started" | null) =>
      new AccountOperationError({ category: "unauthenticated", status: 401, reason: "invalid_credential", retry: "reauthenticate", effect });
    expect(tookEffect(make("committed"))).toBe(true);
    expect(tookEffect(make("cleanup_unconfirmed"))).toBe(true);
    expect(tookEffect(make("unknown"))).toBe(false);
    expect(tookEffect(make("not_started"))).toBe(false);
    expect(tookEffect(make(null))).toBe(false);
    expect(tookEffect(new Error("x"))).toBe(false);
  });
});
