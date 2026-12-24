import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ACCOUNT_LIST_LIMIT, ACCOUNT_TOKENS_LIMIT, AccountOperationError, DEFAULT_TOKEN_LABEL, ENROLLMENT_TEXT_MAX, PASSWORD_MAX, PASSWORD_MIN,
  ROLE_LIST_LIMIT, TOKEN_LABEL_MAX, accountOperations, deliversToken, emailProblem, enrollmentEmail, enrollmentName, installationCredential,
  nameProblem, passwordProblem, providerRefusal, isAccountNotFound, isAccountsDisabled, isCanonicalInstant, isForbidden, isLastAdmin, isLoginStale,
  isResourceHidden, isRevisionConflict, isRevocableTokenId, isSensitiveProjectRole, isTokenNotFound, isUnauthenticated, localInstant,
  mayHaveTakenEffect, newIntentKey, projectRoles, recipientAccepts, rolePermissions, roleRecipient, toAccountId, toProjectId, tokenLabelProblem, tookEffect,
  type AccountId, type ProjectId,
} from "./account-admin-client";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const OPEN = "open-mode";
const id = (value: string) => value as AccountId;
const project = (value: string) => value as ProjectId;
const REVISION = "0123456789abcdef0123456789abcdef";
const NEXT_REVISION = "fedcba9876543210fedcba9876543210";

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
    stub(json(200, { account: { ...human, roles, adminRevision: REVISION, subject: "provider-subject" } }));
    expect(await accountOperations({ kind: "session" }).get(id("ada"))).toEqual({ account: { ...human, roles, adminRevision: REVISION } });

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
    for (const [account, roles] of [
      [human, { installation: ["reader"], projects: [] }],
      [human, { installation: [], projects: [{ projectId: "web", roles: ["admin"] }] }],
      [human, { installation: [], projects: [{ projectId: "web", roles: [] }] }],
      // Out of the contract's role order, repeated, unknown, or the installation role twice.
      [human, { installation: [], projects: [{ projectId: "web", roles: ["operator", "reader"] }] }],
      [human, { installation: [], projects: [{ projectId: "web", roles: ["reader", "reader"] }] }],
      [human, { installation: [], projects: [{ projectId: "web", roles: ["owner"] }] }],
      [agent, { installation: [], projects: [{ projectId: "web", roles: ["executor", "maintainer"] }] }],
      [agent, { installation: ["admin", "admin"], projects: [] }],
      // Projects out of ID order or repeated.
      [human, { installation: [], projects: [{ projectId: "web", roles: ["reader"] }, { projectId: "api", roles: ["reader"] }] }],
      [human, { installation: [], projects: [{ projectId: "web", roles: ["reader"] }, { projectId: "web", roles: ["operator"] }] }],
    ] as const) {
      stub(json(200, { account: { ...account, roles, adminRevision: REVISION } }));
      expect(await accountOperations({ kind: "session" }).get(account.accountId as AccountId).catch((value: unknown) => value)).toMatchObject({ reason: "malformed_response" });
    }
    // The admin revision is required and is exactly 0 or 32 lowercase hex digits.
    for (const adminRevision of [undefined, "", "1", REVISION.toUpperCase(), `${REVISION}0`, 0]) {
      stub(json(200, { account: { ...human, roles: { installation: [], projects: [] }, adminRevision } }));
      expect(await accountOperations({ kind: "session" }).get(id("ada")).catch((value: unknown) => value)).toMatchObject({ reason: "malformed_response" });
    }
    // A created account must be empty and active.
    stub(json(200, { account: { ...agent } }));
    expect(await accountOperations({ kind: "session" }).create({ kind: "agent" }, "k").catch((value: unknown) => value)).toMatchObject({ category: "outcome_unknown" });
  });

  it("releases stored roles the account's kind may not be granted, for cleanup, while granting stays restricted", async () => {
    // Stored before the recipient rule or by a direct repair: the server releases them so they can be revoked; they give no authority.
    for (const [account, roles] of [
      [agent, { installation: ["admin"], projects: [] }],
      [agent, { installation: [], projects: [{ projectId: "web", roles: ["maintainer"] }] }],
      [agent, { installation: ["admin"], projects: [{ projectId: "api", roles: ["reader", "maintainer", "executor"] }, { projectId: "web", roles: ["maintainer"] }] }],
      [human, { installation: [], projects: [{ projectId: "web", roles: ["executor"] }] }],
      [{ ...human, status: "disabled" }, { installation: ["admin"], projects: [{ projectId: "web", roles: ["operator", "secrets", "executor"] }] }],
    ] as const) {
      stub(json(200, { account: { ...account, roles, adminRevision: REVISION } }));
      expect(await accountOperations({ kind: "session" }).get(account.accountId as AccountId), JSON.stringify(roles))
        .toEqual({ account: { ...account, roles, adminRevision: REVISION } });
    }
    // Granting keeps the recipient rule: `maintainer` and `admin` only to a human, `executor` only to an agent.
    expect(recipientAccepts("maintainer", "agent")).toBe(false);
    expect(recipientAccepts("admin", "agent")).toBe(false);
    expect(recipientAccepts("executor", "human")).toBe(false);
    expect(recipientAccepts("maintainer", "human")).toBe(true);
    expect(recipientAccepts("admin", "human")).toBe(true);
    expect(recipientAccepts("executor", "agent")).toBe(true);
    for (const role of ["reader", "operator", "secrets"] as const) {
      expect(recipientAccepts(role, "human"), role).toBe(true);
      expect(recipientAccepts(role, "agent"), role).toBe(true);
    }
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
    stub(json(200, { account: { ...human, accountId: "bob", roles: { installation: [], projects: [] }, adminRevision: "0" } }));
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

describe("account administration client: errors the controller cannot release", () => {
  const session = () => accountOperations({ kind: "session" });
  const failure = (promise: Promise<unknown>) => promise.catch((value: unknown) => value);
  const recoverSelf = () => session().recover({ accountId: id("ada"), newPassword: "correct horse battery staple" }, "k");
  const valid = { category: "unauthenticated", status: 401, reason: "invalid_credential", retry: "reauthenticate", effect: "committed" };
  const without = (key: keyof typeof valid) => Object.fromEntries(Object.entries(valid).filter(([name]) => name !== key));
  /** Each body is impossible as released; the answer's own HTTP status is the second item. */
  const impossible: Array<[string, number, unknown]> = [
    // Kimi #24 F2: taken at face value, a lost session with a committed effect would confirm one's own recovery.
    ["unauthenticated under 403", 403, error("unauthenticated", 403, "invalid_credential", "reauthenticate", "committed")],
    ["forbidden under 401", 401, error("forbidden", 401, "permission_denied", "none", "committed")],
    ["login_stale under 401", 401, error("login_stale", 401, "fresh_login_required", "reauthenticate", "committed")],
    ["unavailable under 409", 409, error("unavailable", 409, "database_unavailable", "none", "committed")],
    ["outcome_unknown under 503", 503, error("outcome_unknown", 503, "previous_attempt_outcome_unknown", "inspect_first", "unknown")],
    ["a status as text", 401, error("unauthenticated", "401" as unknown as number, "invalid_credential", "reauthenticate", "committed")],
    ["retry after a commit", 401, error("unauthenticated", 401, "invalid_credential", "retry", "committed")],
    ["retry after a cleanup left unconfirmed", 500, error("internal", 500, "unexpected_failure", "retry", "cleanup_unconfirmed")],
    ["busy after a commit", 503, error("busy", 503, "controller_busy", "none", "committed")],
    ["busy after a cleanup left unconfirmed", 503, error("busy", 503, "controller_busy", "inspect_first", "cleanup_unconfirmed")],
    ["an unknown effect outside outcome_unknown", 401, error("unauthenticated", 401, "invalid_credential", "reauthenticate", "unknown")],
    ["an unknown effect refused as forbidden", 403, error("forbidden", 403, "permission_denied", "inspect_first", "unknown")],
    ["outcome_unknown with a committed effect", 409, error("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "committed")],
    ["outcome_unknown with no effect", 409, error("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", null)],
    ["an unknown effect without inspect_first", 409, error("outcome_unknown", 409, "previous_attempt_outcome_unknown", "none", "unknown")],
    ["an unconfirmed cleanup without inspect_first", 500, error("internal", 500, "unexpected_failure", "none", "cleanup_unconfirmed")],
    ["an unknown effect state", 401, error("unauthenticated", 401, "invalid_credential", "reauthenticate", "done")],
    ["an unknown category", 401, error("teapot", 401, "invalid_credential", "reauthenticate", "committed")],
    ["an unknown retry disposition", 401, error("unauthenticated", 401, "invalid_credential", "later", "committed")],
    ["a reason starting with a digit", 401, error("unauthenticated", 401, "1nvalid", "reauthenticate", "committed")],
    ["a reason starting with an underscore", 401, error("unauthenticated", 401, "_invalid", "reauthenticate", "committed")],
    ["a reason over 64 characters", 401, error("unauthenticated", 401, `a${"b".repeat(64)}`, "reauthenticate", "committed")],
    ["a missing effect", 401, { error: without("effect") }],
    ["a missing retry", 401, { error: without("retry") }],
    ["a missing status", 401, { error: without("status") }],
    ["an extra error field", 401, { error: { ...valid, message: "Password changed." } }],
    ["an inherited-looking extra field", 401, { error: JSON.parse(`{"__proto__":{},${JSON.stringify(valid).slice(1)}`) as unknown }],
    ["an extra envelope field", 401, { error: valid, detail: "session ended" }],
    ["an error that is an array", 401, { error: Object.values(valid) }],
    ["an envelope that is an array", 401, [{ error: valid }]],
  ];

  it("believes nothing in an impossible error of a mutation: only the answer's status, and the effect stays unknown", async () => {
    for (const [name, status, body] of impossible) {
      stub(json(status, body));
      const cause = await failure(recoverSelf());
      const lost = status === 401 ? "unauthenticated" : status === 403 ? "forbidden" : "outcome_unknown";
      expect(cause, name).toBeInstanceOf(AccountOperationError);
      expect(cause, name).toMatchObject({ category: lost, status: lost === "outcome_unknown" ? 409 : status, reason: "malformed_error", retry: "inspect_first", effect: "unknown" });
      // Never confirmed as saved, never a refusal before effects, never safe to retry.
      expect(tookEffect(cause), name).toBe(false);
      expect(mayHaveTakenEffect(cause), name).toBe(true);
      expect(providerRefusal(cause), name).toBeNull();
      // A 403 is never a lost session, whatever its body claims: the self-recovery is not confirmed by it.
      expect(isUnauthenticated(cause), name).toBe(status === 401);
      expect(isForbidden(cause), name).toBe(status === 403);
    }
  });

  it("classifies an impossible error of a read by the answer's status alone, with no effect", async () => {
    for (const [name, status, body] of impossible) {
      stub(json(status, body));
      const cause = await failure(session().list({}));
      // The statuses here are 401, 403, 409, 500 and 503: the last three are a plain unavailable read.
      const category = status === 401 ? "unauthenticated" : status === 403 ? "forbidden" : "unavailable";
      expect(cause, name).toMatchObject({ category, status, reason: "malformed_error", effect: null });
      expect(mayHaveTakenEffect(cause), name).toBe(false);
    }
  });

  it("keeps every released error that the outcome rules allow, unchanged", async () => {
    const released: Array<[ReturnType<typeof error>, { took: boolean; may: boolean }]> = [
      // One's own recovery ended this session: the commit is stated, so it is confirmed.
      [error("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed"), { took: true, may: true }],
      [error("unauthenticated", 401, "invalid_credential", "reauthenticate", null), { took: false, may: false }],
      [error("forbidden", 403, "permission_denied", "none", "committed"), { took: true, may: true }],
      [error("not_found", 404, "resource_not_found", "none", "committed"), { took: true, may: true }],
      [error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started"), { took: false, may: false }],
      [error("internal", 500, "unexpected_failure", "inspect_first", "cleanup_unconfirmed"), { took: true, may: true }],
      [error("internal", 500, "unexpected_failure", "none", "committed"), { took: true, may: true }],
      [error("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown"), { took: false, may: true }],
      [error("busy", 503, "controller_busy", "retry", "not_started"), { took: false, may: false }],
      [error("unavailable", 503, "database_unavailable", "retry", null), { took: false, may: false }],
      [error("rate_limited", 429, "rate_limited", "retry", "not_started"), { took: false, may: false }],
      [error("conflict", 409, "request_in_progress", "none", "not_started"), { took: false, may: false }],
    ];
    for (const [body, { took, may }] of released) {
      stub(json(body.error.status, body));
      const cause = await failure(recoverSelf());
      expect(cause, JSON.stringify(body)).toBeInstanceOf(AccountOperationError);
      const { category, status, reason, retry, effect } = cause as AccountOperationError;
      expect({ category, status, reason, retry, effect }, JSON.stringify(body)).toEqual(body.error);
      expect(tookEffect(cause), JSON.stringify(body)).toBe(took);
      expect(mayHaveTakenEffect(cause), JSON.stringify(body)).toBe(may);
    }
    // A clean provider refusal before any effect keeps its own wording.
    stub(json(503, error("unavailable", 503, "provider_unavailable", "retry", "not_started")));
    expect(providerRefusal(await failure(recoverSelf()))).toBe("provider_unavailable");
    stub(json(409, error("conflict", 409, "not_linked", "none", "not_started")));
    expect(providerRefusal(await failure(recoverSelf()))).toBe("not_linked");
  });
});

describe("role administration client", () => {
  const session = () => accountOperations({ kind: "session" });
  const failure = (promise: Promise<unknown>) => promise.catch((value: unknown) => value);
  const item = (accountId: string, roles: string[], kind = "human", status = "active") => ({ accountId, kind, status, roles });
  const page = (items: unknown[], nextCursor: string | null = null, projectId = "web", revision = REVISION) => ({ projectId, revision, items, nextCursor });
  const change = (values: Record<string, unknown> = {}) => ({ projectId: "web", accountId: "ada", role: "reader", granted: true, changed: true, revision: NEXT_REVISION, ...values });

  it("parses user input exactly and names the sensitive roles", () => {
    expect(toAccountId("ada")).toBe("ada");
    expect(toAccountId(" ada")).toBeNull();
    expect(toAccountId("../x")).toBeNull();
    expect(toProjectId("web")).toBe("web");
    expect(toProjectId("")).toBeNull();
    expect(projectRoles).toEqual(["reader", "operator", "maintainer", "secrets", "executor"]);
    expect(projectRoles.filter(isSensitiveProjectRole)).toEqual(["maintainer", "secrets"]);
    expect(roleRecipient("maintainer")).toBe("human");
    expect(roleRecipient("executor")).toBe("agent");
    expect(roleRecipient("reader")).toBe("any");
  });

  it("a role's permissions add up over the held roles, and a role the kind cannot hold adds none", () => {
    expect(rolePermissions([], "human")).toEqual([]);
    expect(rolePermissions(["secrets"], "agent")).toEqual(["secrets:read", "secrets:write"]);
    expect(rolePermissions(["reader", "operator"], "human")).toEqual(rolePermissions(["operator"], "human"));
    expect(rolePermissions(["operator"], "human")).toEqual(expect.arrayContaining([...rolePermissions(["reader"], "human"), "runtime:control"]));
    expect(rolePermissions(["maintainer"], "human")).toContain("roles:manage");
    expect(rolePermissions(["maintainer", "executor"], "agent")).toEqual(["worker:execute"]);
    expect(rolePermissions(["executor"], "human")).toEqual([]);
  });

  it("role.list sends the project, the bounded size and the cursor with the session cookie only", async () => {
    const fetch = stub(json(200, page([item("bob", ["reader", "operator"])])));
    const result = await session().roles({ projectId: project("web"), cursor: "ada", limit: 5 });
    expect(result).toEqual(page([item("bob", ["reader", "operator"])]));
    const { path, init, headers, body } = sent(fetch);
    expect(path).toBe("/api/operations/role.list");
    expect(init.credentials).toBe("same-origin");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("idempotency-key")).toBeNull();
    expect(body).toEqual({ projectId: "web", cursor: "ada", limit: 5 });
    stub(json(200, page([])));
    await session().roles({ projectId: project("web") });
    // Out-of-range sizes and invalid IDs never leave the browser.
    const guard = stub(json(200, page([])));
    for (const input of [{ limit: 0 }, { limit: ROLE_LIST_LIMIT + 1 }, { limit: 1.5 }, { cursor: "../x" }]) {
      await expect(session().roles({ projectId: project("web"), ...input })).rejects.toThrow(TypeError);
    }
    await expect(session().roles({ projectId: project("bad id") })).rejects.toThrow(TypeError);
    expect(guard).not.toHaveBeenCalled();
  });

  it("copies only released fields and refuses role lists outside the contract or about another request", async () => {
    stub(json(200, { ...page([{ ...item("bob", ["secrets"]), email: "x@example.test", grantedBy: "acct-1" }]), audit: [] }));
    const list = await session().roles({ projectId: project("web") });
    expect(list).toEqual(page([item("bob", ["secrets"])]));
    expect(JSON.stringify(list)).not.toMatch(/email|grantedBy|audit/);

    const tooMany = Array.from({ length: ROLE_LIST_LIMIT + 1 }, (_, index) => item(`u-${String(index).padStart(2, "0")}`, ["reader"]));
    for (const [body, input] of [
      [page(tooMany), {}],
      [page([item("bob", [])]), {}],
      [page([item("bob", ["admin"])]), {}],
      [page([item("bob", ["operator", "reader"])]), {}],
      [page([item("bob", ["owner"])]), {}],
      [page([item("bot", ["executor", "maintainer"], "agent")]), {}],
      [page([item("bob", ["reader"], "human", "revoked")]), {}],
      [page([item("bob", ["reader"]), item("ada", ["reader"])]), {}],
      [page([item("bob", ["reader"]), item("bob", ["operator"])]), {}],
      [page([], null, "web", "1"), {}],
      [page([], null, "web", REVISION.toUpperCase()), {}],
      [page([], "../x"), {}],
      [{ ...page([]), revision: undefined }, {}],
      ["<html>", {}],
    ] as const) {
      stub(json(200, body));
      expect(await failure(session().roles({ projectId: project("web"), ...input })), JSON.stringify(body).slice(0, 80)).toMatchObject({ category: "internal", reason: "malformed_response", effect: null });
    }
    for (const [body, input] of [
      // Another project, more rows than requested, a page that does not continue after the cursor, a cursor that does not advance.
      [page([], null, "other"), {}],
      [page([item("a", ["reader"]), item("b", ["reader"])]), { limit: 1 }],
      [page([item("ada", ["reader"])]), { cursor: "ada" }],
      [page([item("bob", ["reader"])], "ada"), { cursor: "ada" }],
      [page([], "bob"), {}],
    ] as const) {
      stub(json(200, body));
      expect(await failure(session().roles({ projectId: project("web"), ...input })), JSON.stringify(body)).toMatchObject({ category: "internal", reason: "mismatched_response" });
    }
  });

  it("role.list releases stored roles the account's kind may not be granted, for cleanup", async () => {
    const body = page([
      item("ada", ["executor"]), item("bot", ["maintainer"], "agent"), item("cid", ["reader", "maintainer", "executor"], "agent", "disabled"),
      item("dan", ["operator", "secrets", "executor"], "human", "disabled"),
    ]);
    stub(json(200, body));
    expect(await session().roles({ projectId: project("web") })).toEqual(body);
  });

  it("accepts a next cursor only on a full requested page, naming its last account ID, as the server releases it", async () => {
    const full = Array.from({ length: ROLE_LIST_LIMIT }, (_, index) => item(`u-${String(index).padStart(2, "0")}`, ["reader"]));
    const last = full[full.length - 1]!.accountId;
    const two = [item("ada", ["reader"]), item("bob", ["reader"])];
    // Positive controls: every page the server's own rule can release for this request.
    for (const [body, input, sentBody] of [
      // A full page of the requested size continues after its last ID; a full final page may end with null.
      [page(two, "bob"), { limit: 2 }, { projectId: "web", limit: 2 }],
      [page(two), { limit: 2 }, { projectId: "web", limit: 2 }],
      // Without a size the operation's default applies, and the cursor is still the last ID of a full page.
      [page(full, last), {}, { projectId: "web" }],
      [page(full), {}, { projectId: "web" }],
      // The next page after a cursor: strictly later IDs, full and continued, partial and final, or empty.
      [page([item("cid", ["reader"]), item("dan", ["reader"])], "dan"), { cursor: "bob", limit: 2 }, { projectId: "web", cursor: "bob", limit: 2 }],
      [page([item("cid", ["reader"])]), { cursor: "bob", limit: 2 }, { projectId: "web", cursor: "bob", limit: 2 }],
      [page([]), { cursor: "bob" }, { projectId: "web", cursor: "bob" }],
    ] as const) {
      const fetch = stub(json(200, body));
      expect(await session().roles({ projectId: project("web"), ...input }), JSON.stringify(body).slice(0, 80)).toEqual(body);
      expect(sent(fetch).body).toEqual(sentBody);
    }
    // Negative controls: each would skip or repeat accounts, or claim more rows behind a partial page.
    for (const [body, input] of [
      // A cursor past the last ID of a full page would silently skip every account between them.
      [page(two, "zed"), { limit: 2 }],
      [page(full, "zzz"), {}],
      [page([item("cid", ["reader"]), item("dan", ["reader"])], "zed"), { cursor: "bob", limit: 2 }],
      // A cursor before the last ID, or between two IDs, would repeat accounts on the next page.
      [page(two, "ada"), { limit: 2 }],
      [page([item("ada", ["reader"]), item("cid", ["reader"])], "bob"), { limit: 2 }],
      // A next cursor on a page shorter than requested, including the default size when none was given.
      [page(two, "bob"), { limit: 3 }],
      [page(two, "bob"), {}],
      [page(full.slice(0, ROLE_LIST_LIMIT - 1), full[ROLE_LIST_LIMIT - 2]!.accountId), {}],
      [page([item("cid", ["reader"])], "cid"), { cursor: "bob", limit: 2 }],
    ] as const) {
      stub(json(200, body));
      expect(await failure(session().roles({ projectId: project("web"), ...input })), JSON.stringify(body).slice(0, 120))
        .toMatchObject({ category: "internal", status: 500, reason: "mismatched_response", retry: "none", effect: null });
    }
  });

  it("never releases the reserved operator author as an account, while the project role and IDs named operator stay valid", async () => {
    const reserved = "operator";
    // Positive controls: the `operator` project role, a project ID spelled `operator`, and user input spelled `operator` all stay valid.
    expect(toAccountId(reserved)).toBe(reserved);
    expect(toProjectId(reserved)).toBe(reserved);
    const roleList = page([item("ada", ["operator"]), item("bot", ["reader", "operator"], "agent")], null, reserved);
    let fetch = stub(json(200, roleList));
    expect(await session().roles({ projectId: project(reserved), cursor: "aaa" })).toEqual(roleList);
    expect(sent(fetch).body).toEqual({ projectId: reserved, cursor: "aaa" });
    fetch = stub(json(200, page([item("pat", ["operator"])])));
    expect(await session().roles({ projectId: project("web"), cursor: reserved })).toEqual(page([item("pat", ["operator"])]));
    expect(sent(fetch).body).toEqual({ projectId: "web", cursor: reserved });
    const detail = { account: { ...human, roles: { installation: [], projects: [{ projectId: reserved, roles: ["operator"] }] }, adminRevision: REVISION } };
    stub(json(200, detail));
    expect(await session().get(id("ada"))).toEqual(detail);
    stub(json(200, change({ projectId: reserved, role: "operator" })));
    await expect(session().grantRole({ projectId: project(reserved), accountId: id("ada"), role: "operator", expectedRevision: REVISION }, "k"))
      .resolves.toEqual(change({ projectId: reserved, role: "operator" }));

    // Reads: the reserved ID as an account or as a cursor is malformed, not merely about another request.
    for (const [call, body] of [
      [() => session().list({}), { items: [{ ...human, accountId: reserved }], nextCursor: null }],
      [() => session().list({}), { items: [human], nextCursor: reserved }],
      [() => session().get(id(reserved)), { account: { ...human, accountId: reserved, roles: { installation: [], projects: [] }, adminRevision: "0" } }],
      [() => session().roles({ projectId: project("web") }), page([item("ada", ["reader"]), item(reserved, ["reader"])])],
      [() => session().roles({ projectId: project("web"), limit: 1 }), page([item("ada", ["reader"])], reserved)],
      [() => session().roles({ projectId: project("web"), limit: 1 }), page([item(reserved, ["reader"])], reserved)],
    ] as const) {
      stub(json(200, body));
      expect(await failure(call()), JSON.stringify(body).slice(0, 120)).toMatchObject({ category: "internal", status: 500, reason: "malformed_response", retry: "none", effect: null });
    }
    // Successful mutations naming it: the effect is unknown, never confirmed, also when the request named it.
    const input = (role: "reader" | "operator") => ({ projectId: project("web"), accountId: id(reserved), role, expectedRevision: REVISION });
    for (const [call, body] of [
      [() => session().create({ kind: "agent" }, "k"), { account: { ...agent, accountId: reserved, tokens: [] } }],
      [() => session().create({ kind: "human" }, "k"), { account: { ...human, accountId: reserved, enrollment: "absent" } }],
      [() => session().disable(id(reserved), "k"), { account: { accountId: reserved, kind: "agent", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false }],
      [() => session().grantRole(input("reader"), "k"), change({ accountId: reserved })],
      [() => session().revokeRole(input("operator"), "k"), change({ accountId: reserved, role: "operator", granted: false })],
      [() => session().grantAdmin({ accountId: id(reserved), expectedRevision: "0" }, "k"), change({ projectId: null, accountId: reserved, role: "admin" })],
      [() => session().revokeAdmin({ accountId: id(reserved), expectedRevision: REVISION }, "k"), change({ projectId: null, accountId: reserved, role: "admin", granted: false })],
    ] as const) {
      stub(json(200, body));
      const cause = await failure(call());
      expect(cause, JSON.stringify(body).slice(0, 120)).toMatchObject({ category: "outcome_unknown", reason: "malformed_response", retry: "inspect_first", effect: "unknown" });
      expect(mayHaveTakenEffect(cause)).toBe(true);
      expect(tookEffect(cause)).toBe(false);
    }
  });

  it("grant and revoke send exactly the four fields with the caller's key, once", async () => {
    for (const [method, operation, granted] of [["grantRole", "role.grant", true], ["revokeRole", "role.revoke", false]] as const) {
      const fetch = stub(json(200, change({ granted })));
      const input = { projectId: project("web"), accountId: id("ada"), role: "reader" as const, expectedRevision: REVISION };
      await expect(session()[method]({ ...input, extra: "x" } as typeof input, "k-1")).resolves.toEqual(change({ granted }));
      const { path, headers, body } = sent(fetch);
      expect(path).toBe(`/api/operations/${operation}`);
      expect(headers.get("idempotency-key")).toBe("k-1");
      expect(body).toEqual(input);
      expect(fetch).toHaveBeenCalledTimes(1);
    }
    const guard = stub(json(200, change()));
    const valid = { projectId: project("web"), accountId: id("ada"), role: "reader" as const, expectedRevision: REVISION };
    for (const input of [{ role: "admin" }, { expectedRevision: "abc" }, { accountId: "bad id" }, { projectId: "" }]) {
      await expect(session().grantRole({ ...valid, ...input } as typeof valid, "k")).rejects.toThrow(TypeError);
    }
    await expect(session().grantRole(valid, "bad key")).rejects.toThrow(TypeError);
    expect(guard).not.toHaveBeenCalled();
  });

  it("admin grant and revoke name no project and only the admin role", async () => {
    const fetch = stub(json(200, change({ projectId: null, role: "admin", granted: false })));
    await expect(session().revokeAdmin({ accountId: id("ada"), expectedRevision: "0" }, "k")).resolves.toMatchObject({ projectId: null, role: "admin", granted: false });
    expect(sent(fetch)).toMatchObject({ path: "/api/operations/admin_role.revoke", body: { accountId: "ada", expectedRevision: "0" } });
    for (const body of [change({ projectId: null, role: "admin", granted: false }), change({ role: "admin" }), change({ projectId: null })]) {
      stub(json(200, body));
      // Wrong direction, a project on the installation role, or no project on a project role.
      expect(await failure(session().grantAdmin({ accountId: id("ada"), expectedRevision: "0" }, "k")), JSON.stringify(body)).toMatchObject({ category: "outcome_unknown", effect: "unknown" });
    }
  });

  it("a change result about another target or state is an unknown outcome, never a confirmation", async () => {
    const input = { projectId: project("web"), accountId: id("ada"), role: "reader" as const, expectedRevision: REVISION };
    for (const body of [
      change({ projectId: "other" }), change({ accountId: "bob" }), change({ role: "operator" }), change({ granted: false }),
      change({ revision: "x" }), change({ changed: "yes" }), { ...change(), granted: undefined },
    ]) {
      stub(json(200, body));
      const cause = await failure(session().grantRole(input, "k"));
      expect(cause, JSON.stringify(body)).toMatchObject({ category: "outcome_unknown", retry: "inspect_first", effect: "unknown" });
      expect(mayHaveTakenEffect(cause)).toBe(true);
    }
  });

  it("a change result whose revision contradicts `changed` is an unknown outcome, for project and admin roles alike", async () => {
    const calls = [
      { name: "grantRole", granted: true, projectId: "web", role: "reader", send: (expectedRevision: string) => session().grantRole({ projectId: project("web"), accountId: id("ada"), role: "reader", expectedRevision }, "k") },
      { name: "revokeRole", granted: false, projectId: "web", role: "reader", send: (expectedRevision: string) => session().revokeRole({ projectId: project("web"), accountId: id("ada"), role: "reader", expectedRevision }, "k") },
      { name: "grantAdmin", granted: true, projectId: null, role: "admin", send: (expectedRevision: string) => session().grantAdmin({ accountId: id("ada"), expectedRevision }, "k") },
      { name: "revokeAdmin", granted: false, projectId: null, role: "admin", send: (expectedRevision: string) => session().revokeAdmin({ accountId: id("ada"), expectedRevision }, "k") },
    ];
    for (const { name, granted, projectId, role, send } of calls) {
      const answer = (changed: boolean, revision: string) => change({ projectId, role, granted, changed, revision });
      // Consistent answers: unchanged keeps the decided revision, a change moves it to a new nonzero one.
      for (const [expected, body] of [
        [REVISION, answer(false, REVISION)], ["0", answer(false, "0")], [REVISION, answer(true, NEXT_REVISION)], ["0", answer(true, NEXT_REVISION)],
      ] as const) {
        stub(json(200, body));
        await expect(send(expected), `${name} ${JSON.stringify(body)}`).resolves.toEqual(body);
      }
      // Contradictions: unchanged at another revision, changed at the same revision, or changed back to zero.
      for (const [expected, body] of [
        [REVISION, answer(false, NEXT_REVISION)], [REVISION, answer(false, "0")], ["0", answer(false, NEXT_REVISION)],
        [REVISION, answer(true, REVISION)], ["0", answer(true, "0")], [REVISION, answer(true, "0")],
      ] as const) {
        stub(json(200, body));
        const cause = await failure(send(expected));
        expect(cause, `${name} ${expected} ${JSON.stringify(body)}`).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response", retry: "inspect_first", effect: "unknown" });
        expect(tookEffect(cause)).toBe(false);
      }
    }
  });

  it("a missing or hidden resource is one refusal; an unknown recipient account is not", async () => {
    const input = { projectId: project("web"), accountId: id("ada"), role: "reader" as const, expectedRevision: REVISION };
    stub(json(404, error("not_found", 404, "resource_not_found", "none", null)));
    const read = await failure(session().roles({ projectId: project("web") }));
    expect(isResourceHidden(read)).toBe(true);
    expect(isForbidden(read)).toBe(false);
    stub(json(404, error("not_found", 404, "resource_not_found", "none", "not_started")));
    const refused = await failure(session().grantRole(input, "k"));
    expect(isResourceHidden(refused)).toBe(true);
    expect(tookEffect(refused)).toBe(false);
    // A self-demotion that committed and whose release was then refused: hidden or forbidden, with the effect stated.
    stub(json(404, error("not_found", 404, "resource_not_found", "none", "committed")));
    const hidden = await failure(session().revokeRole({ ...input, role: "maintainer" }, "k"));
    expect(isResourceHidden(hidden) && tookEffect(hidden)).toBe(true);
    stub(json(403, error("forbidden", 403, "permission_denied", "none", "committed")));
    const forbidden = await failure(session().revokeAdmin({ accountId: id("ada"), expectedRevision: REVISION }, "k"));
    expect(isForbidden(forbidden) && tookEffect(forbidden)).toBe(true);
    expect(isResourceHidden(forbidden)).toBe(false);
    stub(json(404, error("not_found", 404, "account_not_found", "none", "not_started")));
    const recipient = await failure(session().grantRole(input, "k"));
    expect(isAccountNotFound(recipient)).toBe(true);
    expect(isResourceHidden(recipient)).toBe(false);
    stub(json(400, error("invalid_request", 400, "invalid_role_recipient", "none", "not_started")));
    expect(await failure(session().grantRole({ ...input, role: "maintainer" }, "k"))).toMatchObject({ category: "invalid_request", reason: "invalid_role_recipient", effect: "not_started" });
  });

  it("classifies a revision conflict, a last-admin refusal and disabled mode", async () => {
    stub(json(409, error("conflict", 409, "role_revision_conflict", "none", "not_started")));
    const conflict = await failure(session().revokeRole({ projectId: project("web"), accountId: id("ada"), role: "maintainer", expectedRevision: REVISION }, "k"));
    expect(isRevisionConflict(conflict)).toBe(true);
    expect(mayHaveTakenEffect(conflict)).toBe(false);
    stub(json(409, error("conflict", 409, "last_admin", "none", "not_started")));
    expect(isLastAdmin(await failure(session().revokeAdmin({ accountId: id("ada"), expectedRevision: REVISION }, "k")))).toBe(true);
    stub(json(503, error("unavailable", 503, "accounts_not_enabled", "none", null)));
    expect(isAccountsDisabled(await failure(accountOperations({ kind: "open" }).roles({ projectId: project("web") })))).toBe(true);
    // A transport failure of a role mutation is an unknown outcome; of role.list, a plain retryable failure.
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("reset"))));
    expect(await failure(session().grantAdmin({ accountId: id("ada"), expectedRevision: "0" }, "k"))).toMatchObject({ category: "outcome_unknown" });
    expect(await failure(session().roles({ projectId: project("web") }))).toMatchObject({ category: "unavailable", retry: "retry", effect: null });
  });
});

describe("agent token client", () => {
  const session = () => accountOperations({ kind: "session" });
  const failure = (promise: Promise<unknown>) => promise.catch((value: unknown) => value);
  const TOKEN_ID = "0f1e2d3c-4b5a-4678-9abc-def012345678";
  const SECRET = `wts_${TOKEN_ID}_${"ab".repeat(32)}`;
  const FUTURE = "2999-01-01T00:00:00.000Z";
  const delivered = { accountId: "bot", tokenId: TOKEN_ID, expiresAt: null, token: SECRET };
  const receipt = { accountId: "bot", tokenId: TOKEN_ID, expiresAt: null };

  it("validates a label as sent (trimmed, 1 to 120 code units, no control or lone surrogate) and an expiry as a canonical future instant", () => {
    expect(DEFAULT_TOKEN_LABEL).toBe("Agent token");
    expect(TOKEN_LABEL_MAX).toBe(120);
    expect(tokenLabelProblem("")).toBeNull();
    expect(tokenLabelProblem("  CI runner  ")).toBeNull();
    expect(tokenLabelProblem("x".repeat(120))).toBeNull();
    // Surrounding whitespace is trimmed before the length is judged; an emoji is two code units.
    expect(tokenLabelProblem(` ${"x".repeat(120)} `)).toBeNull();
    expect(tokenLabelProblem("x".repeat(121))).toBe("length");
    expect(tokenLabelProblem("😀".repeat(61))).toBe("length");
    expect(tokenLabelProblem("a\u0007b")).toBe("control");
    expect(tokenLabelProblem("a\u0085b")).toBe("control");
    expect(tokenLabelProblem("a\ud800b")).toBe("control");
    expect(isCanonicalInstant(FUTURE)).toBe(true);
    for (const value of ["2999-01-01T00:00:00Z", "2999-01-01T00:00:00.000+00:00", "2999-02-30T00:00:00.000Z", "2999-01-01", 4_102_444_800_000, null]) {
      expect(isCanonicalInstant(value), String(value)).toBe(false);
    }
    // A datetime-local value is the user's local time; the result is canonical UTC.
    const local = localInstant("2999-06-01T12:30");
    expect(local).not.toBeNull();
    expect(isCanonicalInstant(local)).toBe(true);
    expect(Date.parse(local!)).toBe(new Date(2999, 5, 1, 12, 30).getTime());
    for (const value of ["", "2999-06-01", "2999-06-01T25:00", "next week", "+275760-09-13T00:00"]) expect(localInstant(value), value).toBeNull();
    expect(isRevocableTokenId(TOKEN_ID)).toBe(true);
    for (const value of ["tok-1", TOKEN_ID.toUpperCase(), `${TOKEN_ID} `, ""]) expect(isRevocableTokenId(value), value).toBe(false);
  });

  it("issue sends only the given fields with the caller's key, once, over the session cookie, and delivers the token", async () => {
    const fetch = stub(json(200, delivered));
    const key = newIntentKey();
    const result = await session().issueToken({ accountId: id("bot") }, key);
    expect(result).toEqual(delivered);
    expect(deliversToken(result)).toBe(true);
    const { path, init, headers, body } = sent(fetch);
    expect(path).toBe("/api/operations/account.token_issue");
    expect(init.credentials).toBe("same-origin");
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("idempotency-key")).toBe(key);
    expect(body).toEqual({ accountId: "bot" });
    // Nothing secret is in the request, its URL or its headers.
    expect(JSON.stringify([path, [...headers], init.body])).not.toContain("wts_");

    const withFields = stub(json(200, { ...delivered, expiresAt: FUTURE }));
    await session().issueToken({ accountId: id("bot"), label: "CI runner", expiresAt: FUTURE }, "k-2");
    expect(sent(withFields).body).toEqual({ accountId: "bot", label: "CI runner", expiresAt: FUTURE });
    const explicitNull = stub(json(200, delivered));
    await session().issueToken({ accountId: id("bot"), expiresAt: null }, "k-3");
    expect(sent(explicitNull).body).toEqual({ accountId: "bot", expiresAt: null });
  });

  it("refuses an invalid issue input before anything is sent", async () => {
    const fetch = stub(json(200, delivered));
    const past = new Date(Date.now() - 60_000).toISOString();
    for (const input of [
      { accountId: id("bot"), label: "" }, { accountId: id("bot"), label: " padded " }, { accountId: id("bot"), label: "x".repeat(121) },
      { accountId: id("bot"), label: "a\nb" }, { accountId: id("bot"), expiresAt: past }, { accountId: id("bot"), expiresAt: "2999-01-01T00:00:00Z" },
      { accountId: id("bad id") },
    ]) {
      await expect(session().issueToken(input, "k"), JSON.stringify(input)).rejects.toThrow(TypeError);
    }
    await expect(session().issueToken({ accountId: id("bot") }, "bad key")).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("an explicit retry resends the exact first input under its key after its expiry passed; a new issue of it is refused", async () => {
    // Only Date is faked: the clock moves when the test says, and promises run as usual.
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2030-01-01T00:00:00.000Z"));
      const expiresAt = "2030-01-01T01:00:00.000Z";
      const input = { accountId: id("bot"), label: "CI runner", expiresAt };
      vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("reset"))));
      expect(await failure(session().issueToken(input, "k-lost"))).toMatchObject({ category: "outcome_unknown", effect: "unknown" });

      vi.setSystemTime(new Date("2030-01-01T02:00:00.000Z"));
      // A new issue (or an edited one) still needs a future expiry, and nothing is sent.
      const refused = stub(json(200, { ...receipt, expiresAt }));
      await expect(session().issueToken(input, "k-lost")).rejects.toThrow(TypeError);
      await expect(session().issueToken(input, "k-new")).rejects.toThrow(TypeError);
      expect(refused).not.toHaveBeenCalled();

      // The retry sends the same body and key once; the retained receipt answers it.
      const retained = stub(json(200, { ...receipt, expiresAt }));
      const result = await session().retryTokenIssue(input, "k-lost");
      expect(result).toEqual({ ...receipt, expiresAt });
      expect(deliversToken(result)).toBe(false);
      expect(retained).toHaveBeenCalledTimes(1);
      expect(sent(retained).body).toEqual({ accountId: "bot", label: "CI runner", expiresAt });
      expect(sent(retained).headers.get("idempotency-key")).toBe("k-lost");

      // A key the controller has no record of runs again: the retry can deliver a token, validated as any issue answer.
      const fresh = stub(json(200, { ...delivered, expiresAt: FUTURE }));
      const issued = await session().retryTokenIssue({ accountId: id("bot"), expiresAt: FUTURE }, "k-unknown");
      expect(deliversToken(issued) && issued.token).toBe(SECRET);
      expect(fresh).toHaveBeenCalledTimes(1);
      // The controller decides a passed expiry when the request runs again; the refusal is released as it is.
      stub(json(400, error("invalid_request", 400, "invalid_token_expiry", "none", "not_started")));
      expect(await failure(session().retryTokenIssue(input, "k-expired"))).toMatchObject({ reason: "invalid_token_expiry", effect: "not_started" });
      stub(json(200, { ...delivered, expiresAt: FUTURE }));
      expect(await failure(session().retryTokenIssue(input, "k-lost"))).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response" });

      // Every other check of the input stays: the format of the expiry, the label, the account and the key.
      const unsent = stub(json(200, receipt));
      for (const bad of [
        { accountId: id("bot"), expiresAt: "2030-01-01T01:00:00Z" }, { accountId: id("bot"), expiresAt: "2030-02-30T00:00:00.000Z" },
        { accountId: id("bot"), label: " padded " }, { accountId: id("bot"), label: "a\nb" }, { accountId: id("bad id") },
      ]) {
        await expect(session().retryTokenIssue(bad, "k"), JSON.stringify(bad)).rejects.toThrow(TypeError);
      }
      await expect(session().retryTokenIssue(input, "bad key")).rejects.toThrow(TypeError);
      expect(unsent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("a replay answers the receipt alone, without a token key, and stays a valid result", async () => {
    stub(json(200, receipt));
    const result = await session().issueToken({ accountId: id("bot") }, "k");
    expect(result).toEqual(receipt);
    expect(Object.keys(result)).toEqual(["accountId", "tokenId", "expiresAt"]);
    expect(deliversToken(result)).toBe(false);
  });

  it("an issue answer outside the contract or about another request is an unknown outcome, and its token is never surfaced", async () => {
    const answers: unknown[] = [
      { ...delivered, extra: 1 },
      { ...delivered, token: null },
      { ...delivered, token: "" },
      { ...delivered, token: `wts_${"1".repeat(8)}-1111-4111-8111-${"1".repeat(12)}_${"ab".repeat(32)}` },
      { ...delivered, token: `wts_${TOKEN_ID}_${"AB".repeat(32)}` },
      { ...delivered, token: SECRET.slice(0, -1) },
      { ...delivered, tokenId: TOKEN_ID.toUpperCase(), token: `wts_${TOKEN_ID.toUpperCase()}_${"ab".repeat(32)}` },
      { ...delivered, tokenId: "tok-1" },
      { ...delivered, expiresAt: "2999-01-01T00:00:00Z" },
      { accountId: "bot", tokenId: TOKEN_ID },
      { ...delivered, accountId: "operator" },
    ];
    for (const answer of answers) {
      stub(json(200, answer));
      const cause = await failure(session().issueToken({ accountId: id("bot") }, "k"));
      expect(cause, JSON.stringify(answer)).toMatchObject({ category: "outcome_unknown", reason: "malformed_response", effect: "unknown" });
      expect(JSON.stringify(cause) + String(cause)).not.toContain("wts_");
    }
    // Another account, or another expiry than requested.
    stub(json(200, { ...delivered, accountId: "other" }));
    expect(await failure(session().issueToken({ accountId: id("bot") }, "k"))).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response" });
    stub(json(200, { ...delivered, expiresAt: FUTURE }));
    expect(await failure(session().issueToken({ accountId: id("bot") }, "k"))).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response" });
    stub(json(200, delivered));
    expect(await failure(session().issueToken({ accountId: id("bot"), expiresAt: FUTURE }, "k"))).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response" });
  });

  it("revoke names exactly one token ID and checks the answer names the same account and token", async () => {
    const fetch = stub(json(200, { accountId: "bot", tokenId: TOKEN_ID, changed: true }));
    await expect(session().revokeToken({ accountId: id("bot"), tokenId: TOKEN_ID }, "k")).resolves.toEqual({ accountId: "bot", tokenId: TOKEN_ID, changed: true });
    const { path, headers, body } = sent(fetch);
    expect(path).toBe("/api/operations/account.token_revoke");
    expect(headers.get("idempotency-key")).toBe("k");
    expect(body).toEqual({ accountId: "bot", tokenId: TOKEN_ID });
    for (const tokenId of ["tok-1", TOKEN_ID.toUpperCase(), ""]) {
      await expect(session().revokeToken({ accountId: id("bot"), tokenId }, "k"), tokenId).rejects.toThrow(TypeError);
    }
    expect(fetch).toHaveBeenCalledTimes(1);
    for (const answer of [
      { accountId: "bot", tokenId: "0f1e2d3c-4b5a-4678-9abc-def012345679", changed: true },
      { accountId: "other", tokenId: TOKEN_ID, changed: true },
    ]) {
      stub(json(200, answer));
      expect(await failure(session().revokeToken({ accountId: id("bot"), tokenId: TOKEN_ID }, "k"))).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response" });
    }
    for (const answer of [{ accountId: "bot", tokenId: TOKEN_ID }, { accountId: "bot", tokenId: TOKEN_ID, changed: "yes" }, { accountId: "bot", tokenId: TOKEN_ID, changed: false, token: SECRET }]) {
      stub(json(200, answer));
      expect(await failure(session().revokeToken({ accountId: id("bot"), tokenId: TOKEN_ID }, "k"))).toMatchObject({ category: "outcome_unknown", reason: "malformed_response" });
    }
  });

  it("keeps the released refusals of token operations and classifies an unknown token", async () => {
    stub(json(404, error("not_found", 404, "token_not_found", "none", "not_started")));
    const missing = await failure(session().revokeToken({ accountId: id("bot"), tokenId: TOKEN_ID }, "k"));
    expect(isTokenNotFound(missing)).toBe(true);
    expect(isAccountNotFound(missing)).toBe(false);
    expect(mayHaveTakenEffect(missing)).toBe(false);
    stub(json(400, error("invalid_request", 400, "invalid_token_recipient", "none", "not_started")));
    expect(await failure(session().issueToken({ accountId: id("ada") }, "k"))).toMatchObject({ reason: "invalid_token_recipient", effect: "not_started" });
    stub(json(403, error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started")));
    expect(isLoginStale(await failure(session().issueToken({ accountId: id("bot") }, "k")))).toBe(true);
    stub(json(503, error("unavailable", 503, "accounts_not_enabled", "none", "not_started")));
    expect(isAccountsDisabled(await failure(accountOperations({ kind: "open" }).issueToken({ accountId: id("bot") }, "k")))).toBe(true);
    // A transport failure of an issue is an unknown outcome to inspect: the token may exist and was not received.
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("reset"))));
    const lost = await failure(session().issueToken({ accountId: id("bot") }, "k"));
    expect(lost).toMatchObject({ category: "outcome_unknown", reason: "transport_failed", retry: "inspect_first", effect: "unknown" });
    expect(mayHaveTakenEffect(lost)).toBe(true);
  });
});

describe("provider sign-in client", () => {
  const session = () => accountOperations({ kind: "session" });
  const failure = (promise: Promise<unknown>) => promise.catch((value: unknown) => value);
  const PASSWORD = "  correct horse battery staple  ";
  const enrollment = { accountId: id("ada"), email: "ada@example.test", name: "Ada Lovelace", password: PASSWORD };
  const receipt = { accountId: "ada", revision: REVISION };

  it("normalizes the email and name as sent and judges them, and the password exactly as typed", () => {
    expect([ENROLLMENT_TEXT_MAX, PASSWORD_MIN, PASSWORD_MAX]).toEqual([1024, 12, 256]);
    expect(enrollmentEmail("  Ada.Lovelace@Example.TEST \t")).toBe("ada.lovelace@example.test");
    expect(enrollmentName("  Ada Lovelace  ")).toBe("Ada Lovelace");
    expect(emailProblem("  Ada@Example.test  ")).toBeNull();
    expect(emailProblem("   ")).toBe("required");
    for (const value of ["ada", "@example.test", "ada@", "ada lovelace@example.test", "a@b@c", "ada@exa mple"]) expect(emailProblem(value), value).toBe("format");
    expect(emailProblem(`${"a".repeat(1012)}@example.test`)).toBe("length");
    expect(emailProblem(` ${"a".repeat(1011)}@example.test `)).toBeNull();
    expect(emailProblem("ada\u0007@example.test")).toBe("control");
    expect(emailProblem("ada\ud800@example.test")).toBe("control");
    expect(nameProblem("  Ada  ")).toBeNull();
    expect(nameProblem(" \t ")).toBe("required");
    expect(nameProblem("x".repeat(1025))).toBe("length");
    expect(nameProblem("a\u0085b")).toBe("control");
    expect(nameProblem("a\udc00b")).toBe("control");
    // Never trimmed: surrounding spaces count, and an emoji is two code units.
    expect(passwordProblem(" ".repeat(12))).toBeNull();
    expect(passwordProblem("x".repeat(11))).toBe("short");
    expect(passwordProblem(` ${"x".repeat(10)} `)).toBeNull();
    expect(passwordProblem("😀".repeat(6))).toBeNull();
    expect(passwordProblem("x".repeat(256))).toBeNull();
    expect(passwordProblem("x".repeat(257))).toBe("long");
    expect(passwordProblem(`${"x".repeat(12)}\ud800`)).toBe("surrogate");
    // Control characters are the user's choice in a password.
    expect(passwordProblem(`${"x".repeat(12)}\u0007`)).toBeNull();
  });

  it("enroll sends exactly the four fields under the intent key, the password untouched, and returns the receipt", async () => {
    const fetch = stub(json(200, receipt));
    await expect(session().enroll(enrollment, "k-enroll")).resolves.toEqual(receipt);
    const { path, init, headers, body } = sent(fetch);
    expect(path).toBe("/api/operations/account.enroll");
    expect(init.credentials).toBe("same-origin");
    expect(headers.get("idempotency-key")).toBe("k-enroll");
    expect(headers.get("authorization")).toBeNull();
    expect(body).toEqual(enrollment);
    expect(Object.keys(body as object)).toEqual(["accountId", "email", "name", "password"]);
    // Extra input fields are never forwarded.
    const second = stub(json(200, receipt));
    const extra = { ...enrollment, factors: "reset", role: "admin" } as unknown as typeof enrollment;
    await session().enroll(extra, "k");
    expect(sent(second).body).toEqual(enrollment);
  });

  it("recover sends the new password and the factor choice only when given", async () => {
    let fetch = stub(json(200, receipt));
    await expect(session().recover({ accountId: id("ada"), newPassword: PASSWORD }, "k-recover")).resolves.toEqual(receipt);
    expect(sent(fetch).path).toBe("/api/operations/account.recover");
    expect(sent(fetch).body).toEqual({ accountId: "ada", newPassword: PASSWORD });
    for (const factors of ["preserve", "reset"] as const) {
      fetch = stub(json(200, receipt));
      await session().recover({ accountId: id("ada"), newPassword: PASSWORD, factors }, "k");
      expect(sent(fetch).body).toEqual({ accountId: "ada", newPassword: PASSWORD, factors });
    }
  });

  it("rejects invalid input before anything is sent, naming the field and never the secret", async () => {
    const unsent = stub(json(200, receipt));
    const enrolls = [
      { ...enrollment, email: " ada@example.test" }, { ...enrollment, email: "Ada@example.test" }, { ...enrollment, email: "ada" },
      { ...enrollment, name: " Ada" }, { ...enrollment, name: "" }, { ...enrollment, name: "a\u0000b" },
      { ...enrollment, password: "short" }, { ...enrollment, password: `${"p".repeat(12)}\udfff` }, { ...enrollment, password: "x".repeat(257) },
      { ...enrollment, accountId: id("bad id") },
    ];
    for (const input of enrolls) {
      const cause = await failure(session().enroll(input, "k"));
      expect(cause, JSON.stringify(input)).toBeInstanceOf(TypeError);
      expect(String(cause)).not.toContain(input.password);
    }
    for (const input of [
      { accountId: id("ada"), newPassword: "short" }, { accountId: id("ada"), newPassword: PASSWORD, factors: "keep" },
      { accountId: id("bad id"), newPassword: PASSWORD },
    ]) {
      const cause = await failure(session().recover(input as Parameters<ReturnType<typeof session>["recover"]>[0], "k"));
      expect(cause, JSON.stringify(input)).toBeInstanceOf(TypeError);
      expect(String(cause)).not.toContain(PASSWORD);
    }
    await expect(session().enroll(enrollment, "bad key")).rejects.toThrow(TypeError);
    expect(unsent).not.toHaveBeenCalled();
  });

  it("accepts only a strict receipt about the requested account: anything else is an unknown outcome without the password", async () => {
    for (const answer of [
      { ...receipt, extra: 1 }, { ...receipt, email: "ada@example.test" }, { accountId: "ada" }, { ...receipt, revision: REVISION.toUpperCase() },
      { ...receipt, revision: REVISION.slice(1) }, { ...receipt, revision: 1 }, { ...receipt, accountId: "operator" }, [receipt],
    ]) {
      stub(json(200, answer));
      const cause = await failure(session().enroll(enrollment, "k"));
      expect(cause, JSON.stringify(answer)).toMatchObject({ category: "outcome_unknown", reason: "malformed_response", effect: "unknown" });
      expect(JSON.stringify(cause) + String(cause)).not.toContain(PASSWORD.trim());
    }
    stub(json(200, { ...receipt, accountId: "other" }));
    expect(await failure(session().recover({ accountId: id("ada"), newPassword: PASSWORD }, "k"))).toMatchObject({ category: "outcome_unknown", reason: "mismatched_response" });
    // A lost answer may have taken effect: inspect before any retry, which reuses the key.
    vi.stubGlobal("fetch", vi.fn(() => Promise.reject(new TypeError("reset"))));
    const lost = await failure(session().recover({ accountId: id("ada"), newPassword: PASSWORD }, "k"));
    expect(lost).toMatchObject({ category: "outcome_unknown", reason: "transport_failed", retry: "inspect_first", effect: "unknown" });
    expect(mayHaveTakenEffect(lost)).toBe(true);
    expect(providerRefusal(lost)).toBeNull();
  });

  it("classifies each released refusal before any effect, and nothing whose effect is not ruled out", async () => {
    const refusals = [
      ["invalid_request", 400, "invalid_email"], ["invalid_request", 400, "invalid_name"], ["invalid_request", 400, "invalid_password"],
      ["invalid_request", 400, "invalid_factors"], ["invalid_request", 400, "invalid_account_id"], ["not_found", 404, "account_not_found"],
      ["invalid_request", 400, "invalid_account_kind"], ["conflict", 409, "account_disabled"], ["conflict", 409, "subject_conflict"],
      ["conflict", 409, "email_in_use"], ["conflict", 409, "not_linked"], ["unavailable", 503, "provider_unavailable"],
      ["unavailable", 503, "recovery_unavailable"],
    ] as const;
    for (const [category, status, reason] of refusals) {
      stub(json(status, error(category, status, reason, status === 503 ? "retry" : "none", "not_started")));
      const cause = await failure(session().enroll(enrollment, "k"));
      expect(cause).toBeInstanceOf(AccountOperationError);
      expect(providerRefusal(cause), reason).toBe(reason);
      expect(mayHaveTakenEffect(cause)).toBe(false);
    }
    // The same reason with an effect not ruled out, or under another status, is not that refusal.
    stub(json(503, error("unavailable", 503, "provider_unavailable", "inspect_first", "cleanup_unconfirmed")));
    expect(providerRefusal(await failure(session().enroll(enrollment, "k")))).toBeNull();
    stub(json(409, error("outcome_unknown", 409, "provider_unavailable", "inspect_first", "unknown")));
    expect(providerRefusal(await failure(session().enroll(enrollment, "k")))).toBeNull();
    stub(json(400, error("invalid_request", 400, "email_in_use", "none", "not_started")));
    expect(providerRefusal(await failure(session().enroll(enrollment, "k")))).toBeNull();
    stub(json(409, error("conflict", 409, "request_in_progress", "none", "not_started")));
    expect(providerRefusal(await failure(session().enroll(enrollment, "k")))).toBeNull();
    expect(providerRefusal(new TypeError("Invalid password."))).toBeNull();
    // A self-recovery that ended this session before its answer: unauthenticated, with the committed effect stated.
    stub(json(401, error("unauthenticated", 401, "invalid_credential", "reauthenticate", "committed")));
    const ended = await failure(session().recover({ accountId: id("ada"), newPassword: PASSWORD }, "k"));
    expect(isUnauthenticated(ended)).toBe(true);
    expect(tookEffect(ended)).toBe(true);
    stub(json(403, error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started")));
    expect(isLoginStale(await failure(session().recover({ accountId: id("ada"), newPassword: PASSWORD }, "k")))).toBe(true);
    stub(json(403, error("forbidden", 403, "agent_not_allowed", "none", "not_started")));
    expect(isForbidden(await failure(session().enroll(enrollment, "k")))).toBe(true);
  });
});
