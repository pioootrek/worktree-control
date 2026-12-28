import { afterEach, describe, expect, it, vi } from "vitest";

import { installationCredential, OperationError, post, prepare, sentWriteFailure, type OperationCredential } from "./operation-client";

const TOKEN = `wsi_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`;
const SESSION: OperationCredential = { kind: "session" };

const answers = (status: number, body: unknown) => {
  const fetch = vi.fn(async (_path: string, _init: RequestInit) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
};
const released = (category: string, status: number, retry: string, effect: string | null) => ({ error: { category, status, reason: "a_reason", retry, effect } });
const failure = (promise: Promise<unknown>): Promise<unknown> => promise.then(() => { throw new Error("expected a failure"); }, (error: unknown) => error);
afterEach(() => vi.unstubAllGlobals());

describe("installationCredential", () => {
  it("takes only an exact installation token", () => {
    expect(installationCredential(TOKEN)).toEqual({ kind: "installation", token: TOKEN });
  });

  it.each([
    ["a pairing token", "ui-fixture-token"],
    ["the marker of open mode in earlier versions", "open-mode"],
    ["an agent token", TOKEN.replace("wsi_", "wts_")],
    ["a short installation token", "wsi_fixture-installation"],
    ["an overlong installation token", `${TOKEN}0`],
    ["upper-case hex", TOKEN.toUpperCase().replace("WSI_", "wsi_")],
    ["surrounding space", ` ${TOKEN}`],
    ["a second header", `${TOKEN.slice(0, -14)}\r\nX-Other: 12`],
    ["an empty value", ""],
  ])("refuses %s", (_label, token) => {
    expect(installationCredential(token)).toBeNull();
  });
});

describe("post", () => {
  it.each([
    ["the cookie alone for an account", SESSION, "same-origin", null],
    ["nothing in open mode", { kind: "open" }, "omit", null],
    ["the bearer alone for the installation", { kind: "installation", token: TOKEN }, "omit", `Bearer ${TOKEN}`],
  ] as const)("sends %s", async (_label, credential, credentials, authorization) => {
    const fetch = answers(200, {});
    await post(prepare(credential), "session.describe", {}, undefined);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/operations/session.describe");
    expect(init).toMatchObject({ method: "POST", mode: "same-origin", redirect: "error", cache: "no-store", credentials });
    expect(new Headers(init.headers).get("authorization")).toBe(authorization);
  });

  it("believes a refusal only when the controller can release it", async () => {
    const cases: [number, unknown, boolean][] = [
      [403, released("forbidden", 403, "none", "not_started"), true],
      [401, released("unauthenticated", 401, "reauthenticate", "committed"), true],
      [409, released("outcome_unknown", 409, "inspect_first", "unknown"), true],
      // After the effect no retry is safe, nothing is busy, and an unknown effect has a category of its own.
      [401, released("unauthenticated", 401, "retry", "committed"), false],
      [503, released("busy", 503, "none", "committed"), false],
      [401, released("unauthenticated", 401, "inspect_first", "unknown"), false],
      [409, released("outcome_unknown", 409, "retry", "unknown"), false],
      [500, released("internal", 500, "none", "cleanup_unconfirmed"), false],
      // The answer's status is the category's own.
      [403, released("unauthenticated", 401, "reauthenticate", null), false],
    ];
    for (const [status, body, believed] of cases) {
      answers(status, body);
      const error = await failure(post(prepare(SESSION), "account.disable", {}, undefined, { mutation: true }));
      expect(error, JSON.stringify(body)).toBeInstanceOf(OperationError);
      expect(error, JSON.stringify(body)).toMatchObject({ status, reason: believed ? "a_reason" : "malformed_error" });
    }
    // A read changes nothing, so an effect in its refusal is not released either.
    answers(403, released("forbidden", 403, "none", "not_started"));
    expect(await failure(post(prepare(SESSION), "account.list", {}, undefined))).toMatchObject({ status: 403, reason: "malformed_error", effect: null });
  });
});

it("says of a sent write nobody classified that its effect is unknown and a retry is not safe", () => {
  for (const error of [new OperationError(0, "transport_failed"), new OperationError(503, "malformed_error", "unavailable", "retry")]) {
    expect(sentWriteFailure(error)).toMatchObject({ status: error.status, reason: error.reason, effect: "unknown", retry: "inspect_first" });
  }
  const refused = new OperationError(403, "permission_denied", "forbidden", "none", "not_started");
  expect(sentWriteFailure(refused)).toBe(refused);
});
