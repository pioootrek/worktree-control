// test-tier: heavy (network listeners)
import { Agent, request as httpRequest, type IncomingHttpHeaders, type RequestOptions } from "node:http";
import { connect, type AddressInfo } from "node:net";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import { REMOVED_ADDRESS_LOG_INTERVAL_MS } from "./mcp-diagnostics";
import { createMcpControllerServer, type McpControllerServer } from "./mcp-http-server";
import type { OperationsHttpRuntime } from "./transports/operations-http";

const controllers: McpControllerServer[] = [];
afterEach(async () => { await Promise.all(controllers.splice(0).map(controller => controller.close())); vi.restoreAllMocks(); });

/** An operations runtime whose every way in is a spy, so a request that reaches it is seen. */
function operationsRuntime(extra: object = {}) {
  const mint = vi.fn(async () => { throw new Error("owned mint"); });
  const resolveSession = vi.fn(), eligible = vi.fn(() => true);
  const runtime = {
    supported: true, mint, eligible, requestBudget: {}, resolveSession, providerSessionEligibility: () => "eligible",
    runtime: { now: () => Date.now() }, registry: { get: () => undefined, idsOn: () => [] }, runner: {}, ...extra,
  } as unknown as OperationsHttpRuntime;
  return { runtime, work: () => mint.mock.calls.length + resolveSession.mock.calls.length + eligible.mock.calls.length };
}

async function listen(options: Omit<Parameters<typeof createMcpControllerServer>[0], "port"> = {}) {
  const settings = { port: 0, ...options };
  const controller = createMcpControllerServer(settings);
  controllers.push(controller);
  await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
  settings.port = (controller.server.address() as AddressInfo).port;
  return { controller, port: settings.port };
}

interface Answer { status: number; headers: IncomingHttpHeaders; text: string; localPort: number }
/** One raw request: `fetch` would normalize the path and refuse several of these headers and methods. */
function send(port: number, path: string, options: RequestOptions & { body?: string | Buffer } = {}): Promise<Answer> {
  const { body, ...rest } = options;
  return new Promise((resolve, reject) => {
    let localPort = 0;
    const request = httpRequest({ host: "127.0.0.1", port, path, agent: false, ...rest }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode!, headers: response.headers, text: Buffer.concat(chunks).toString("utf8"), localPort }));
      response.on("error", reject);
    });
    request.on("socket", socket => { const note = () => { localPort = socket.localPort!; }; if (socket.connecting) socket.once("connect", note); else note(); });
    request.on("error", reject);
    request.end(body);
  });
}

const REMOVED = { jsonrpc: "2.0", id: null, error: { code: -32000, message: "The MCP address /mcp was removed. Add /operations to its end: /mcp/operations on the same host and port." } };
const initialize = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "old-client", version: "1" } } });
const json = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };

function expectRemoved(answer: Answer, what: string) {
  expect(answer.status, what).toBe(410);
  expect(JSON.parse(answer.text), what).toEqual(REMOVED);
  expect(answer.headers, what).toMatchObject({ "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  // Either header would send a client looking for a way to sign in, or to resume a session.
  expect(answer.headers, what).not.toHaveProperty("www-authenticate");
  expect(answer.headers, what).not.toHaveProperty("mcp-session-id");
}

describe("the removed /mcp address", () => {
  it("answers every method, header, cookie and credential the same way and reaches nothing behind it", async () => {
    const operations = operationsRuntime(), { port } = await listen({ operations: operations.runtime });
    for (const path of ["/mcp", "/mcp/", "/mcp?session=1", "/mcp/?session=1", "/mcp?"]) expectRemoved(await send(port, path, { method: "POST", headers: json, body: initialize }), path);
    for (const method of ["GET", "POST", "DELETE", "PUT", "PATCH", "OPTIONS"]) expectRemoved(await send(port, "/mcp", { method }), method);
    const head = await send(port, "/mcp", { method: "HEAD" });
    expect(head).toMatchObject({ status: 410, text: "", headers: { "cache-control": "no-store" } });
    const presented: Record<string, string>[] = [
      { Authorization: "Bearer wsi_00000000-0000-4000-8000-000000000000_synthetic" }, { Authorization: "Bearer wts_synthetic" }, { Authorization: "Basic c3ludGhldGlj" },
      { "X-Worktree-Control-Token": "synthetic" }, { Cookie: "better-auth.session_token=synthetic" },
      { Origin: "http://attacker.invalid" }, { Origin: `http://127.0.0.1:${port}` }, { Host: "attacker.invalid" },
      { "Mcp-Session-Id": "lost-after-restart" }, { "Content-Type": "text/plain" }, { Accept: "text/event-stream" },
    ];
    for (const headers of presented) expectRemoved(await send(port, "/mcp", { method: "POST", headers: { ...json, ...headers }, body: initialize }), JSON.stringify(headers));
    expectRemoved(await send(port, "/mcp", { method: "POST", headers: json, body: "FAKE_MALFORMED_PAYLOAD" }), "malformed body");
    expect(operations.work()).toBe(0);
  });

  it("gives the same answer without operations, after a policy close and while the server is stopping", async () => {
    const bare = await listen();
    expectRemoved(await send(bare.port, "/mcp"), "without operations");
    const { controller, port } = await listen({ operations: operationsRuntime().runtime });
    await controller.closeSessions();
    expectRemoved(await send(port, "/mcp"), "after a policy close");
    controller.stopOperations();
    expectRemoved(await send(port, "/mcp"), "stopping");
  });

  it("leaves every other spelling and path an unknown endpoint, and /mcp/operations with its aliases to the operations adapter", async () => {
    const operations = operationsRuntime(), { controller, port } = await listen({ operations: operations.runtime });
    for (const path of ["/", "/mcpx", "/mcp/other", "/mcp//", "//mcp", "/%6dcp", "/mcp%2f", "/MCP", "/x/../mcp", "/mcp;a", "/api/config"]) {
      const answer = await send(port, path, { method: "POST", headers: { ...json, Authorization: "Bearer synthetic" }, body: initialize });
      expect(answer.status, path).toBe(404);
      expect(JSON.parse(answer.text), path).toEqual({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "MCP endpoint not found." } });
      expect(answer.headers, path).not.toHaveProperty("www-authenticate");
    }
    expect(operations.work()).toBe(0);
    for (const path of ["/mcp/operations", "/mcp/operations/", "/mcp/operations?x=1", "/mcp%2foperations", "/mcp//operations", "//mcp/operations"]) {
      const answer = await send(port, path);
      expect(answer.text, path).not.toContain("MCP address");
      expect(answer.text, path).not.toContain("MCP endpoint not found");
    }
    expect((await controller.diagnosticsSnapshot()).removedAddressRequests).toBe(0);
  });

  it("delivers the answer over a large body nobody reads and keeps the connection for the next request", async () => {
    const { port } = await listen(), agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      const large = await send(port, "/mcp", { method: "POST", headers: json, body: Buffer.alloc(16 * 1024 * 1024, 0x20), agent });
      expectRemoved(large, "large body");
      const next = await send(port, "/mcp", { method: "POST", headers: json, body: initialize, agent });
      expectRemoved(next, "reused connection");
      expect(next.localPort).toBe(large.localPort);
    } finally { agent.destroy(); }
  });

  it("answers before a slow body arrives and lets the client finish it and go on", async () => {
    const { controller, port } = await listen(), socket = connect(port, "127.0.0.1");
    let received = "";
    socket.setEncoding("utf8"); socket.on("data", (chunk: string) => { received += chunk; });
    const answers = () => received.split("HTTP/1.1 410 Gone").length - 1;
    try {
      socket.write("POST /mcp HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 10\r\n\r\n{");
      await vi.waitFor(() => { expect(answers()).toBe(1); expect(received).toContain("/mcp/operations"); });
      socket.write("123456789GET /mcp HTTP/1.1\r\nHost: localhost\r\n\r\n");
      await vi.waitFor(() => expect(answers()).toBe(2));
      // A client that never finishes its body is ended by the listener's own limit for one request.
      expect(controller.server.requestTimeout).toBeGreaterThan(0);
    } finally { socket.destroy(); }
  });

  it("counts these requests for the operator and logs one line per interval, with nothing of the request", async () => {
    const lines: unknown[][] = [], logs = { controller: vi.fn((...line: unknown[]) => { lines.push(line); }) };
    const { controller, port } = await listen({ logs });
    const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
    const old = () => send(port, "/mcp?key=query-sentinel", { method: "POST", headers: { ...json, Authorization: "Bearer header-sentinel" }, body: "body-sentinel" });
    expect((await controller.diagnosticsSnapshot()).removedAddressRequests).toBe(0);
    await old(); await old(); await old();
    expect(lines).toEqual([["mcp.removed_address_requested", { requests: 1 }]]);
    clock.mockReturnValue(1_000 + REMOVED_ADDRESS_LOG_INTERVAL_MS - 1); await old();
    expect(lines).toHaveLength(1);
    clock.mockReturnValue(1_000 + REMOVED_ADDRESS_LOG_INTERVAL_MS); await old();
    expect(lines.slice(1)).toEqual([["mcp.removed_address_requested", { requests: 5 }]]);
    expect((await controller.diagnosticsSnapshot()).removedAddressRequests).toBe(5);
    // A log that fails changes no answer.
    logs.controller.mockImplementation(() => { throw new Error("disk full"); });
    clock.mockReturnValue(1_000 + 2 * REMOVED_ADDRESS_LOG_INTERVAL_MS);
    expectRemoved(await old(), "failing log");
  });
});

describe("the MCP listener's diagnostics", () => {
  const observed: McpCoordinationDiagnostics = {
    observedAt: "2026-12-20T12:00:00.000Z", slots: 3, limit: 64, ownerLimit: 32, largestOwnerSlots: 3,
    pending: 1, live: 2, unused: 1, draining: 0, oldestUnusedSeconds: 5, firstUseSeconds: 120,
    limiter: { trackedOwners: 0, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
    attempts: { admitted: 3, rateRefused: 1, ownerRefused: 0, globalRefused: 0 },
  };
  type Read = NonNullable<Extract<OperationsHttpRuntime, { supported: true }>["coordinationDiagnostics"]>;
  const reading = (read: Read) => operationsRuntime({ coordinationDiagnostics: read }).runtime;

  it("counts open connections", async () => {
    const { controller, port } = await listen(), socket = connect(port, "127.0.0.1");
    await vi.waitFor(async () => expect((await controller.diagnosticsSnapshot()).connections).toBe(1));
    socket.destroy();
    await vi.waitFor(async () => expect((await controller.diagnosticsSnapshot()).connections).toBe(0));
  });

  it("answers a fresh copy of the session budget's reading, and null for a missing, failed or malformed one", async () => {
    const unsupported = vi.fn(async () => observed);
    for (const operations of [undefined, operationsRuntime().runtime, operationsRuntime({ supported: false, coordinationDiagnostics: unsupported }).runtime]) {
      expect(await (await listen({ operations })).controller.diagnosticsSnapshot()).toMatchObject({ schemaVersion: 2, coordination: null });
    }
    expect(unsupported).not.toHaveBeenCalled();

    const answer = structuredClone(observed), read = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => answer);
    const { controller } = await listen({ operations: reading(read) });
    const copied = (await controller.diagnosticsSnapshot()).coordination;
    expect(copied).toEqual(observed);
    expect(copied).not.toBe(answer);
    expect(copied!.limiter).not.toBe(answer.limiter);

    let getterReads = 0;
    const throwing = Object.defineProperty({ ...observed }, "slots", { enumerable: true, get: () => { getterReads += 1; throw new Error("getter-sentinel"); } });
    const refused: Array<() => unknown> = [
      async () => null, async () => 7, async () => { throw new Error("read-sentinel"); }, () => { throw new Error("synchronous-sentinel"); },
      async () => ({ ...observed, credentialId: "credential-sentinel" }), async () => ({ ...observed, slots: 2 }), async () => ({ ...observed, legacy: 0 }),
      async () => ({ ...observed, limiter: "limiter-sentinel" }), async () => throwing,
    ];
    for (const value of refused) {
      read.mockImplementationOnce(value as never);
      const snapshot = await controller.diagnosticsSnapshot();
      expect(snapshot).toMatchObject({ connections: 0, coordination: null });
      expect(JSON.stringify(snapshot)).not.toContain("sentinel");
    }
    expect(getterReads).toBe(0);
    // A failure is not remembered.
    expect((await controller.diagnosticsSnapshot()).coordination).toEqual(observed);
    expect(read).toHaveBeenCalledTimes(refused.length + 2);
  });

  it("reads the runtime mounted now, keeps it through a policy close that recreates the request owner, and answers null once stopping", async () => {
    const controller = createMcpControllerServer({ port: 0 });
    controllers.push(controller);
    expect((await controller.diagnosticsSnapshot()).coordination).toBeNull();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; }), read = vi.fn(async () => observed);
    controller.mountOperations(reading(read));
    expect((await controller.diagnosticsSnapshot()).coordination).toEqual(observed);
    read.mockImplementationOnce(async () => { await held; return observed; });
    const during = controller.diagnosticsSnapshot(), closing = controller.closeSessions();
    expect((await controller.diagnosticsSnapshot()).coordination).toEqual(observed);
    release();
    expect((await during).coordination).toEqual(observed);
    await closing;
    expect((await controller.diagnosticsSnapshot()).coordination).toEqual(observed);
    const calls = read.mock.calls.length;
    controller.stopOperations();
    expect((await controller.diagnosticsSnapshot()).coordination).toBeNull();
    await controller.close();
    expect((await controller.diagnosticsSnapshot()).coordination).toBeNull();
    expect(read).toHaveBeenCalledTimes(calls);
  });
});
