// test-tier: heavy (network listeners)
import { knowledgeSchemas } from "@/shared/contracts/knowledge";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import type { ControlService } from "./control-service";
import { createMcpControllerServer, type McpControllerServer } from "./mcp-http-server";
import type { OperationsHttpRuntime } from "./transports/operations-http";

// The real tools of this listener answer at once. A service with `execute` gets one stub tool that can hold a call open.
vi.mock("./transports/mcp/remote-verification-tools", async importOriginal => {
  const real = await importOriginal<typeof import("./transports/mcp/remote-verification-tools")>();
  return {
    registerRemoteVerificationTools: (server: McpServer, service: ControlService & { execute?(): Promise<unknown> }, actor: Parameters<typeof real.registerRemoteVerificationTools>[2]) => {
      if (!("execute" in service)) return real.registerRemoteVerificationTools(server, service, actor);
      server.registerTool("held_call", {}, async () => ({ content: [{ type: "text" as const, text: JSON.stringify(await service.execute!()) }] }));
      return true;
    },
  };
});

const controllers: McpControllerServer[] = [];
/** Legacy project, identity, configuration, test and system handlers have no aliases. */
const RETIRED_TOOLS = [
  "run_test", "get_test_run", "get_test_run_status", "get_test_run_logs", "cancel_test_run", "wait_for_status_change",
  "list_test_runs", "get_test_run_summary", "get_test_metrics", "compare_test_runs", "get_test_queue",
  "get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees",
  "list_test_presets", "get_project_configuration", "set_project_environment", "list_environment_profiles",
  "save_environment_profile", "select_environment_profile", "delete_environment_profile", "list_test_environment_profiles",
  "save_test_environment_profile", "delete_test_environment_profile", "set_test_preset_timeout", "assign_test_preset_profile",
  "get_runtime_logs", "get_project_storage", "get_server_capacity", "configure_godot_web", "get_web_export_status", "rebuild_web_export", "dev_vault",
] as const;
const notFound = (name: string) => ({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
/**
 * The last Knowledge tools of the legacy /mcp listener, the project lifecycle writes, retired with no alias (D3-3b):
 * `project_archive`, `project_restore`, `registration_attach` and `registration_move` on /mcp/operations replace them.
 * The shared contract no longer names them, so they are declared here by hand.
 */
const RETIRED_LIFECYCLE_TOOLS = ["knowledge_archive_project", "knowledge_restore_project", "knowledge_link_runtime"] as const;
/** The five attachment tools retired from this listener (D3-2c), declared here by hand. */
const RETIRED_ATTACHMENT_TOOLS = [
  "knowledge_attachments", "knowledge_attachment_policy", "knowledge_check_attachment_batch", "knowledge_attachment", "knowledge_create_attachment",
] as const;

/**
 * The legacy claim and runtime tools, retired with no alias in the joint cutover (D3-4/D3-5): `claim_acquire`,
 * `claim_renew`, `claim_release` and the `runtime_*` tools on /mcp/operations replace them.
 */
const RETIRED_CLAIM_RUNTIME_TOOLS = ["claim_project", "start_project", "restart_project", "stop_project", "renew_project_claim", "release_project_claim"] as const;

const projectId = "09ca1e75-1f7a-4bb5-a607-a0af3a785260";
const reservationId = "a3a76c68-c531-4dc8-838a-88416746a581";
afterEach(async () => {
  await Promise.all(controllers.splice(0).map((controller) => controller.close()));
});

describe("MCP loopback server", () => {
  it("registers no tool or resource for a scoped credential, refuses every retired Knowledge and identity tool and reauthenticates existing sessions", async () => {
    let active = true;
    const actor = {
      principalId: "agent-1",
      principalKind: "agent" as const,
      credentialId: "credential-1",
      authenticationMethod: "agent_token" as const,
    };
    const identity = {
      authenticateBearer: vi.fn((token: string) => {
        if (!active || token !== "scoped-token") throw new Error("invalid credential");
        return actor;
      }),
      describeIdentity: vi.fn(() => ({
        principal: { id: "agent-1", kind: "agent" as const, status: "active" as const },
        credential: {
          id: "credential-1", principalId: "agent-1", kind: "agent_token" as const,
          label: "Codex", tokenPrefix: "wts_credential", status: "active" as const,
          expiresAt: null, createdAt: "2026-09-13T12:00:00.000Z", revokedAt: null, lastUsedAt: null,
        },
        knowledgeGrants: [{ projectId: "knowledge-a", permissions: ["knowledge:read" as const] }],
      })),
    };
    const controller = createMcpControllerServer({
      service: { remoteVerificationEnabled: () => false } as ControlService,
      port: 0,
      accessToken: "legacy-runtime-token",
      identity,
    });
    controllers.push(controller);
    await new Promise<void>((resolve, reject) => {
      controller.server.once("error", reject);
      controller.server.listen(0, "127.0.0.1", resolve);
    });
    const address = controller.server.address() as AddressInfo;
    const endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`);
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: "Bearer scoped-token" } },
    });
    const client = new Client({ name: "scoped-test", version: "1.0.0" });
    await client.connect(transport);

    // Every Knowledge operation left this listener: the content, thread and project reads (D3-2b), the attachment
    // family (D3-2c) and the project lifecycle writes (D3-3b). A scoped session without remote
    // verification registers no tool at all, so the tool methods themselves are unknown: never a dispatch.
    await expect(client.listTools()).rejects.toMatchObject({ code: -32601 });
    const removedKnowledgeTools = [...Object.keys(knowledgeSchemas).map(operation => `knowledge_${operation}`), ...RETIRED_LIFECYCLE_TOOLS];
    expect(new Set(removedKnowledgeTools).size).toBe(37);
    expect(removedKnowledgeTools).toEqual(expect.arrayContaining([...RETIRED_ATTACHMENT_TOOLS]));
    // Arguments the old lifecycle tools accepted, so only the missing tool decides the refusal.
    const lifecycle = { projectId: "knowledge-a", expectedRevision: 1, idempotencyKey: "retired", runtimeProjectId: projectId };
    for (const name of removedKnowledgeTools) await expect(client.callTool({ name, arguments: lifecycle }), name).rejects.toMatchObject({ code: -32601 });
    // get_identity and the project reads are unknown in the same way; the identity reader is never consulted.
    for (const name of RETIRED_TOOLS) await expect(client.callTool({ name, arguments: { projectId } }), name).rejects.toMatchObject({ code: -32601 });
    expect(identity.describeIdentity).not.toHaveBeenCalled();
    // This principal registers no resource: every resource method is unknown, the retired URIs included.
    for (const request of [() => client.listResources(), () => client.listResourceTemplates(), () => client.readResource({ uri: "worktree-switcher://projects" }),
      () => client.readResource({ uri: `worktree-switcher://projects/${projectId}/status` }), () => client.readResource({ uri: `worktree-switcher://projects/${projectId}/worktrees` })]) {
      await expect(request()).rejects.toMatchObject({ code: -32601 });
    }

    const legacyTransport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: "Bearer legacy-runtime-token" } },
    });
    const legacyClient = new Client({ name: "legacy-test", version: "1.0.0" });
    await legacyClient.connect(legacyTransport);
    expect(legacyTransport.sessionId).toBeTruthy();
    const credentialSwap = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: "Bearer scoped-token",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Session-Id": legacyTransport.sessionId!,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 99, method: "tools/list", params: {} }),
    });
    expect(credentialSwap.status).toBe(401);
    expect(await credentialSwap.text()).toContain("MCP session authentication changed");
    await legacyClient.close();

    active = false;
    await expect(client.listTools()).rejects.toThrow();
    await client.close().catch(() => undefined);
  });

  it("authenticates clients and answers a session with no tool or resource left with empty lists", async () => {
    // Any service call would fail the test: nothing on this listener reads the application any more.
    const run = vi.fn(async (operation: () => unknown, _options?: { signal?: AbortSignal }) => operation());
    const service = new Proxy({}, { get(_target, name) {
      if (name === "admission") return { run, detached: run, idle: run, outside: (operation: () => unknown) => operation() };
      throw new Error(`Unexpected service access: ${String(name)}`);
    } }) as ControlService;
    const controller = createMcpControllerServer({ service, port: 0, accessToken: "mcp-test-token-with-enough-entropy" });
    controllers.push(controller);
    await new Promise<void>((resolve, reject) => {
      controller.server.once("error", reject);
      controller.server.listen(0, "127.0.0.1", resolve);
    });
    const address = controller.server.address() as AddressInfo;
    const endpoint = new URL(`http://127.0.0.1:${address.port}/mcp`);

    expect((await fetch(endpoint)).status).toBe(401);
    expect((await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: "Bearer mcp-test-token-with-enough-entropy",
        Origin: "http://attacker.invalid",
      },
    })).status).toBe(403);
    const staleSession = await fetch(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer mcp-test-token-with-enough-entropy",
        "Content-Type": "application/json",
        "Mcp-Session-Id": "session-lost-after-controller-restart",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(staleSession.status).toBe(404);
    expect(await staleSession.json()).toMatchObject({ error: { message: "MCP session not found." } });
    const missingSession = await fetch(endpoint, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        Authorization: "Bearer mcp-test-token-with-enough-entropy",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(missingSession.status).toBe(400);
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { Authorization: "Bearer mcp-test-token-with-enough-entropy" } },
    });
    const client = new Client({ name: "worktree-control-test", version: "1.0.0" });
    await client.connect(transport);
    // D3-8a: the last ordinary tool and resource moved to /mcp/operations. The session still initializes, and each
    // listing is an empty answer admitted like every other protocol request, never an unknown method.
    const admitted = async <T,>(request: () => Promise<T>) => {
      // A protocol request passes its abort signal to its admission; the credential checks around it have none.
      const count = () => run.mock.calls.filter(([, options]) => options?.signal).length;
      const before = count(), value = await request();
      expect(count() - before).toBe(1);
      return value;
    };
    expect(await admitted(() => client.listTools())).toEqual({ tools: [] });
    expect(await admitted(() => client.listResources())).toEqual({ resources: [] });
    expect(await admitted(() => client.listResourceTemplates())).toEqual({ resourceTemplates: [] });
    // A retired name keeps the SDK's tool error, whatever its arguments.
    for (const name of [...RETIRED_TOOLS, "constructor"]) expect(await client.callTool({ name, arguments: { projectId } }), name).toEqual(notFound(name));
    for (const uri of ["worktree-switcher://capacity", "worktree-switcher://tests/queue", "worktree-switcher://projects",
      `worktree-switcher://projects/${projectId}/status`, `worktree-switcher://projects/${projectId}/worktrees`]) {
      await expect(client.readResource({ uri }), uri).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(`Resource ${uri} not found`) });
    }

    // The claim and runtime tools left this listener (D3-4/D3-5): unknown tools, with the arguments they once accepted,
    // that leave no claim handle or renewal timer in the session.
    for (const name of RETIRED_CLAIM_RUNTIME_TOOLS) {
      expect(await client.callTool({ name, arguments: {
        projectId, reservationId, worktreePath: "/code/web", reason: "Run tests", idempotencyKey: `retired-${name}`, ttlSeconds: 30, responseMode: "compact",
      } }), name).toMatchObject(notFound(name));
    }
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ claims: 0, renewalTimers: 0 });
    // A closed session answers none of them.
    await controller.closeSessions();
    await expect(client.listTools()).rejects.toThrow("MCP session not found");
    await client.close();
  });
});

describe("bounded MCP diagnostics", () => {
  async function listen(service: Partial<ControlService> = {}) {
    const controller = createMcpControllerServer({ service: service as ControlService, port: 0, accessToken: "diagnostics-test-secret" });
    controllers.push(controller);
    await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    const endpoint = new URL(`http://127.0.0.1:${(controller.server.address() as AddressInfo).port}/mcp`);
    return { controller, endpoint };
  }
  async function setup(service: Partial<ControlService> = {}) {
    const { controller, endpoint } = await listen(service);
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: "Bearer diagnostics-test-secret" } } });
    const client = new Client({ name: "owned-fixture", version: "1" });
    await client.connect(transport);
    return { controller, client, transport, endpoint };
  }
  it("observes protocol calls and distinguishes transport disconnect from DELETE", async () => {
    const { controller, client, transport, endpoint } = await setup();
    await client.listTools();
    await expect.poll(async () => (await controller.diagnosticsSnapshot() as { sseResponses: number }).sseResponses).toBe(1);
    const before = await controller.diagnosticsSnapshot() as { sessions: Array<{ lastClientRequestAt: string | null }> };
    expect(before.sessions[0].lastClientRequestAt).not.toBeNull();
    expect(JSON.stringify(before)).not.toContain(transport.sessionId);
    expect(JSON.stringify(before)).not.toContain("diagnostics-test-secret");
    await client.close();
    await expect.poll(async () => (await controller.diagnosticsSnapshot() as { openResponses: number }).openResponses).toBe(0);
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 1, lifetimeTimers: 1, operations: 0, sessions: [{ agentState: "unknown", transportState: "no-open-response" }] });
    const deleted = await fetch(endpoint, { method: "DELETE", headers: { Authorization: "Bearer diagnostics-test-secret", "Mcp-Session-Id": transport.sessionId! } });
    expect(deleted.status).toBe(200);
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 0, lifetimeTimers: 0, operations: 0, closeReasons: { "client-delete": 1 } });
  });
  it("keeps a handler counted after closure until its actual completion", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const installation = { principalId: "installation", principalKind: "installation" as const, credentialId: "installation-token", authenticationMethod: "installation_token" as const };
    const controller = createMcpControllerServer({ service: { execute: async () => { await pending; return {}; } } as unknown as ControlService, port: 0, accessToken: "unused",
      authentication: { mode: () => "token", authenticateInstallation: () => installation, anonymousInstallation: () => null } });
    controllers.push(controller);
    await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    const client = new Client({ name: "owned-fixture", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(controller.server.address() as AddressInfo).port}/mcp`),
      { requestInit: { headers: { Authorization: "Bearer wsi_diagnostics-fixture" } } }));
    const call = client.callTool({ name: "held_call", arguments: {} }).catch(() => undefined);
    await expect.poll(async () => (await controller.diagnosticsSnapshot() as { operations: number }).operations).toBe(1);
    await controller.closeSessions();
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 0, operations: 1, drainingSessions: 1, closeReasons: { "authentication-policy": 1 } });
    finish();
    await expect.poll(async () => (await controller.diagnosticsSnapshot() as { operations: number }).operations).toBe(0);
    await client.close(); await call;
  });
  it.each(["delete", "policy"] as const)("holds no claim handle or renewal timer when %s closes a session whose retired claim tools were called", async reason => {
    // The legacy claim tools and their session handles left this listener (D3-4/D3-5); claims renew on /mcp/operations.
    const { controller, client, transport } = await setup();
    for (const name of RETIRED_CLAIM_RUNTIME_TOOLS) {
      expect(await client.callTool({ name, arguments: { projectId, reservationId, worktreePath: "/code/web", reason: "owned race fixture", idempotencyKey: name, ttlSeconds: 30 } }))
        .toMatchObject(notFound(name));
    }
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 1, claims: 0, renewalTimers: 0, operations: 0 });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      if (reason === "delete") await transport.terminateSession();
      else await controller.closeSessions();
      await client.close();
      await expect.poll(async () => (await controller.diagnosticsSnapshot() as { openResponses: number }).openResponses).toBe(0);
      expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 0, drainingSessions: 0, claims: 0, renewalTimers: 0, lifetimeTimers: 0,
        sessions: [], automaticRenewals: 0, automaticRenewalFailures: 0 });
      expect(timers.mock.calls.filter(([, delay]) => delay === 10000)).toEqual([]);
    } finally {
      timers.mockRestore();
      await client.close();
    }
  });
  it("cleans a rejected initialize exactly once even before a session ID is assigned", async () => {
    const { controller, endpoint } = await listen();
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer diagnostics-test-secret", "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "owned-rejected-fixture", version: "1" } } }),
    });
    // A valid initialize envelope with an invalid Accept header reaches the
    // runtime's create/failed-init path, then is rejected by the real SDK.
    expect(response.status).toBe(406);
    expect(response.headers.get("mcp-session-id")).toBeNull();
    await response.text();
    await expect.poll(async () => (await controller.diagnosticsSnapshot() as { initializingSessions: number }).initializingSessions).toBe(0);
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ initializingSessions: 0, logicalSessions: 0, drainingSessions: 0, openResponses: 0, lifetimeTimers: 0, sessions: [], closeReasons: { "initialization-failed": 1 } });
    await controller.closeSessions();
    await controller.close();
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ closeReasons: { "initialization-failed": 1, "controller-shutdown": 0, "authentication-policy": 0 }, lifetimeTimers: 0 });
  });
  it("never records or answers a fragment of malformed JSON", async () => {
    const recorded: unknown[] = [];
    const controller = createMcpControllerServer({ service: {} as ControlService, port: 0, accessToken: "diagnostics-test-secret",
      onDiagnostic: (message, details) => { recorded.push({ message, details }); } });
    controllers.push(controller);
    await new Promise<void>(resolve => controller.server.listen(0, "127.0.0.1", resolve));
    const response = await fetch(`http://127.0.0.1:${(controller.server.address() as AddressInfo).port}/mcp`, {
      method: "POST", headers: { Authorization: "Bearer diagnostics-test-secret", "Content-Type": "application/json" }, body: "FAKE_MALFORMED_PAYLOAD" });
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("FAKE_MALFORMED_PAYLOAD");
    expect(JSON.stringify(recorded)).not.toContain("FAKE_MALFORMED_PAYLOAD");
    expect(JSON.stringify(recorded)).toContain("MCP request JSON is invalid.");
  });
  it("adds the shared budget's reading of the configured runtime, and null for an unavailable, failed or malformed one", async () => {
    const reading: McpCoordinationDiagnostics = {
      observedAt: "2026-12-20T12:00:00.000Z", slots: 3, limit: 64, ownerLimit: 32, largestOwnerSlots: 3,
      legacy: 1, pending: 0, live: 2, unused: 1, draining: 0, oldestUnusedSeconds: 5, firstUseSeconds: 120,
      limiter: { trackedOwners: 0, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
      attempts: { admitted: 3, rateRefused: 1, ownerRefused: 0, globalRefused: 0 },
    };
    const shared = vi.fn(async (): Promise<McpCoordinationDiagnostics | null> => reading);
    const operations = {
      supported: true, mint: vi.fn(), eligible: () => true, requestBudget: {}, resolveSession: vi.fn(), providerSessionEligibility: () => "eligible",
      runtime: { now: () => Date.now() }, registry: { get: () => undefined, idsOn: () => [] }, runner: {}, coordinationDiagnostics: shared,
    } as unknown as OperationsHttpRuntime;
    const controller = createMcpControllerServer({ service: {} as ControlService, port: 0, accessToken: "unused", operations });
    controllers.push(controller);
    // Before the legacy runtime loads: its lazy gauges beside the shared budget.
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ logicalSessions: 0, sessions: [], coordination: reading });
    for (const answer of [async () => null, async () => { throw new Error("owned read failure"); }, async () => ({ ...reading, credentialId: "credential-sentinel" })]) {
      shared.mockImplementationOnce(answer as never);
      const snapshot = await controller.diagnosticsSnapshot();
      expect(snapshot).toMatchObject({ logicalSessions: 0, coordination: null });
      expect(JSON.stringify(snapshot)).not.toContain("sentinel");
    }
    // A failure is not remembered. Without such a runtime the field is absent, not null.
    expect((await controller.diagnosticsSnapshot()).coordination).toEqual(reading);
    expect(shared).toHaveBeenCalledTimes(5);
    expect(await (await listen()).controller.diagnosticsSnapshot()).not.toHaveProperty("coordination");
  });
});
