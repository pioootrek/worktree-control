import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OperationsHttpRuntime } from "./operations-http";
import { createRemoteVerificationServer } from "./remote-verification-http";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });

async function listener(runtime?: OperationsHttpRuntime) {
  const server = createRemoteVerificationServer({ allowLoopbackHttpFixture: true, ...(runtime ? { operations: runtime } : {}) });
  await new Promise<void>(resolve => server.server.listen(0, "127.0.0.1", resolve));
  cleanup.push(server.close);
  const origin = `http://127.0.0.1:${(server.server.address() as AddressInfo).port}`;
  return (path: string, headers: Record<string, string> = {}) => fetch(origin + path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
}

// The operations of this listener are covered at `http-boundary-conformance.test.ts`, over TLS.
describe("the worker listener", () => {
  it("does not start without TLS or an explicit loopback fixture", () => {
    expect(() => createRemoteVerificationServer({})).toThrow("remote_https_required");
  });

  it("serves neither the retired protocol nor any other path, whatever is presented, and never mints for one", async () => {
    const mint = vi.fn();
    for (const post of [await listener(), await listener({ supported: true, mint, registry: { get: () => undefined, idsOn: () => [] } } as unknown as OperationsHttpRuntime)]) {
      for (const path of ["/remote-verification/v1/poll", "/remote-verification/v1/report", "/mcp", "/"]) {
        const reply = await post(path, { Authorization: "Bearer CANARY_wts_secret" });
        expect({ status: reply.status, body: await reply.json() }, path).toEqual({ status: 404, body: { error: "not_found" } });
        expect(reply.headers.get("cache-control")).toBe("no-store");
      }
    }
    expect(mint).not.toHaveBeenCalled();
  });

  it("refuses a browser on every path", async () => {
    const post = await listener();
    const reply = await post("/remote-verification/v1/poll", { Origin: "https://controller.test" });
    expect({ status: reply.status, body: await reply.json() }).toEqual({ status: 403, body: { error: "origin_forbidden" } });
  });

  it("takes its operations once, before it listens", async () => {
    const runtime = { supported: true, mint: vi.fn() } as unknown as OperationsHttpRuntime;
    const server = createRemoteVerificationServer({ allowLoopbackHttpFixture: true });
    server.mountOperations(runtime);
    expect(() => server.mountOperations(runtime)).toThrow("worker_operations_already_configured");
    await server.close();
    expect(() => server.mountOperations(runtime)).toThrow("worker_operations_already_configured");
  });
});
