// test-tier: heavy (network listeners)
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as serverTransport from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ControlService } from "../../control-service";
import { createMcpControllerServer, type McpControllerServer } from "../../mcp-http-server";
import type { McpSessionLimits } from "../../modules/mcp-sessions";
import { ManualMcpClock } from "../../modules/mcp-sessions/manual-clock";

// Wrap the native ESM exports so a test can inject a constructor failure.
vi.mock("@modelcontextprotocol/sdk/server/streamableHttp.js", async importOriginal => ({
  ...await importOriginal<typeof import("@modelcontextprotocol/sdk/server/streamableHttp.js")>(),
}));

// Owned fixtures only: an in-process loopback listener on an ephemeral port,
// SDK clients created by this file and a mocked application service. No
// production controller, data directory, session or claim is touched.

const MINUTE = 60_000;
/** Real sockets settle asynchronously; allow for a CPU-limited verification runner. */
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: 10_000, interval: 20 });
const token = "session-policy-fixture-secret";
const projectId = "09ca1e75-1f7a-4bb5-a607-a0af3a785260";
const baseline = {
  logicalSessions: 0, initializingSessions: 0, drainingSessions: 0, openResponses: 0, sseResponses: 0, operations: 0,
  claims: 0, renewalTimers: 0, lifetimeTimers: 0, drainTimers: 0, runtimeRetryEntries: 0, sessions: [], admission: { admittedSessions: 0 },
};

const controllers: McpControllerServer[] = [];
const clients: Client[] = [];
afterEach(async () => {
  await Promise.allSettled(clients.splice(0).map(client => client.close()));
  await Promise.allSettled(controllers.splice(0).map(controller => controller.close()));
});

type FixtureService = Record<string, ReturnType<typeof vi.fn>>;

function fixtureService(overrides: FixtureService = {}): FixtureService {
  return {
    remoteVerificationEnabled: vi.fn(() => false),
    serverCapacity: vi.fn(() => ({ enabled: false, limit: 0, used: 0, available: 0, holders: [] })),
    stopProject: vi.fn(),
    cancelTest: vi.fn(),
    ...overrides,
  };
}

async function listen(service: FixtureService, limits: Partial<McpSessionLimits> = {}, identity?: Parameters<typeof createMcpControllerServer>[0]["identity"]) {
  const clock = new ManualMcpClock();
  const controller = createMcpControllerServer({
    service: service as unknown as ControlService, port: 0, accessToken: token, sessionLimits: limits, sessionClock: clock, identity,
  });
  controllers.push(controller);
  await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
  const endpoint = new URL(`http://127.0.0.1:${(controller.server.address() as AddressInfo).port}/mcp`);
  const snapshot = async () => await controller.diagnosticsSnapshot();
  return { controller, endpoint, clock, snapshot };
}

async function connect(endpoint: URL, options: { bearer?: string; sessionId?: string } = {}) {
  const transport = new StreamableHTTPClientTransport(endpoint, {
    sessionId: options.sessionId,
    requestInit: { headers: { Authorization: `Bearer ${options.bearer ?? token}` } },
    reconnectionOptions: { maxReconnectionDelay: 1000, initialReconnectionDelay: 1000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
  });
  const client = new Client({ name: "owned-policy-fixture", version: "1" });
  clients.push(client);
  await client.connect(transport);
  return { client, transport };
}

/** A raw standalone SSE stream, so tests control exactly when the transport is open. */
async function openStream(endpoint: URL, sessionId: string) {
  const abort = new AbortController();
  const response = await fetch(endpoint, {
    method: "GET", signal: abort.signal,
    headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream", "Mcp-Session-Id": sessionId },
  });
  return { status: response.status, close: () => abort.abort() };
}

function initialize(endpoint: URL, bearer = token) {
  return fetch(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "owned-flood-fixture", version: "1" } } }),
  });
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("abandoned session cleanup", () => {
  it("offers no legacy claim or lifecycle tool even to installation callers", async () => {
    const { endpoint } = await listen(fixtureService());
    const { client } = await connect(endpoint);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ["claim_project", "renew_project_claim", "release_project_claim", "start_project", "restart_project", "stop_project"]) {
      expect(names).not.toContain(name);
    }
  });

  it("allows reconnect after a discovery-only stream first disconnects long after initialize", async () => {
    const { endpoint, clock, snapshot } = await listen(fixtureService());
    const initialized = await initialize(endpoint);
    const sessionId = initialized.headers.get("mcp-session-id")!;
    await initialized.text();
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    const stream = await openStream(endpoint, sessionId);
    await poll(async () => (await snapshot()).sseResponses).toBe(1);
    clock.advance(10 * MINUTE);
    stream.close();
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    clock.advance(30_000);
    expect((await snapshot()).logicalSessions).toBe(1);
    const reconnected = await openStream(endpoint, sessionId);
    expect(reconnected.status).toBe(200);
    await poll(async () => (await snapshot()).sseResponses).toBe(1);
    clock.advance(10_000);
    reconnected.close();
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    clock.advance(19_999);
    expect((await snapshot()).logicalSessions).toBe(1);
    clock.advance(1);
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    expect(await snapshot()).toMatchObject({ ...baseline, closeReasons: { "abandoned-transport": 1 } });
  });

  it("keeps an active session across a reconnect within grace", async () => {
    const service = fixtureService();
    const { endpoint, clock, snapshot } = await listen(service);
    const { client, transport } = await connect(endpoint);
    await poll(async () => (await snapshot()).sseResponses).toBe(1);
    await client.callTool({ name: "get_server_capacity", arguments: {} });
    const sessionId = transport.sessionId!;
    await client.close();
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    clock.advance(30_000);
    const stream = await openStream(endpoint, sessionId);
    expect(stream.status).toBe(200);
    const resumed = await connect(endpoint, { sessionId });
    await resumed.client.callTool({ name: "get_server_capacity", arguments: {} });
    clock.advance(14 * MINUTE);
    expect(await snapshot()).toMatchObject({ logicalSessions: 1, claims: 0, renewalTimers: 0, closeReasons: { "abandoned-transport": 0 } });
    stream.close();
  });

  it("closes a never-active session one non-repeating grace after its transport ends", async () => {
    const { endpoint, clock, snapshot } = await listen(fixtureService());
    const { client, transport } = await connect(endpoint);
    await client.listTools(); // discovery does not count as activity
    await poll(async () => (await snapshot()).sseResponses).toBe(1);
    const sessionId = transport.sessionId!;
    await client.close();
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    clock.advance(30_000);
    const stream = await openStream(endpoint, sessionId);
    await poll(async () => (await snapshot()).sseResponses).toBe(1);
    clock.advance(10_000);
    stream.close();
    await poll(async () => (await snapshot()).openResponses).toBe(0);
    clock.advance(19_999);
    expect((await snapshot()).logicalSessions).toBe(1);
    clock.advance(1);
    await poll(async () => (await snapshot()).logicalSessions).toBe(0);
    expect(await snapshot()).toMatchObject({ ...baseline, closeReasons: { "abandoned-transport": 1 } });
  });

  it("cleans up DELETE, failed initialize, repeated policy close, absolute lifetime and shutdown idempotently", async () => {
    const service = fixtureService();
    const { controller, endpoint, clock, snapshot } = await listen(service, { openSessionIdleMs: 9 * 60 * MINUTE });

    const deleted = await connect(endpoint);
    await deleted.client.callTool({ name: "get_server_capacity", arguments: {} });
    await deleted.transport.terminateSession();
    await poll(async () => (await snapshot()).logicalSessions).toBe(0);
    expect(await snapshot()).toMatchObject({ ...baseline, closeReasons: { "client-delete": 1 } });

    const rejected = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "owned-rejected", version: "1" } } }),
    });
    expect(rejected.status).toBe(406);
    await rejected.text();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);

    await connect(endpoint);
    await connect(endpoint);
    await controller.closeSessions();
    await controller.closeSessions();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);

    const aged = await connect(endpoint);
    await poll(async () => (await snapshot()).sseResponses).toBe(1);
    for (let hour = 0; hour < 8; hour += 1) {
      clock.advance(59 * MINUTE);
      if (hour < 7) await aged.client.callTool({ name: "get_server_capacity", arguments: {} });
    }
    clock.advance(8 * MINUTE);
    await poll(async () => (await snapshot()).logicalSessions).toBe(0);

    const last = await connect(endpoint);
    await last.client.callTool({ name: "get_server_capacity", arguments: {} });
    await controller.close();
    await controller.close();
    expect(await snapshot()).toMatchObject({
      ...baseline,
      closeReasons: { "client-delete": 1, "initialization-failed": 1, "authentication-policy": 2, "absolute-lifetime": 1, "controller-shutdown": 1, "idle-expired": 0 },
    });
    expect(clock.pendingTimers).toBe(0);
  });
});

describe("draining", () => {
  it("keeps the real outcome of a call racing expiry and refuses new work", async () => {
    const finish = deferred();
    const service = fixtureService({ enqueueTest: vi.fn(async () => { await finish.promise; return { phase: "queued" }; }) });
    const { endpoint, clock, snapshot } = await listen(service);
    const { client, transport } = await connect(endpoint);
    const call = client.callTool({ name: "run_test", arguments: { projectId, worktreePath: "/code/web", presetId: "node:test", idempotencyKey: "restart-1" } });
    await poll(async () => (await snapshot()).operations).toBe(1);

    clock.advance(60 * MINUTE);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, drainingSessions: 1, operations: 1, drainTimers: 1, claims: 0, renewalTimers: 0, closeReasons: { "idle-expired": 1 } });
    const refused = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream", "Mcp-Session-Id": transport.sessionId! },
      body: JSON.stringify({ jsonrpc: "2.0", id: 50, method: "tools/call", params: { name: "get_server_capacity", arguments: {} } }),
    });
    expect(refused.status).toBe(404);
    expect(service.serverCapacity).not.toHaveBeenCalled();

    finish.resolve();
    const result = await call as { content: Array<{ text: string }> };
    expect(JSON.parse(result.content[0]!.text)).toMatchObject({ phase: "queued" });
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    expect(await snapshot()).toMatchObject(baseline);
    expect(service.enqueueTest).toHaveBeenCalledOnce();
  });

  it("reports an unknown outcome after the drain bound and does not retry the write", async () => {
    const finish = deferred();
    const service = fixtureService({ enqueueTest: vi.fn(async () => { await finish.promise; return { phase: "queued" }; }) });
    const { endpoint, clock, snapshot } = await listen(service);
    const { client } = await connect(endpoint);
    const call = client.callTool({ name: "run_test", arguments: { projectId, worktreePath: "/code/web", presetId: "node:test", idempotencyKey: "start-1" } }).then(
      value => ({ value }), (error: unknown) => ({ error: String(error) }),
    );
    await poll(async () => (await snapshot()).operations).toBe(1);
    clock.advance(60 * MINUTE);
    clock.advance(120_000);
    expect(await call).toMatchObject({ error: expect.stringContaining("outcome is unknown") });
    // The accepted operation is still running and still counted.
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, drainingSessions: 1, operations: 1, runtimeRetryEntries: 0, admission: { admittedSessions: 1 } });

    finish.resolve();
    await poll(async () => (await snapshot()).operations).toBe(0);
    expect(await snapshot()).toMatchObject(baseline);
    expect(service.enqueueTest).toHaveBeenCalledOnce();
  });

  it("never stops a managed server or cancels an accepted test job when sessions close", async () => {
    const service = fixtureService({
      enqueueTest: vi.fn(async () => ({ id: "f70af07d-d065-41a7-8918-c61ca5a2b833", phase: "queued" })),
    });
    const { controller, endpoint, clock, snapshot } = await listen(service);
    const tester = await connect(endpoint);
    await tester.client.callTool({ name: "run_test", arguments: { projectId, worktreePath: "/code/web", presetId: "node:test", idempotencyKey: "job-1" } });
    await tester.client.close();
    clock.advance(16 * MINUTE);
    await connect(endpoint);
    clock.advance(61 * MINUTE);
    await connect(endpoint);
    await controller.closeSessions();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    expect(await snapshot()).toMatchObject({ closeReasons: { "abandoned-transport": 1, "idle-expired": 1, "authentication-policy": 1 } });
    for (const method of ["stopProject", "cancelTest"] as const) expect(service[method]).not.toHaveBeenCalled();
    expect(service.enqueueTest).toHaveBeenCalledOnce();
  });
});

describe("session admission", () => {
  it.each(["transport construction", "tool registration"] as const)("restores admission and diagnostics after failed %s", async (stage) => {
    const { controller, endpoint, clock, snapshot } = await listen(fixtureService(), { maxSessions: 1, maxSessionsPerCredential: 1 });
    const failure = () => { throw new Error("owned initialization failure"); };
    const injected = stage === "transport construction"
      ? vi.spyOn(serverTransport, "StreamableHTTPServerTransport").mockImplementation(class {
        constructor() { failure(); }
      } as typeof serverTransport.StreamableHTTPServerTransport)
      : vi.spyOn(McpServer.prototype, "registerTool").mockImplementation(failure);
    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const response = await initialize(endpoint);
        expect(response.status).toBe(500);
        await response.text();
        expect(await snapshot()).toMatchObject({ ...baseline, closeReasons: { "initialization-failed": attempt, "admission-refused": 0 } });
        expect(clock.pendingTimers).toBe(0);
      }
    } finally {
      injected.mockRestore();
    }
    const recovered = await connect(endpoint);
    expect((await recovered.client.callTool({ name: "get_server_capacity", arguments: {} })).isError).toBeFalsy();
    await recovered.transport.terminateSession();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    await controller.closeSessions();
    await controller.closeSessions();
    expect(await snapshot()).toMatchObject({ ...baseline, closeReasons: { "initialization-failed": 2, "client-delete": 1 } });
    expect(clock.pendingTimers).toBe(0);
  });

  it("refuses excess initialize predictably for one shared credential and restores capacity after cleanup", async () => {
    const service = fixtureService();
    const { endpoint, snapshot } = await listen(service, { maxSessions: 4, maxSessionsPerCredential: 2 });
    const first = await connect(endpoint);
    await connect(endpoint);
    const refused = await initialize(endpoint);
    expect(refused.status).toBe(503);
    expect(refused.headers.get("mcp-session-id")).toBeNull();
    expect(await refused.json()).toMatchObject({ id: 1, error: { message: expect.stringContaining("per-credential limit 2"), data: { reason: "admission-refused", scope: "credential", limit: 2 } } });
    // Established sessions keep working.
    expect((await first.client.callTool({ name: "get_server_capacity", arguments: {} })).isError).toBeFalsy();
    expect(await snapshot()).toMatchObject({ logicalSessions: 2, initializingSessions: 0, admission: { admittedSessions: 2 }, closeReasons: { "admission-refused": 1 } });

    await first.transport.terminateSession();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(1);
    await connect(endpoint);
    expect(await snapshot()).toMatchObject({ logicalSessions: 2, closeReasons: { "admission-refused": 1 } });
  });

  it("applies the global bound across several credentials", async () => {
    const credentials: Record<string, string> = { "scoped-a": "credential-a", "scoped-b": "credential-b", "scoped-c": "credential-c" };
    const identity = {
      authenticateBearer: vi.fn((bearer: string) => {
        if (!credentials[bearer]) throw new Error("invalid credential");
        return { principalId: bearer, principalKind: "agent" as const, credentialId: credentials[bearer]!, authenticationMethod: "agent_token" as const };
      }),
      describeIdentity: vi.fn(() => { throw new Error("not used"); }),
    };
    const { endpoint, snapshot } = await listen(fixtureService(), { maxSessions: 3, maxSessionsPerCredential: 2 }, identity);
    const a = await connect(endpoint, { bearer: "scoped-a" });
    await connect(endpoint, { bearer: "scoped-a" });
    expect((await initialize(endpoint, "scoped-a")).status).toBe(503);
    await connect(endpoint, { bearer: "scoped-b" });
    const global = await initialize(endpoint, "scoped-c");
    expect(global.status).toBe(503);
    expect(await global.json()).toMatchObject({ error: { data: { scope: "global", limit: 3 } } });
    await a.transport.terminateSession();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(2);
    await connect(endpoint, { bearer: "scoped-c" });
    expect(await snapshot()).toMatchObject({ logicalSessions: 3, admission: { credentials: 3 }, closeReasons: { "admission-refused": 2 } });
  });

  it("counts initializing and draining sessions until their accepted work settles", async () => {
    const finish = deferred();
    const service = fixtureService({ serverCapacity: vi.fn(async () => { await finish.promise; return {}; }) });
    const { endpoint, clock, snapshot } = await listen(service, { maxSessions: 2, maxSessionsPerCredential: 2 });
    const busy = await connect(endpoint);
    await connect(endpoint);
    const held = busy.client.callTool({ name: "get_server_capacity", arguments: {} });
    await poll(async () => (await snapshot()).operations).toBe(1);
    clock.advance(60 * MINUTE);
    // The idle session closes completely; the busy one drains its accepted call
    // and still holds an admission slot.
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(1);
    expect(await snapshot()).toMatchObject({ logicalSessions: 0, drainingSessions: 1, operations: 1 });
    await connect(endpoint);
    expect((await initialize(endpoint)).status).toBe(503);
    finish.resolve();
    expect((await held).isError).toBeFalsy();
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(1);
    await connect(endpoint);
    expect(await snapshot()).toMatchObject({ logicalSessions: 2, closeReasons: { "admission-refused": 1, "idle-expired": 2 } });
  });

  it("returns to baseline after bounded repeated connect, disconnect and crash cycles", async () => {
    const service = fixtureService();
    const { endpoint, clock, snapshot } = await listen(service, { maxSessions: 8, maxSessionsPerCredential: 8 });
    for (let cycle = 0; cycle < 24; cycle += 1) {
      const { client, transport } = await connect(endpoint);
      await poll(async () => (await snapshot()).sseResponses).toBe(1);
      if (cycle % 3 !== 2) await client.callTool({ name: "get_server_capacity", arguments: {} });
      if (cycle % 3 === 0) await transport.terminateSession();
      await client.close(); // otherwise an abrupt exit without DELETE
      await poll(async () => (await snapshot()).openResponses).toBe(0);
      clock.advance(5 * MINUTE);
      expect((await snapshot()).admission.admittedSessions).toBeLessThanOrEqual(4);
    }
    clock.advance(16 * MINUTE);
    await poll(async () => (await snapshot()).admission.admittedSessions).toBe(0);
    const final = await snapshot();
    expect(final).toMatchObject(baseline);
    expect(final.closeReasons).toMatchObject({ "client-delete": 8, "abandoned-transport": 16, "admission-refused": 0 });
    expect(clock.pendingTimers).toBe(0);
  });
});
