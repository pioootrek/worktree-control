// test-tier: heavy (network listeners)
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOperationsHttp, type OperationsHttpRuntime } from "./operations-http";
import { createOperationsMcp } from "./operations-mcp";
import { McpClaimRenewals } from "./mcp-claim-renewals";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

const now = Date.parse("2026-12-22T13:00:00Z");
const input = { registrationId: "reg", worktreePath: "/checkout" };
const held = { ...input, claimId: "11111111-2222-4333-8444-555555555555", expiresAt: new Date(now + 1_800_000).toISOString() };
const mutationIds = ["claim.acquire", "claim.release", "claim.renew", "claim.force_release", "runtime.start", "runtime.switch",
  "runtime.stop", "runtime.restart", "runtime.force_stop"];
type Release = { idempotencyKey?: string; deadline: number; stage?(value: object): Promise<void>; commit(value: object): void };

/** A real listener and SDK, with a stub runner recording which delivery each adapter selects. */
async function listener(surface: "api" | "unix" | "mcp" | "worker") {
  const calls: { id: string; input: unknown; key?: string; deadline: number }[] = [];
  const context = {};
  const lease = { sessionId: "bound", generation: 1, activity: vi.fn(async () => {}), release: vi.fn() };
  const runtime = {
    supported: true, eligible: () => true, runtime: { now: () => now },
    mint: async (_listener: string, _credentials: unknown, _session: unknown, _options: unknown, presentation?: unknown) =>
      ({ ok: true, context, ...(presentation ? { coordination: lease } : {}) }),
    largeRequestCredentials: () => ({ ok: true }),
    registry: {
      idsOn: () => [...mutationIds, "runtime.metrics", "session.describe"],
      get: (id: string) => ({ id, kind: mutationIds.includes(id) ? "mutation" : "read", parse: (raw: unknown) => raw }),
    },
    runner: {
      readRelease: async ({ id }: { id: string }, _context: unknown, _raw: unknown, options: Release) => {
        options.commit(id === "session.describe" ? { fullAuthority: true } : { items: [], nextCursor: null });
        return { status: "committed" };
      },
      mutationRelease: async ({ id }: { id: string }, _context: unknown, raw: unknown, options: Release) => {
        calls.push({ id, input: raw, key: options.idempotencyKey, deadline: options.deadline });
        const value = id === "claim.acquire" ? held : { registrationId: "reg" };
        await options.stage?.(value);
        options.commit(value);
        return { status: "committed" };
      },
    },
  } as unknown as OperationsHttpRuntime;
  const adapter = surface === "mcp" ? createOperationsMcp({ runtime }) : createOperationsHttp({ runtime, listener: surface });
  const server = createServer((request, response) => { void adapter.handle(request, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(async () => {
    adapter.stop();
    await adapter.drain();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const send = async (id: string, args: object) => {
    const mcp = surface === "mcp";
    const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json, text/event-stream" });
    if (mcp) headers.set("Mcp-Session-Id", "active");
    else headers.set("Idempotency-Key", "key");
    const response = await fetch(origin + (mcp ? "/mcp/operations" : "/api/operations/" + id), {
      method: "POST",
      headers,
      body: JSON.stringify(mcp ? { jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: id.replace(".", "_"), arguments: { ...args, idempotencyKey: "key" } } } : args),
    });
    expect(response.status).toBe(surface === "worker" ? 404 : 200);
    return response.json();
  };
  return { calls, send, context };
}

describe("claim and runtime operation delivery", () => {
  it.each(["api", "unix", "mcp"] as const)("uses mutationRelease with a separate retry key and only the requested effect on %s", async surface => {
    const receipt = vi.spyOn(McpClaimRenewals.prototype, "receipt");
    const { send, calls, context } = await listener(surface);
    const acquired = await send("claim.acquire", input);
    expect(acquired).toMatchObject(surface === "mcp" ? { result: { structuredContent: held } } : held);
    if (surface === "mcp") expect(receipt).toHaveBeenCalledWith(expect.objectContaining({ sessionId: "bound", generation: 1 }),
      context, "claim.acquire", input, held, now);
    await send("runtime.start", input);
    expect(calls).toEqual([
      { id: "claim.acquire", input, key: "key", deadline: now + 10_000 },
      { id: "runtime.start", input, key: "key", deadline: now + 70_000 },
    ]);
  });

  it("denies all ten operations on a worker even if the registry incorrectly lists them", async () => {
    const { send, calls } = await listener("worker");
    for (const id of [...mutationIds, "runtime.metrics"]) {
      expect(await send(id, {})).toMatchObject({ error: { reason: "operation_not_found" } });
    }
    expect(calls).toEqual([]);
  });

  it("keeps both force names unknown on MCP even with full authority and a registry that contains them", async () => {
    const { send, calls } = await listener("mcp");
    for (const name of ["claim.force_release", "runtime.force_stop"]) {
      expect(await send(name, {})).toMatchObject({ result: { isError: true, structuredContent: { error: { reason: "operation_not_found" } } } });
    }
    expect(calls).toEqual([]);
  });
});
