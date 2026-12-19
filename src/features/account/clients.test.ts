import { afterEach, describe, expect, it, vi } from "vitest";

import { AccountApiError, authStatus, getSession, isSessionLoss, parseBrowserSession, signIn, signOut } from "./account-client";
import * as runtimeClient from "./runtime-client";

const { isRuntimeSessionLoss, RuntimeApiError, runtimeMutate, testPresets } = runtimeClient;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function stubFetch(response: Response | (() => Response)): ReturnType<typeof vi.fn> {
  const stub = vi.fn(typeof response === "function" ? () => Promise.resolve(response()) : () => Promise.resolve(response));
  vi.stubGlobal("fetch", stub);
  return stub;
}

afterEach(() => vi.unstubAllGlobals());

describe("account client", () => {
  it("sends no credential header and asks for the same-origin cookie", async () => {
    const stub = stubFetch(jsonResponse(200, { mode: "better-auth", loginAvailable: true }));
    await expect(authStatus()).resolves.toEqual({ mode: "better-auth", loginAvailable: true });
    const [path, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/auth/status");
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toBeUndefined();
  });

  it("maps a failure body to status and code", async () => {
    stubFetch(jsonResponse(401, { code: "invalid_credential", error: "denied" }));
    const cause = await getSession().catch(error => error);
    expect(cause).toBeInstanceOf(AccountApiError);
    expect(cause.status).toBe(401);
    expect(cause.code).toBe("invalid_credential");
    expect(isSessionLoss(cause)).toBe(true);
  });

  it("falls back to a generic code for a non-JSON failure", async () => {
    stubFetch(new Response("nope", { status: 503 }));
    const cause = await getSession().catch(error => error);
    expect(cause).toBeInstanceOf(AccountApiError);
    expect(cause.code).toBe("authentication_failed");
  });

  it("posts the sign-in body without storing anything", async () => {
    const stub = stubFetch(jsonResponse(200, { authenticated: false, outcome: "challenge", method: "totp" }));
    await expect(signIn("user@example.com", "secret")).resolves.toEqual({ authenticated: false, outcome: "challenge", method: "totp" });
    const [path, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/auth/sign-in/email");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ email: "user@example.com", password: "secret" });
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
  });

  it("accepts only the literal false as anonymous and the full contract DTO as a session", () => {
    const live = {
      authenticated: true, principal: { id: "acct-1", kind: "human" }, expiresAt: "2030-01-01T00:00:00.000Z",
      authentication: { method: "password_totp", factors: 2 },
    };
    expect(parseBrowserSession({ authenticated: false })).toEqual({ authenticated: false });
    expect(parseBrowserSession(live)).toEqual(live);
    // Extra fields never pass through.
    expect(parseBrowserSession({ ...live, token: "x" })).toEqual(live);
    for (const malformed of [
      null, "<html>", {}, { authenticated: "false" }, { authenticated: 0 }, { authenticated: true },
      { ...live, principal: { id: "", kind: "human" } },
      // The former owner kind is no browser session (D3-1a): owners became humans and their sessions were revoked.
      { ...live, principal: { id: "acct-1", kind: "owner" } },
      { ...live, principal: { id: "acct-1", kind: "agent" } },
      { ...live, principal: null },
      { ...live, expiresAt: 1893456000000 },
      { ...live, expiresAt: "2030-01-01T00:00:00Z" },
      { ...live, expiresAt: "2030-02-30T00:00:00.000Z" },
      { ...live, authentication: { method: "password", factors: 2 } },
      { ...live, authentication: { method: "toString", factors: 1 } },
      { ...live, authentication: undefined },
    ]) {
      expect(() => parseBrowserSession(malformed), JSON.stringify(malformed)).toThrow(AccountApiError);
    }
  });

  it("maps a non-JSON 200 get-session page to a malformed answer, never anonymous", async () => {
    stubFetch(new Response("<html>proxy</html>", { status: 200, headers: { "Content-Type": "text/html" } }));
    const cause = await getSession().catch(error => error);
    expect(cause).toBeInstanceOf(AccountApiError);
    expect(cause.code).toBe("malformed_response");
    expect(isSessionLoss(cause)).toBe(false);
  });

  it("resolves sign-out only on the server's sign-out proof", async () => {
    stubFetch(jsonResponse(200, { authenticated: false }));
    await expect(signOut()).resolves.toBeUndefined();
    for (const body of [{}, { authenticated: true }, "ok"]) {
      stubFetch(jsonResponse(200, body));
      await expect(signOut()).rejects.toMatchObject({ code: "malformed_response" });
    }
  });

  it("treats only a 401 as session loss, never a 403 denial", () => {
    expect(isSessionLoss(new AccountApiError(403, "origin_forbidden"))).toBe(false);
    expect(isSessionLoss(new Error("network"))).toBe(false);
  });
});

describe("runtime client", () => {
  it("no longer offers the retired runtime read; project reads use the operations client", () => {
    expect("runtimeRead" in runtimeClient).toBe(false);
  });

  it("posts a mutation to its cookie route", async () => {
    const stub = stubFetch(jsonResponse(200, { operation: "stop", receipt: { outcome: "completed" } }));
    await runtimeMutate({ operation: "stop", projectId: "p", reservationId: "r", idempotencyKey: "k" });
    const [path, init] = stub.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/runtime/mutate");
    expect(init.credentials).toBe("same-origin");
    expect(init.headers).toEqual({ "Content-Type": "application/json" });
    expect(JSON.parse(String(init.body))).toEqual({ operation: "stop", projectId: "p", reservationId: "r", idempotencyKey: "k" });
  });

  it("maps denial codes without reinterpreting them", async () => {
    stubFetch(jsonResponse(403, { code: "project_access_denied", error: "denied" }));
    const cause = await runtimeMutate({ operation: "stop", projectId: "p", reservationId: "r", idempotencyKey: "k" }).catch(error => error);
    expect(cause).toBeInstanceOf(RuntimeApiError);
    expect(cause.status).toBe(403);
    expect(cause.code).toBe("project_access_denied");
    expect(isRuntimeSessionLoss(cause)).toBe(false);
  });

  it("treats a 401 as session loss", async () => {
    const stub = stubFetch(jsonResponse(401, { code: "invalid_credential", error: "denied" }));
    const cause = await testPresets("p").catch(error => error);
    expect((stub.mock.calls[0] as [string])[0]).toBe("/api/runtime/tests");
    expect(isRuntimeSessionLoss(cause)).toBe(true);
  });
});
