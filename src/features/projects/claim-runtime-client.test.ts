import { afterEach, describe, expect, it, vi } from "vitest";

import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { claimOperation, isClaimOperationId, isRuntimeMutationId, runtimeMetrics, runtimeOperation } from "./project-reads-client";

const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const installation: OperationCredential = { kind: "installation", token: INSTALLATION_TOKEN };
const CLAIM = "0a1b2c3d-0000-4000-8000-000000000001";
const OTHER_CLAIM = "0a1b2c3d-0000-4000-8000-000000000002";
const EXPIRES = "2026-12-22T10:00:00.000Z";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const refusal = (category: string, status: number, reason: string, retry = "none", effect: string | null = null) =>
  json(status, { error: { category, status, reason, retry, effect } });

function stub(handler: (body: Record<string, unknown>, init: RequestInit, index: number) => Response) {
  let index = 0;
  const fetch = vi.fn((_path: string, init: RequestInit) => Promise.resolve(handler(JSON.parse(String(init.body)) as Record<string, unknown>, init, index++)));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const sent = (fetch: ReturnType<typeof stub>, index = 0) => {
  const [path, init] = fetch.mock.calls[index]!;
  return { path, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) as unknown };
};
const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
};
afterEach(() => vi.unstubAllGlobals());

const receipt = (action: string, patch: Record<string, unknown> = {}) => ({
  registrationId: "r1", action, outcome: "completed", error: null,
  runtime: { phase: "running", worktreePath: "/wt/a", startedAt: EXPIRES }, occupiesCapacity: true,
  capacity: { enabled: false, limit: null, used: 1, available: null }, ...patch,
});
const sample = { status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [] };

describe("claim and runtime operation names", () => {
  it("knows the four claim operations and the five runtime mutations only", () => {
    for (const name of ["claim.acquire", "claim.renew", "claim.release", "claim.force_release"]) expect(isClaimOperationId(name)).toBe(true);
    for (const name of ["runtime.start", "runtime.restart", "runtime.stop", "runtime.switch", "runtime.force_stop"]) expect(isRuntimeMutationId(name)).toBe(true);
    for (const name of ["runtime.metrics", "claim.list", "toString", "__proto__", 1, null]) {
      expect(isClaimOperationId(name)).toBe(false);
      expect(isRuntimeMutationId(name)).toBe(false);
    }
  });
});

describe("claimOperation", () => {
  it("never sends a session-bound claim operation without the tab's coordination handle", async () => {
    const fetch = stub(() => json(200, {}));
    for (const [operation, input] of [
      ["claim.acquire", { registrationId: "r1", worktreePath: "/wt/a" }],
      ["claim.renew", { registrationId: "r1", claimId: CLAIM }],
      ["claim.release", { registrationId: "r1", claimId: CLAIM }],
    ] as const) {
      const error = await failureOf(claimOperation(installation, operation, input, { idempotencyKey: "k1" }));
      expect(error.reason).toBe("coordination_required");
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("sends a forced release unbound, once, with its key in the header and the body as given", async () => {
    const fetch = stub(() => json(200, { registrationId: "r1", claimId: OTHER_CLAIM, released: true }));
    const result = await claimOperation(installation, "claim.force_release", { registrationId: "r1", claimId: OTHER_CLAIM }, { idempotencyKey: "force-1" });
    expect(result).toEqual({ registrationId: "r1", claimId: OTHER_CLAIM, released: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    const call = sent(fetch);
    expect(call.path).toBe("/api/operations/claim.force_release");
    expect(call.headers.get("idempotency-key")).toBe("force-1");
    expect(call.headers.get("coordination-session")).toBeNull();
    expect(call.body).toEqual({ registrationId: "r1", claimId: OTHER_CLAIM });
  });

  it("delivers a success that disagrees with the request as an unknown effect after one request", async () => {
    const fetch = stub(() => json(200, { registrationId: "r1", claimId: CLAIM, released: true }));
    const error = await failureOf(claimOperation(installation, "claim.force_release", { registrationId: "r1", claimId: OTHER_CLAIM }, { idempotencyKey: "force-1" }));
    expect(error.reason).toBe("mismatched_response");
    expect(error.effect).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("delivers a malformed success as an unknown effect", async () => {
    stub(() => json(200, { registrationId: "r1", claimId: OTHER_CLAIM, released: true, owner: "x" }));
    const error = await failureOf(claimOperation(installation, "claim.force_release", { registrationId: "r1", claimId: OTHER_CLAIM }));
    expect(error.reason).toBe("malformed_response");
    expect(error.effect).toBe("unknown");
  });

  it("keeps a released refusal and never repeats the request", async () => {
    const fetch = stub(() => refusal("conflict", 409, "resource_changed"));
    const error = await failureOf(claimOperation(installation, "claim.force_release", { registrationId: "r1", claimId: OTHER_CLAIM }, { idempotencyKey: "force-1" }));
    expect(error.status).toBe(409);
    expect(error.reason).toBe("resource_changed");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses an input outside the contract, an unknown operation or a bad key without a request", async () => {
    const fetch = stub(() => json(200, {}));
    expect((await failureOf(claimOperation(installation, "claim.force_release", { registrationId: "r1" }))).reason).toBe("invalid_input");
    expect((await failureOf(claimOperation(installation, "claim.force_release", { registrationId: "r1", claimId: "nope" }))).reason).toBe("invalid_input");
    expect((await failureOf(claimOperation(installation, "claim.force_release", { registrationId: "r1", claimId: OTHER_CLAIM, idempotencyKey: "k" }))).reason).toBe("invalid_input");
    expect((await failureOf(claimOperation(installation, "claim.nope" as never, {}))).reason).toBe("unknown_operation");
    expect((await failureOf(claimOperation(installation, "claim.force_release", { registrationId: "r1", claimId: OTHER_CLAIM }, { idempotencyKey: "has space" }))).reason).toBe("invalid_idempotency_key");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("runtimeOperation", () => {
  it("sends the mutation once to its own operation with its key and delivers the checked receipt", async () => {
    const fetch = stub(() => json(200, receipt("start")));
    const result = await runtimeOperation(installation, "runtime.start", { registrationId: "r1", worktreePath: "/wt/a", expectedMappingVersion: 3 }, { idempotencyKey: "start-1" });
    expect(result).toMatchObject({ registrationId: "r1", action: "start", outcome: "completed", runtime: { phase: "running" } });
    expect(fetch).toHaveBeenCalledTimes(1);
    const call = sent(fetch);
    expect(call.path).toBe("/api/operations/runtime.start");
    expect(call.headers.get("idempotency-key")).toBe("start-1");
    expect(call.body).toEqual({ registrationId: "r1", worktreePath: "/wt/a", expectedMappingVersion: 3 });
  });

  it("delivers a failed receipt as a result, for the caller to explain", async () => {
    stub(() => json(200, receipt("stop", { outcome: "failed", error: { code: "cleanup_unconfirmed" } })));
    const result = await runtimeOperation(installation, "runtime.stop", { registrationId: "r1" }, { idempotencyKey: "stop-1" });
    expect(result.outcome).toBe("failed");
    expect(result.error).toEqual({ code: "cleanup_unconfirmed" });
  });

  it("refuses a receipt of another action as malformed and of another registration as mismatched, both with an unknown effect", async () => {
    // A receipt must name the operation's own action: any other action is structurally malformed.
    stub(() => json(200, receipt("restart")));
    const wrongAction = await failureOf(runtimeOperation(installation, "runtime.stop", { registrationId: "r1" }));
    expect(wrongAction.reason).toBe("malformed_response");
    expect(wrongAction.effect).toBe("unknown");
    // A well-formed receipt of the right action for another registration is a mismatch with the request.
    stub(() => json(200, receipt("stop", { registrationId: "r2" })));
    const wrongRegistration = await failureOf(runtimeOperation(installation, "runtime.stop", { registrationId: "r1" }));
    expect(wrongRegistration.reason).toBe("mismatched_response");
    expect(wrongRegistration.effect).toBe("unknown");
  });

  it("requires a worktree for start and switch, and sends nothing for an invalid input", async () => {
    const fetch = stub(() => json(200, receipt("start")));
    expect((await failureOf(runtimeOperation(installation, "runtime.start", { registrationId: "r1" }))).reason).toBe("invalid_input");
    expect((await failureOf(runtimeOperation(installation, "runtime.switch", { registrationId: "r1", worktreePath: "relative" }))).reason).toBe("invalid_input");
    expect((await failureOf(runtimeOperation(installation, "runtime.metrics" as never, {}))).reason).toBe("unknown_operation");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("never repeats a request whose answer was lost", async () => {
    const fetch = vi.fn(() => Promise.reject(new Error("network")));
    vi.stubGlobal("fetch", fetch);
    const error = await failureOf(runtimeOperation(installation, "runtime.restart", { registrationId: "r1" }, { idempotencyKey: "restart-1" }));
    expect(error.effect).toBe("unknown");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("runtimeMetrics", () => {
  it("follows every page by the cursor it was given and joins the items", async () => {
    const fetch = stub((body, _init, index) => {
      if (index === 0) {
        expect(body).toEqual({ limit: 100 });
        return json(200, { items: [{ registrationId: "r1", resources: sample }], nextCursor: "c1" });
      }
      expect(body).toEqual({ limit: 100, cursor: "c1" });
      return json(200, { items: [{ registrationId: "r2", resources: sample }], nextCursor: null });
    });
    const items = await runtimeMetrics(installation);
    expect(items.map(item => item.registrationId)).toEqual(["r1", "r2"]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(sent(fetch).path).toBe("/api/operations/runtime.metrics");
  });

  it("halves a page the transport refuses as too large, at the same cursor", async () => {
    const fetch = stub((body, _init, index) => {
      if (index === 0) return refusal("payload_too_large", 413, "response_too_large");
      expect(body).toEqual({ limit: 50 });
      return json(200, { items: [], nextCursor: null });
    });
    expect(await runtimeMetrics(installation)).toEqual([]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("accepts a full page of 100 registrations with 120-point histories, above the 256 KiB default and within 1 MiB", async () => {
    const history = Array.from({ length: 120 }, (_, point) => ({ sampledAt: EXPIRES, rssBytes: 1_000_000 + point }));
    const full = { ...sample, status: "available", currentRssBytes: 1, peakRssBytes: 2, cpuPercent: 1, processCount: 1, sampledAt: EXPIRES, sampleAgeSeconds: 1, warningThresholdBytes: 3, history };
    const items = Array.from({ length: 100 }, (_, index) => ({ registrationId: `r${index}`, resources: full }));
    const text = JSON.stringify({ items, nextCursor: null });
    expect(new TextEncoder().encode(text).byteLength).toBeGreaterThan(256 * 1024);
    expect(new TextEncoder().encode(text).byteLength).toBeLessThan(1024 * 1024);
    const fetch = stub(() => new Response(text, { status: 200, headers: { "Content-Type": "application/json" } }));
    expect(await runtimeMetrics(installation)).toHaveLength(100);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("still refuses a metrics answer above 1 MiB, and keeps the 256 KiB bound of every other operation", async () => {
    stub(() => new Response(`{"items":[],"nextCursor":null,"pad":"${"x".repeat(1024 * 1024)}"}`, { status: 200, headers: { "Content-Type": "application/json" } }));
    expect((await failureOf(runtimeMetrics(installation))).reason).toBe("malformed_response");
    const big = `{"registrationId":"r1","pad":"${"x".repeat(300 * 1024)}"}`;
    stub(() => new Response(big, { status: 200, headers: { "Content-Type": "application/json" } }));
    const error = await failureOf(runtimeOperation(installation, "runtime.restart", { registrationId: "r1" }, { idempotencyKey: "restart-big" }));
    expect(error.effect).toBe("unknown");
  });

  it("refuses a repeated registration or a repeated cursor", async () => {
    stub((_body, _init, index) => json(200, { items: [{ registrationId: "r1", resources: sample }], nextCursor: index === 0 ? "c1" : null }));
    expect((await failureOf(runtimeMetrics(installation))).reason).toBe("malformed_response");
    stub((_body, _init, index) => json(200, { items: [{ registrationId: `r${index}`, resources: sample }], nextCursor: "same" }));
    expect((await failureOf(runtimeMetrics(installation))).reason).toBe("malformed_response");
  });
});
