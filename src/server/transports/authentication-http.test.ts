import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { AuthenticationProviderError, type AuthenticationProviderRuntime, type BrowserRelease } from "@/server/modules/authentication";
import { directAdmission } from "@/server/database-admission";
import { SecurityFenceError, SecurityFenceSpaceError } from "@/server/infrastructure/sqlite/security-fence";
import { describe, expect, it, vi } from "vitest";
import { approvedAuthenticationCookies, AuthenticationHttp } from "./authentication-http";
import { BoundaryError, COOKIE_POLICY, parseStrictJson, readBoundedBody, requestCookies, validateTransportLimits } from "./authentication-http-boundary";

const safe = "__Secure-wtc.session_token=fixture-cookie; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=28800";
describe("authentication cookie boundary", () => {
  it("preserves complete independent Set-Cookie lines including an Expires comma", () => {
    const headers = new Headers(); headers.append("set-cookie", safe);
    headers.append("set-cookie", "__Secure-wtc.session_data=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT");
    expect(approvedAuthenticationCookies(headers)).toHaveLength(2);
  });
  it.each([
    safe + "; Domain=controller.test", safe + "; Location=https://sentinel.invalid", safe.replace("Secure; ", ""),
    safe.replace("HttpOnly; ", ""), safe.replace("Strict", "None"), safe.replace("Path=/", "Path=/api"),
    safe.replace("__Secure-wtc.session_token", "arbitrary"), safe + "; Secure", safe.replace("28800", "NaN"), safe.replace("fixture-cookie", '"unsafe"'), safe.replace("fixture-cookie", "unsafe\\cookie"),
    safe.replace("__Secure-wtc.session_token", "__Secure-wtc.session_data"),
  ])("rejects unsafe cookie attributes and unapproved names: %s", line => {
    const headers = new Headers({ "set-cookie": line });
    expect(() => approvedAuthenticationCookies(headers)).toThrow("provider_failed");
  });
  it("requires an exact canonical HTTPS origin before composition", () => {
    for (const origin of ["http://localhost", "https://user@controller.test", "https://controller.test/", "https://controller.test/api/auth"]) {
      expect(() => new AuthenticationHttp({ origin } as never)).toThrow();
    }
  });
});


function incoming(peer?: string) {
  return Object.assign(Readable.from([Buffer.from("{}")]), { url: "/api/auth/sign-out", method: "POST", headers: {
    host: "controller.test", origin: "https://controller.test", "content-type": "application/json",
  }, rawHeaders: [], socket: { remoteAddress: peer } });
}
function outgoing() {
  const headers = new Map<string, unknown>();
  return Object.assign(new EventEmitter(), { headers, status: 0, body: {}, writableFinished: false, destroyed: false,
    setHeader(name: string, value: unknown) { headers.set(name.toLowerCase(), value); },
    removeHeader(name: string) { headers.delete(name.toLowerCase()); },
    writeHead(status: number) { this.status = status; return this; },
    end(body: string) { this.body = JSON.parse(body); },
  });
}
const limits = { passwordBodyBytes: 4096, webAuthnBodyBytes: 32_768, cookieBytes: 8192, bodyTimeoutMs: 10_000,
  json: { maxDepth: 8, maxFields: 64 }, reservedCompletionSlots: 0 };
function adapter(assertAvailable?: () => void, runtime: Partial<AuthenticationProviderRuntime> = {}) {
  const release = Object.freeze({ operation: "sign-out", outcome: "signed-out" }) as BrowserRelease;
  const browser = vi.fn<AuthenticationProviderRuntime["browser"]>().mockImplementation(() => ({ result: Promise.resolve(release), settled: Promise.resolve() }));
  const value = new AuthenticationHttp({ origin: "https://controller.test", admission: directAdmission, limits, assertAvailable,
    runtime: { browser, browserReleaseHeaders: () => new Headers(), browserReleaseCommitted: () => false, discardBrowserRelease: () => ({ result: Promise.resolve(), settled: Promise.resolve() }),
      finishBrowserRelease: () => ({ authenticated: false }), ...runtime } as never, status: () => ({ mode: "open", loginAvailable: true }), maxInFlight: 1 });
  return { value, browser };
}
describe("authentication request lifetime and socket peer", () => {
  it("leaves retired routes to the terminal router and refuses them with a cookie", async () => {
    const f = adapter();
    const retired = ["/api/runtime/tests", "/api/runtime/configuration", "/api/runtime/mutate", "/api/runtime/read", "/api/identity", "/api/knowledge", "/api/runtime/unknown"];
    for (const path of retired) {
      const request = incoming("127.0.0.1"); request.url = path;
      const response = outgoing();
      expect(await f.value.handle(request as never, response as never), path).toBe(false);
      expect(response.status, path).toBe(0);
      response.emit("finish");
    }
    // With a provider cookie every unknown route, the retired ones included, is the generic terminal
    // 401 for any method: no provider authentication, no application and no browser operation, so
    // the last legacy Knowledge cases (archive, restore, link_runtime) reach nothing on this route.
    const authenticateRequest = vi.fn();
    const value = new AuthenticationHttp({ origin: "https://controller.test", admission: directAdmission, limits,
      runtime: { authenticateRequest, browser: f.browser } as never,
      status: () => ({ mode: "better-auth", loginAvailable: true }) });
    for (const path of retired) for (const method of ["POST", "GET"]) {
      const request = incoming("127.0.0.1"); request.url = path; request.method = method;
      Object.assign(request.headers, { cookie: "__Secure-wtc.session_token=fixture" });
      const response = outgoing();
      expect(await value.handle(request as never, response as never), `${method} ${path}`).toBe(true);
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(response.body, `${method} ${path}`).toEqual({ code: "invalid_credential" });
      response.emit("finish");
    }
    expect(authenticateRequest).not.toHaveBeenCalled();
    expect(f.browser).not.toHaveBeenCalled();
  });
  it.each(["maintenance", "provider_configuration_restart_required"] as const)("reports unavailable guarded composition without calling the provider: %s", async code => {
    const f = adapter(() => { throw new AuthenticationProviderError(code, "private configuration detail"); }), response = outgoing();
    await f.value.handle(incoming("127.0.0.1") as never, response as never);
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: "database_unavailable" });
    expect(JSON.stringify(response.body)).not.toContain("private configuration detail");
    expect(f.browser).not.toHaveBeenCalled();
    response.emit("finish");
  });

  it.each([
    [new SecurityFenceError("security_fence_pending"), "1"],
    [new SecurityFenceError("security_fence_recovery_required"), undefined],
    [Object.assign(new Error("private storage detail"), { code: "SQLITE_CORRUPT" }), undefined],
  ])("reports storage out of use as an unavailable database, to be asked again only if waiting helps: %s", async (error, retryAfter) => {
    const f = adapter(() => { throw error; }), response = outgoing();
    await f.value.handle(incoming("127.0.0.1") as never, response as never);
    expect([response.status, response.body, response.headers.get("retry-after")]).toEqual([503, { code: "database_unavailable" }, retryAfter]);
    expect(f.browser).not.toHaveBeenCalled();
    response.emit("finish");
  });

  /**
   * G5: a POST whose provider work failed on the fence. The provider runtime passes a fence error through unchanged
   * (`safeError`), so the adapter receives exactly the diagnostics the fence attaches to its own failures.
   */
  const cause = new Error("private commit failure"), pending = "security_fence_pending";
  const uncertain = { phase: "commit", reason: "commit_unknown", commit: "unknown" } as const;
  const signOut = async (f: ReturnType<typeof adapter>, error?: unknown) => {
    if (error !== undefined) f.browser.mockImplementation(() => ({ result: Promise.reject(error), settled: Promise.resolve() }));
    const response = outgoing();
    await f.value.handle(incoming("127.0.0.1") as never, response as never);
    response.emit("finish");
    return { status: response.status, body: response.body, retryAfter: response.headers.get("retry-after"), headers: JSON.stringify([...response.headers]) };
  };
  it.each([
    ["the outcome of COMMIT is unknown", new SecurityFenceError(pending, undefined, uncertain, cause)],
    ["the transaction ended unobserved", new SecurityFenceError(pending, undefined, { ...uncertain, reason: "unobserved_end" }, cause)],
    ["COMMIT found no space and its outcome is unknown", new SecurityFenceSpaceError(undefined, uncertain, cause)],
    // The owner saw COMMIT succeed but could not read the checkpoint afterwards: `committed` stays false, only the diagnostic knows.
    ["COMMIT succeeded and only the diagnostic says so", new SecurityFenceError(pending, undefined, { phase: "confirm", reason: "unreadable", commit: "committed" }, cause)],
    ["a proxy hides the diagnostic of an unknown COMMIT", new Proxy(new SecurityFenceError(pending, undefined, uncertain, cause), { has: (target, key) => key !== "diagnostic" && key in target })],
    ["a proxied diagnostic calls an unknown COMMIT rolled back", Object.defineProperty(new SecurityFenceError(pending, undefined, uncertain, cause), "diagnostic", {
      value: new Proxy({ ...uncertain }, { getOwnPropertyDescriptor: () => ({ value: "not_committed", configurable: true, enumerable: true, writable: true }) }),
    })],
  ])("never offers a mutation for a retry when it may have committed: %s", async (_case, error) => {
    const f = adapter(), answer = await signOut(f, error);
    expect(error.committed).toBe(false);
    expect(f.browser).toHaveBeenCalledOnce();
    expect([answer.status, answer.body, answer.retryAfter]).toEqual([503, { code: "database_unavailable" }, undefined]);
    expect(answer.headers).not.toMatch(/private|commit|unobserved/);
  });
  it.each([
    ["the witness could not be announced, so nothing ran", new SecurityFenceError(pending, undefined, { phase: "announce", reason: "publication", commit: "not_committed" }, cause)],
    ["there was no space to prepare the witness", new SecurityFenceSpaceError(undefined, { phase: "prepare", reason: "publication", commit: "not_committed" }, cause)],
    ["the rollback was proved and only its witness failed", new SecurityFenceError(pending, undefined, { phase: "confirm", reason: "publication", commit: "not_committed", republished: true }, cause)],
  ])("still offers a retry of a mutation that certainly did not commit: %s", async (_case, error) => {
    const answer = await signOut(adapter(), error);
    expect([answer.status, answer.body, answer.retryAfter]).toEqual([503, { code: "database_unavailable" }, "1"]);
  });
  it("answers the attempt after an uncertain one as a refused admission: the provider is not asked again", async () => {
    let latched = false;
    const f = adapter(() => { if (latched) throw new SecurityFenceError(pending); });
    const first = await signOut(f, new SecurityFenceError(pending, undefined, uncertain, cause));
    latched = true;
    const second = await signOut(f);
    expect(f.browser).toHaveBeenCalledOnce();
    // This request never ran, so waiting and asking again is safe for it whatever happened to the first.
    expect([second.status, second.body, second.retryAfter]).toEqual([503, { code: "database_unavailable" }, "1"]);
    expect([first.status, first.body, first.retryAfter]).toEqual([503, { code: "database_unavailable" }, undefined]);
  });
  it("keeps the answers of a provider that proves its commit or reports its own uncertainty", async () => {
    const proven = await signOut(adapter(), new SecurityFenceError(pending, true, { phase: "confirm", reason: "publication", commit: "committed", republished: true }, cause));
    expect([proven.status, proven.body, proven.retryAfter]).toEqual([500, { code: "committed_notification_failed", committed: true }, undefined]);
    const receipt = await signOut(adapter(), new AuthenticationProviderError("outcome_committed", "private detail", true));
    // Neither answer invites a repeat: the change committed, or may have.
    expect([receipt.status, receipt.body, receipt.retryAfter]).toEqual([503, { code: "completion_unconfirmed", committed: true }, undefined]);
    const unconfirmed = await signOut(adapter(), new AuthenticationProviderError("outcome_unconfirmed", "private detail"));
    expect([unconfirmed.status, unconfirmed.body, unconfirmed.retryAfter]).toEqual([503, { code: "completion_unconfirmed" }, undefined]);
  });
  it.each([
    ["committed", true, { code: "completion_unconfirmed", committed: true }, undefined],
    ["did not commit", false, { code: "database_unavailable" }, "1"],
  ] as const)("answers a fence that refuses the release by what the release says of its change: it %s", async (_case, committed, body, retryAfter) => {
    // The release phase meets the latch as an ordinary refusal, without a diagnostic of its own.
    const finishBrowserRelease = vi.fn(() => { throw new SecurityFenceError(pending); });
    const answer = await signOut(adapter(undefined, { browserReleaseCommitted: () => committed, finishBrowserRelease }));
    expect(finishBrowserRelease).toHaveBeenCalledOnce();
    expect([answer.status, answer.body, answer.retryAfter]).toEqual([503, body, retryAfter]);
  });
  it.each([
    ["capacity", 503, "database_busy", "1"],
    ["provider_unavailable", 503, "database_unavailable", "1"],
    ["rate_limited", 429, "rate_limited", "60"],
  ] as const)("keeps the wait of a refusal that proves nothing ran: %s", async (code, status, answered, retryAfter) => {
    const answer = await signOut(adapter(), new AuthenticationProviderError(code, "private detail"));
    expect([answer.status, answer.body, answer.retryAfter]).toEqual([status, { code: answered }, retryAfter]);
  });
  it.each<[string, PropertyDescriptor]>([
    ["an unlisted commit state", { value: { ...uncertain, commit: "private state" } }],
    ["no object", { value: "private state" }],
    ["a throwing accessor", { get: () => { throw new Error("private state"); } }],
  ])("answers a malformed diagnostic without a retry, a detail or a crash: %s", async (_case, diagnostic) => {
    const error = Object.defineProperty(new SecurityFenceError(pending, undefined, undefined, cause), "diagnostic", { configurable: true, ...diagnostic });
    const answer = await signOut(adapter(), error);
    expect([answer.status, answer.body, answer.retryAfter]).toEqual([503, { code: "database_unavailable" }, undefined]);
    expect(answer.headers).not.toContain("private");
  });

  it("closes a partially sent response without attempting a replacement error write", async () => {
    const f = adapter(), response = Object.assign(outgoing(), { headersSent: false, destroy: vi.fn() });
    response.destroy.mockImplementation(() => { response.destroyed = true; response.emit("close"); });
    const writes = vi.spyOn(response, "writeHead").mockImplementation(() => {
      response.headersSent = true;
      throw new Error("fixture partial response");
    });
    await expect(f.value.handle(incoming("127.0.0.1") as never, response as never)).resolves.toBe(true);
    expect(writes).toHaveBeenCalledTimes(1);
    expect(response.destroy).toHaveBeenCalledOnce();
  });

  it.each([undefined, "not-an-address"])("fails closed without a valid socket peer: %s", async peer => {
    const f = adapter(), response = outgoing();
    await f.value.handle(incoming(peer) as never, response as never);
    expect(response.status).toBe(503); expect(response.headers.get("retry-after")).toBe("1"); expect(f.browser).not.toHaveBeenCalled();
    response.emit("finish");
  });
  it("holds capacity until both provider completion and external response completion", async () => {
    const f = adapter(), response = outgoing();
    await f.value.handle(incoming("::ffff:127.0.0.1") as never, response as never);
    expect(response.status).toBe(200);
    expect(f.browser.mock.calls[0]?.[1].headers.get("x-worktree-control-client-ip")).toBe("127.0.0.1");
    const refused = outgoing();
    await f.value.handle(incoming("127.0.0.1") as never, refused as never);
    expect(refused.status).toBe(503); expect(f.browser).toHaveBeenCalledOnce();
    response.emit("finish");
    const next = outgoing(); await f.value.handle(incoming("127.0.0.1") as never, next as never);
    expect(next.status).toBe(200); expect(f.browser).toHaveBeenCalledTimes(2); next.emit("finish");
  });
});

describe("strict JSON", () => {
  const ceiling = { maxDepth: 3, maxFields: 4 };
  it("returns ordinary JSON", () => { expect(parseStrictJson(' {"a": [1, {"b": "\\"}"}], "c": null} ', ceiling)).toEqual({ a: [1, { b: '"}' }], c: null }); });
  it.each([
    '{"a":1,"a":2}', '{"a":1,"\\u0061":2}', '{"x":{"a":1,"a":2}}', '[{"a":1,"a":2}]', "[[[[1]]]]", '{"a":1,"b":2,"c":3,"d":4,"e":5}', "", "{", "nope",
  ])("refuses %s", text => { expect(() => parseStrictJson(text, ceiling)).toThrow(BoundaryError); });
  it("allows the same key in different objects", () => { expect(parseStrictJson('[{"a":1},{"a":2}]', ceiling)).toEqual([{ a: 1 }, { a: 2 }]); });
});

describe("bounded body", () => {
  const body = (chunks: Buffer[], headers: Record<string, string> = {}) => Object.assign(Readable.from(chunks), { headers }) as never;
  const read = (request: never, limit = 8) => readBoundedBody(request, { limit, timeoutMs: 1000, signal: new AbortController().signal });
  it("returns exactly the limit and refuses one more byte, whatever Content-Length claims", async () => {
    await expect(read(body([Buffer.from("12345678")]))).resolves.toBe("12345678");
    await expect(read(body([Buffer.from("1234"), Buffer.from("56789")]))).rejects.toMatchObject({ status: 413 });
    await expect(read(body([Buffer.from("123456789")], { "content-length": "1" }))).rejects.toMatchObject({ status: 413 });
    await expect(read(body([], { "content-length": "9" }))).rejects.toMatchObject({ status: 413 });
  });
  it("decodes a character split across chunks and refuses invalid UTF-8", async () => {
    const word = Buffer.from("ż");
    await expect(read(body([word.subarray(0, 1), word.subarray(1)]))).resolves.toBe("ż");
    await expect(read(body([word.subarray(0, 1)]))).rejects.toMatchObject({ status: 400 });
  });
  it("refuses any Content-Encoding, and a byte-order mark never reaches JSON", async () => {
    await expect((async () => read(body([], { "content-encoding": "identity" })))()).rejects.toMatchObject({ status: 400 });
    expect(() => parseStrictJson("\uFEFF{}", { maxDepth: 1, maxFields: 1 })).toThrow(BoundaryError);
  });
  it("ends on cancellation and removes its listeners", async () => {
    const request = Object.assign(new Readable({ read() {} }), { headers: {} }) as unknown as never, abort = new AbortController();
    const pending = readBoundedBody(request, { limit: 8, timeoutMs: 1000, signal: abort.signal });
    abort.abort();
    await expect(pending).rejects.toBeInstanceOf(BoundaryError);
    expect((request as unknown as Readable).listenerCount("data")).toBe(0);
  });
});

describe("cookie operation matrix", () => {
  const S = "__Secure-wtc.session_token", T = "__Secure-wtc.two_factor", P = "__Secure-wtc.passkey_challenge";
  it("reads exactly the managed cookies and ignores unrelated ones", () => {
    expect([...requestCookies(`theme=dark; ${S}=a; __Secure-wtc.trust_device=x; ${P}=b`)]).toEqual([[S, "a"], [P, "b"]]);
  });
  it.each([`${S}=a; ${S}=b`, `${T}=a; ${T}=a`, `wtc.session_token=a`, `__secure-wtc.two_factor=a`, `__SECURE-WTC.PASSKEY_CHALLENGE=a`])("refuses %s", header => {
    expect(() => requestCookies(header)).toThrow(BoundaryError);
  });
  it("gives every operation an explicit row and forwards T or P only where they are used", () => {
    expect(COOKIE_POLICY["sign-in"].forward).toEqual([]);
    expect(COOKIE_POLICY["passkey-authenticate-options"].forward).toEqual([]);
    expect(COOKIE_POLICY["passkey-authentication"].forward).toEqual([P]);
    expect(COOKIE_POLICY["totp-enable"].live).toEqual([]);
    expect(COOKIE_POLICY["passkey-confirmation"].live).toEqual([]);
    expect(COOKIE_POLICY["sign-out"].live).toEqual([]);
  });
  const live = (name: string, attributes = "Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=300") => new Headers({ "set-cookie": `${name}=value; ${attributes}` });
  it("accepts only the live names an operation allows, and trust-device only as a deletion", () => {
    expect(approvedAuthenticationCookies(live(T), [T])).toHaveLength(1);
    expect(() => approvedAuthenticationCookies(live(T), [S])).toThrow("provider_failed");
    expect(() => approvedAuthenticationCookies(live("__Secure-wtc.trust_device"), [S, T, P])).toThrow("provider_failed");
    expect(approvedAuthenticationCookies(new Headers({ "set-cookie": "__Secure-wtc.trust_device=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0" }), [])).toHaveLength(1);
  });
  it("refuses a lifetime beyond the approved one", () => {
    expect(() => approvedAuthenticationCookies(live(P, "Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=3601"), [P])).toThrow("provider_failed");
    expect(() => approvedAuthenticationCookies(live(S, "Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=28801"))).toThrow("provider_failed");
  });
});

describe("transport limits", () => {
  it.each([undefined, {}, { ...limits, passwordBodyBytes: 0 }, { ...limits, json: { maxDepth: 1 } }, { ...limits, reservedCompletionSlots: 8 }, { ...limits, reservedCompletionSlots: -1 }])("has no defaults for %j", value => {
    expect(() => validateTransportLimits(value as never, 8)).toThrow("Invalid authentication transport limits.");
  });
  it("freezes explicit limits", () => { expect(Object.isFrozen(validateTransportLimits(limits, 8).json)).toBe(true); });
});
