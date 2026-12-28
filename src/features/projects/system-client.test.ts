import { afterEach, describe, expect, it, vi } from "vitest";

import { type OperationCredential, OperationError } from "@/features/operations/operation-client";
import { isKeyedSystemMutation, isSystemMutationId, systemOperation } from "./project-reads-client";

// The system operations (D3-8a) on `/api/operations/<id>`: keys, single sending and the checked answer.
const INSTALLATION_TOKEN = `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}`;
const installation: OperationCredential = { kind: "installation", token: INSTALLATION_TOKEN };
const WORKTREE = "/fixture/web";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
const refusal = (category: string, status: number, reason: string, retry = "none", effect: string | null = null) =>
  json(status, { error: { category, status, reason, retry, effect } });
function stub(answer: () => Response) {
  const fetch = vi.fn((_path: string, _init: RequestInit) => Promise.resolve(answer()));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const sent = (fetch: ReturnType<typeof stub>) => {
  const [path, init] = fetch.mock.calls[0]!;
  return { path, key: new Headers(init.headers).get("idempotency-key"), body: JSON.parse(String(init.body)) as unknown };
};
const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(OperationError);
  return error as OperationError;
};
afterEach(() => vi.unstubAllGlobals());

const snapshot = (worktreePath: string) => ({
  worktreePath, status: "unmeasured", measuredAt: null, totalBytes: null, nextBytes: null, nextCacheBytes: null, nodeModulesBytes: null, otherBytes: null, scanFailed: false,
});
const stored = (registrationId: string, ...paths: string[]) => ({
  registrationId, snapshots: paths.map(snapshot), ...(paths.length === 1 ? { detail: { worktreePath: paths[0], history: [], topDirectories: [] } } : {}),
});

describe("system mutations", () => {
  it("keys the four retained writes and not the absolute server limit", () => {
    for (const operation of ["storage.refresh", "storage.cache_delete", "godot_web.configure", "godot_web.rebuild"] as const) {
      expect(isSystemMutationId(operation)).toBe(true);
      expect(isKeyedSystemMutation(operation)).toBe(true);
    }
    expect(isKeyedSystemMutation("capacity.set")).toBe(false);
    for (const name of ["storage.read", "diagnostics.mcp", "__proto__", null]) expect(isSystemMutationId(name)).toBe(false);
  });
});

describe("systemOperation", () => {
  it("sends a retained write once with its key", async () => {
    const fetch = stub(() => json(200, { registrationId: "web", worktreePath: WORKTREE, cache: "next", removed: true }));
    const input = { registrationId: "web", worktreePath: WORKTREE, cache: "next", expectedMappingVersion: 3 };
    expect(await systemOperation(installation, "storage.cache_delete", input, { idempotencyKey: "k1" })).toMatchObject({ removed: true });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sent(fetch)).toEqual({ path: "/api/operations/storage.cache_delete", key: "k1", body: input });
  });

  it("refuses a key on a read or the server limit, and an input outside the contract, without a request", async () => {
    const fetch = stub(() => json(200, {}));
    expect((await failureOf(systemOperation(installation, "capacity.set", { enabled: true, limit: 2 }, { idempotencyKey: "k1" }))).reason).toBe("invalid_idempotency_key");
    expect((await failureOf(systemOperation(installation, "storage.read", { registrationId: "web" }, { idempotencyKey: "k1" }))).reason).toBe("invalid_idempotency_key");
    expect((await failureOf(systemOperation(installation, "capacity.set", { enabled: true, limit: 65 }))).reason).toBe("invalid_input");
    expect((await failureOf(systemOperation(installation, "directory.browse", { path: "relative" }))).reason).toBe("invalid_input");
    expect((await failureOf(systemOperation(installation, "events.subscribe" as never, {}))).reason).toBe("unknown_operation");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses an answer about anything but what was asked", async () => {
    const logs = { registrationId: "web", lines: ["one", "two"], truncated: false };
    const reads = [
      ["storage.read", { registrationId: "web", worktreePaths: [WORKTREE] }, stored("other", WORKTREE)],
      ["storage.read", { registrationId: "web", worktreePaths: [WORKTREE] }, stored("web", "/fixture/other")],
      ["storage.read", { registrationId: "web", worktreePaths: [WORKTREE, "/fixture/b"] }, stored("web", WORKTREE, "/fixture/c")],
      ["runtime_logs.read", { registrationId: "web", limit: 1 }, logs],
    ] as const;
    for (const [operation, input, answer] of reads) {
      stub(() => json(200, answer));
      expect((await failureOf(systemOperation(installation, operation, input))).reason).toBe("mismatched_response");
    }
    stub(() => json(200, stored("web", WORKTREE)));
    expect((await systemOperation(installation, "storage.read", { registrationId: "web", worktreePaths: [WORKTREE] })).detail?.worktreePath).toBe(WORKTREE);
  });

  it("reports a sent write whose answer cannot be trusted as an unknown effect, and never repeats it", async () => {
    const config = { exporter: { kind: "preset", preset: "Web" } };
    for (const [operation, input, answer, reason, options] of [
      ["storage.refresh", { registrationId: "web", worktreePath: WORKTREE }, { registrationId: "web", worktreePath: "/fixture/other", outcome: "queued" }, "mismatched_response", { idempotencyKey: "k1" }],
      ["godot_web.configure", { registrationId: "web", config }, { registrationId: "web", configured: false }, "mismatched_response", { idempotencyKey: "k1" }],
      ["godot_web.rebuild", { registrationId: "web" }, { registrationId: "web" }, "malformed_response", { idempotencyKey: "k1" }],
      ["capacity.set", { enabled: true, limit: 2 }, { enabled: true, limit: 3, used: 0, available: 3 }, "mismatched_response", {}],
    ] as const) {
      const fetch = stub(() => json(200, answer));
      expect(await failureOf(systemOperation(installation, operation, input, options))).toMatchObject({ reason, effect: "unknown" });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("delivers a refusal with its reason, and refuses an answer with a field outside the contract", async () => {
    stub(() => refusal("conflict", 409, "server_active", "none", "not_started"));
    expect(await failureOf(systemOperation(installation, "storage.cache_delete", { registrationId: "web", worktreePath: WORKTREE, cache: "next" }, { idempotencyKey: "k1" })))
      .toMatchObject({ status: 409, reason: "server_active", effect: "not_started" });
    stub(() => refusal("forbidden", 403, "permission_denied"));
    expect(await failureOf(systemOperation(installation, "diagnostics.mcp", {}))).toMatchObject({ status: 403, effect: null });
    stub(() => json(200, { enabled: true, limit: 2, used: 1, available: 1, holders: [], sessionId: "leak" }));
    expect((await failureOf(systemOperation(installation, "capacity.read", {}))).reason).toBe("malformed_response");
  });
});
