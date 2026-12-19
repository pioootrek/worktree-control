import { afterEach, describe, expect, it, vi } from "vitest";

import { ACCOUNT_SESSION, createAccountKnowledgeSession, isKnowledgeAccessError, KnowledgeClientError, knowledgeIdentity, knowledgeRequest } from "./knowledge-client";

import { knowledgeSchemas, type KnowledgeOperation } from "@/shared/contracts/knowledge";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(response: Response): ReturnType<typeof vi.fn> {
  const stub = vi.fn(() => Promise.resolve(response));
  vi.stubGlobal("fetch", stub);
  return stub;
}

afterEach(() => vi.unstubAllGlobals());

describe("knowledge client account session transport", () => {
  it("sends no Authorization header in account mode: the cookie is the sole credential", async () => {
    const stub = stubFetch(jsonResponse(200, { items: [], nextOffset: null }));
    await knowledgeRequest(ACCOUNT_SESSION, "projects", { offset: 0 });
    const [path, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/knowledge");
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
  });

  it("keeps the bearer transport for token callers", async () => {
    const stub = stubFetch(jsonResponse(200, { items: [], nextOffset: null }));
    await knowledgeRequest("token-value", "projects", { offset: 0 });
    const [, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(init.headers).toEqual({ "Content-Type": "application/json", Authorization: "Bearer token-value" });
    expect(init.credentials).toBeUndefined();
  });

  it("derives identity from the account session without a credential", async () => {
    stubFetch(jsonResponse(200, {
      authenticated: true,
      principal: { id: "account-1", kind: "human" },
      expiresAt: "2026-01-01T00:00:00.000Z",
      authentication: { method: "password", factors: 1 },
    }));
    await expect(knowledgeIdentity(ACCOUNT_SESSION, "account")).resolves.toEqual({ principal: { id: "account-1", kind: "human" }, installationAuthority: false });
  });

  it("rejects an anonymous session as an access error", async () => {
    stubFetch(jsonResponse(200, { authenticated: false }));
    const cause = await knowledgeIdentity(ACCOUNT_SESSION, "account").catch(error => error);
    expect(cause.status).toBe(401);
  });
});

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(settle => { resolve = settle; });
  return { promise, resolve };
}

describe("Knowledge account session loss scope", () => {
  // Exercise the common transport for every supported read and mutation, including
  // operations not currently exposed in account GUI. Authentication precedes input validation.
  it.each(Object.keys(knowledgeSchemas) as KnowledgeOperation[])("reports %s HTTP 401 to its owning session", async operation => {
    const lost = vi.fn();
    const scope = createAccountKnowledgeSession(lost);
    const dispose = scope.activate();
    const fetch = stubFetch(jsonResponse(401, { code: "invalid_credential", error: "Expired" }));
    await expect(knowledgeRequest(scope.credential, operation, {} as never)).rejects.toMatchObject({ status: 401 });
    expect(lost).toHaveBeenCalledTimes(1);
    expect(JSON.parse((fetch.mock.calls[0] as [string, RequestInit])[1].body as string).operation).toBe(operation);
    expect((fetch.mock.calls[0] as [string, RequestInit])[1].headers).toEqual({ "Content-Type": "application/json" });
    dispose();
  });

  it("reports concurrent discovery/read failures only once", async () => {
    const lost = vi.fn();
    const scope = createAccountKnowledgeSession(lost);
    scope.activate();
    vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(jsonResponse(401, { code: "invalid_credential", error: "Expired" }))));
    await Promise.allSettled([knowledgeIdentity(scope.credential, "account"), knowledgeRequest(scope.credential, "projects", {})]);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it.each(["identity", "request"])("reports %s HTTP 401 even with a non-JSON body", async path => {
    const lost = vi.fn();
    const scope = createAccountKnowledgeSession(lost);
    scope.activate();
    stubFetch(new Response("Expired", { status: 401 }));
    await Promise.allSettled([path === "identity" ? knowledgeIdentity(scope.credential, "account") : knowledgeRequest(scope.credential, "task_state", { projectId: "project", taskId: "task" })]);
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("reports anonymous identity but retains the session after an independent 403 and recovery", async () => {
    const lost = vi.fn();
    const scope = createAccountKnowledgeSession(lost);
    scope.activate();
    stubFetch(jsonResponse(403, { code: "forbidden", error: "Denied" }));
    await expect(knowledgeRequest(scope.credential, "history", { projectId: "project", recordKind: "memory", recordId: "memory" })).rejects.toMatchObject({ status: 403 });
    expect(lost).not.toHaveBeenCalled();
    stubFetch(jsonResponse(200, { items: [] }));
    await expect(knowledgeRequest(scope.credential, "history", { projectId: "project", recordKind: "memory", recordId: "memory" })).resolves.toEqual({ items: [] });
    stubFetch(jsonResponse(200, { authenticated: false }));
    await expect(knowledgeIdentity(scope.credential, "account")).rejects.toMatchObject({ status: 401 });
    expect(lost).toHaveBeenCalledTimes(1);
  });

  it("ignores a cancelled independent request even when fetch delivers its held 401", async () => {
    const lost = vi.fn();
    const scope = createAccountKnowledgeSession(lost);
    scope.activate();
    const held = deferredResponse();
    vi.stubGlobal("fetch", vi.fn(() => held.promise));
    const abort = new AbortController();
    const result = knowledgeRequest(scope.credential, "task_context", { projectId: "project", taskId: "task" }, abort.signal).catch(error => error);
    abort.abort();
    held.resolve(jsonResponse(401, { code: "invalid_credential", error: "Expired" }));
    expect(await result).toMatchObject({ status: 401 });
    expect(lost).not.toHaveBeenCalled();
  });

  it("cannot retarget a held export response to a newer session's callback", async () => {
    const oldLost = vi.fn(); const newLost = vi.fn();
    const oldScope = createAccountKnowledgeSession(oldLost);
    const dispose = oldScope.activate();
    const held = deferredResponse();
    vi.stubGlobal("fetch", vi.fn(() => held.promise));
    const oldExport = knowledgeRequest(oldScope.credential, "export_context", { projectId: "project", taskId: "task", format: "markdown" }).catch(error => error);
    dispose();
    const newScope = createAccountKnowledgeSession(newLost);
    newScope.activate();
    stubFetch(jsonResponse(200, { items: [] }));
    await knowledgeRequest(newScope.credential, "projects", {});
    held.resolve(jsonResponse(401, { code: "invalid_credential", error: "Old session expired" }));
    expect(await oldExport).toMatchObject({ status: 401 });
    expect(oldLost).not.toHaveBeenCalled(); expect(newLost).not.toHaveBeenCalled();
    stubFetch(jsonResponse(401, { code: "invalid_credential", error: "New session expired" }));
    await expect(knowledgeRequest(newScope.credential, "projects", {})).rejects.toMatchObject({ status: 401 });
    expect(newLost).toHaveBeenCalledTimes(1);
  });

  it.each(["token-value", "", ACCOUNT_SESSION])("keeps unscoped credential %s outside another account's notification", async credential => {
    const lost = vi.fn();
    const scope = createAccountKnowledgeSession(lost);
    scope.activate();
    stubFetch(jsonResponse(401, { code: "invalid_credential", error: "Denied" }));
    await expect(knowledgeRequest(credential, "projects", {})).rejects.toMatchObject({ status: 401 });
    expect(lost).not.toHaveBeenCalled();
  });
});

// The contract's closed permission lists, in contract order (pinned here, not imported).
const PROJECT_PERMISSIONS = [
  "project:read", "project:manage", "logs:read", "storage:read", "storage:manage", "config:read", "config:write", "profiles:select",
  "claims:manage", "runtime:control", "runtime:administer", "tests:run", "tests:read", "knowledge:read", "knowledge:write", "knowledge:approve",
  "knowledge:export", "knowledge:import", "attachments:read", "attachments:write", "secrets:read", "secrets:write", "roles:manage", "worker:execute",
];
const INSTALLATION_PERMISSIONS = [
  "accounts:manage", "projects:create", "capacity:read", "capacity:write", "settings:write", "backups:manage", "workers:manage",
  "diagnostics:read", "vault:recover",
];
const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const AGENT_TOKEN = `wts_${"4567cdef-".repeat(4)}_${"b".repeat(64)}`;

const operationJson = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const fullDescription = (mode: "open" | "token") => ({
  actor: { kind: "installation", accountId: null }, mode, listener: "api", fullAuthority: true,
  installationPermissions: [...INSTALLATION_PERMISSIONS],
  projects: [{ projectId: "alpha", permissions: [...PROJECT_PERMISSIONS] }],
  projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null },
});
// Every project permission, approval included, is still only a hint: an agent never gains installation authority from it.
const agentDescription = () => ({
  actor: { kind: "agent", accountId: "bot" }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [],
  projects: [{ projectId: "alpha", permissions: [...PROJECT_PERMISSIONS] }], projectsTruncated: false, freshLogin: { state: "unavailable", validUntil: null },
});
const refusal = (category: string, status: number, reason: string) =>
  operationJson(status, { error: { category, status, reason, retry: category === "unauthenticated" ? "reauthenticate" : "none", effect: null } });

function stubOperations(answer: () => Response) {
  const stub = vi.fn<(path: string, init: RequestInit) => Promise<Response>>(() => Promise.resolve(answer()));
  vi.stubGlobal("fetch", stub);
  return stub;
}

describe("Knowledge identity from session.describe", () => {
  it.each([
    ["installation", INSTALLATION_TOKEN, fullDescription("token"), `Bearer ${INSTALLATION_TOKEN}`],
    ["open", "open-mode", fullDescription("open"), null],
  ] as const)("reads the %s actor once, with only its own credential and no cookie", async (access, token, description, authorization) => {
    const fetch = stubOperations(() => operationJson(200, description));
    await expect(knowledgeIdentity(token, access)).resolves.toEqual({ principal: { id: "installation", kind: "installation" }, installationAuthority: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/operations/session.describe");
    expect(init).toMatchObject({ method: "POST", credentials: "omit", redirect: "error", cache: "no-store" });
    expect(new Headers(init.headers).get("Authorization")).toBe(authorization);
  });

  it("names a separate agent credential by its account and never gives it installation authority", async () => {
    const fetch = stubOperations(() => operationJson(200, agentDescription()));
    await expect(knowledgeIdentity(AGENT_TOKEN, "scoped")).resolves.toEqual({ principal: { id: "bot", kind: "agent" }, installationAuthority: false });
    expect(new Headers(fetch.mock.calls[0]![1].headers).get("Authorization")).toBe(`Bearer ${AGENT_TOKEN}`);
  });

  it.each([
    ["installation", "ui-fixture-token"],
    ["installation", AGENT_TOKEN],
    ["installation", ACCOUNT_SESSION],
    ["scoped", INSTALLATION_TOKEN],
    ["scoped", "knowledge-fixture"],
    ["account", INSTALLATION_TOKEN],
  ] as const)("refuses %s access with credential %s locally, as an access error, without a request", async (access, token) => {
    const fetch = stubOperations(() => operationJson(200, fullDescription("token")));
    const cause = await knowledgeIdentity(token, access).catch(error => error);
    expect(cause).toBeInstanceOf(KnowledgeClientError);
    expect(cause).toMatchObject({ status: 401, failure: { code: "invalid_credential" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, refusal("unauthenticated", 401, "invalid_credential")],
    [403, refusal("forbidden", 403, "forbidden")],
    [401, operationJson(401, { code: "invalid_credential" })],
  ])("reports a describe refusal with HTTP %s as an access error", async (status, answer) => {
    stubOperations(() => answer.clone());
    const cause = await knowledgeIdentity(INSTALLATION_TOKEN, "installation").catch(error => error);
    expect(cause).toMatchObject({ status, failure: { code: "invalid_credential" } });
    expect(isKnowledgeAccessError(cause)).toBe(true);
  });

  it.each([
    ["a retired identity body with an owner session", { principal: { id: "owner", kind: "owner" }, credential: { kind: "owner_session" }, installationAuthority: true }],
    ["a description without full authority", { ...fullDescription("token"), fullAuthority: false }],
    ["a description of another mode", fullDescription("open")],
    ["an installation description with an account", { ...fullDescription("token"), actor: { kind: "installation", accountId: "owner" } }],
  ])("never derives an identity from %s", async (_label, body) => {
    stubOperations(() => operationJson(200, body));
    const cause = await knowledgeIdentity(INSTALLATION_TOKEN, "installation").catch(error => error);
    expect(cause).toMatchObject({ status: 0, failure: { code: "load_failed" } });
    expect(isKnowledgeAccessError(cause)).toBe(false);
  });

  it("keeps an unavailable controller a load failure", async () => {
    stubOperations(() => refusal("unavailable", 503, "unavailable"));
    const cause = await knowledgeIdentity("open-mode", "open").catch(error => error);
    expect(cause).toMatchObject({ status: 503, failure: { code: "load_failed" } });
    expect(isKnowledgeAccessError(cause)).toBe(false);
  });

  it("rejects a cancelled describe with the signal's reason, not an access error", async () => {
    vi.stubGlobal("fetch", vi.fn((_path: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    })));
    const abort = new AbortController();
    const reason = new DOMException("Superseded", "AbortError");
    const result = knowledgeIdentity(INSTALLATION_TOKEN, "installation", abort.signal).catch(error => error);
    abort.abort(reason);
    expect(await result).toBe(reason);
  });

  it("does not notify an account session about a shared-read refusal", async () => {
    const lost = vi.fn();
    createAccountKnowledgeSession(lost).activate();
    stubOperations(() => refusal("unauthenticated", 401, "invalid_credential"));
    await expect(knowledgeIdentity(INSTALLATION_TOKEN, "installation")).rejects.toMatchObject({ status: 401 });
    expect(lost).not.toHaveBeenCalled();
  });
});
