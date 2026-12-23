// test-tier: heavy (network listeners)
import { knowledgeSchemas } from "@/shared/contracts/knowledge";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DashboardResponse, ProjectSnapshot } from "@/shared/contracts";
import type { ControlService } from "./control-service";
import { createMcpControllerServer, type McpControllerServer } from "./mcp-http-server";

const controllers: McpControllerServer[] = [];
/** Legacy project, identity and configuration handlers have no aliases. */
const RETIRED_TOOLS = [
  "get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees",
  "list_test_presets", "get_project_configuration", "set_project_environment", "list_environment_profiles",
  "save_environment_profile", "select_environment_profile", "delete_environment_profile", "list_test_environment_profiles",
  "save_test_environment_profile", "delete_test_environment_profile", "set_test_preset_timeout", "assign_test_preset_profile",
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
const snapshot: ProjectSnapshot = {
  project: {
    id: projectId,
    name: "Web",
    repositoryPath: "/code/web",
    port: 3000,
    godotWeb: null,
    selectedWorktreePath: "/code/web",
    createdAt: "2026-08-29T00:00:00.000Z",
    updatedAt: "2026-08-29T00:00:00.000Z",
  },
  runtime: {
    phase: "running",
    pid: 123,
    worktreePath: "/code/web",
    startedAt: "2026-08-29T00:00:00.000Z",
    error: null,
    failure: null,
    logs: [],
    resources: { status: "available", currentRssBytes: 128_000_000, peakRssBytes: 140_000_000, cpuPercent: 12.5, processCount: 3, sampledAt: "2026-08-29T00:00:05.000Z", sampleAgeSeconds: 0, warningThresholdBytes: null, history: [] },
  },
  storage: [{
    worktreePath: "/code/web",
    status: "available",
    totalBytes: 1_000_000,
    nextBytes: 400_000,
    nextCacheBytes: 300_000,
    nodeModulesBytes: 200_000,
    otherBytes: 400_000,
    measuredAt: "2026-08-30T08:00:00.000Z",
    topDirectories: [{ name: ".next", bytes: 400_000 }],
    history: [],
    error: null,
  }],
  testRuns: [],
  worktrees: [{
    path: "/code/web",
    head: "abc",
    shortHead: "abc",
    branch: "main",
    detached: false,
    locked: false,
    prunable: false,
    dirty: false,
  }],
};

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
    // family (D3-2c) and the project lifecycle writes (D3-3b). A scoped session without Vault or remote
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

  it("authenticates clients, exposes project tools, and never presents a lease or reaches a retired claim or runtime path", async () => {
    const capacity = { enabled: true, limit: 2, used: 1, available: 1, holders: [{ projectId, projectName: "Web", phase: "running" as const }] };
    const testQueue = { limit: 1, running: 0, queued: 0 };
    const dashboard = vi.fn(async (): Promise<DashboardResponse> => ({ projects: [snapshot], capacity, testQueue }));
    const projectSummaries = vi.fn(() => [{ project: snapshot.project, runtime: snapshot.runtime }]);
    const projectSnapshot = vi.fn(async () => snapshot);
    const waitForStatusChange = vi.fn(() => ({ changed: false, epoch: "epoch", cursor: "run-cursor", retryAfterMs: 1000 }));
    const queuedRun = { id: "f70af07d-d065-41a7-8918-c61ca5a2b833", phase: "queued" as const };
    const enqueueTest = vi.fn(async () => queuedRun);
    const testRun = vi.fn(() => queuedRun);
    const cancelTest = vi.fn(() => ({ ...queuedRun, phase: "cancelled" as const }));
    const compactTestRunStatus = vi.fn(() => ({ schemaVersion: 1, epoch: "epoch", cursor: "run-cursor", observedAt: "2026-09-08T00:00:00.000Z", retryAfterMs: 1000, status: { runId: queuedRun.id } }));
    const service = {
      dashboard,
      projectSummaries,
      serverCapacity: vi.fn(() => capacity),
      testQueueStatus: vi.fn(() => testQueue),
      projectSnapshot,
      enqueueTest,
      testRun,
      cancelTest,
      compactTestRunStatus,
      runtimeLogs: vi.fn(() => ({ projectId, lines: ["ready"], retainedLines: 1, truncated: false })),
      waitForStatusChange,
    } as unknown as ControlService;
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
    expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
      "get_server_capacity",
      "get_test_queue",
      "get_runtime_logs",
      "get_project_storage",
      "run_test",
      "get_test_run",
      "list_test_runs",
      "get_test_run_summary",
      "get_test_metrics",
      "compare_test_runs",
      "get_test_run_status",
      "wait_for_status_change",
      "cancel_test_run",
      "configure_godot_web",
      "get_web_export_status",
      "rebuild_web_export",
    ]);

    const capacityResult = await client.callTool({ name: "get_server_capacity", arguments: {} });
    const capacityText = (capacityResult as { content: Array<{ type: "text"; text: string }> }).content[0].text;
    expect(JSON.parse(capacityText)).toMatchObject({ enabled: true, limit: 2, used: 1, available: 1 });

    const testQueueResult = await client.callTool({ name: "get_test_queue", arguments: {} });
    const testQueueText = (testQueueResult as { content: Array<{ type: "text"; text: string }> }).content[0].text;
    expect(JSON.parse(testQueueText)).toEqual(testQueue);

    // Retired project and configuration tools must not fall through to a snapshot read.
    const snapshots = projectSnapshot.mock.calls.length;
    for (const name of RETIRED_TOOLS) expect(await client.callTool({ name, arguments: { projectId } })).toMatchObject(notFound(name));
    expect(projectSnapshot).toHaveBeenCalledTimes(snapshots);
    expect(projectSummaries).not.toHaveBeenCalled();
    expect(dashboard).not.toHaveBeenCalled();
    // Only the capacity and queue views stay as resources; the project URIs and both templates are gone.
    expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual(["worktree-switcher://capacity", "worktree-switcher://tests/queue"]);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
    for (const uri of ["worktree-switcher://projects", `worktree-switcher://projects/${projectId}/status`, `worktree-switcher://projects/${projectId}/worktrees`]) {
      await expect(client.readResource({ uri })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(`Resource ${uri} not found`) });
    }
    const capacityResource = await client.readResource({ uri: "worktree-switcher://capacity" });
    expect(JSON.parse((capacityResource.contents[0] as { text: string }).text)).toMatchObject({ enabled: true, limit: 2, used: 1, available: 1 });
    expect(projectSummaries).not.toHaveBeenCalled();
    // D3-3c: the legacy wait keeps only its run target, bound to this session's owner; project.wait replaces the project one.
    const waitTool = (await client.listTools()).tools.find(tool => tool.name === "wait_for_status_change")!;
    expect(waitTool.inputSchema).toMatchObject({ required: ["runId", "cursor"], additionalProperties: false });
    expect(Object.keys(waitTool.inputSchema.properties ?? {}).sort()).toEqual(["cursor", "runId", "timeoutMs"]);
    const waited = await client.callTool({ name: "wait_for_status_change", arguments: { runId: queuedRun.id, cursor: "run-cursor", timeoutMs: 10 } });
    expect(waited.isError).toBeFalsy();
    expect(JSON.stringify(waited)).toContain("run-cursor");
    expect(waitForStatusChange).toHaveBeenCalledWith({ runId: queuedRun.id, cursor: "run-cursor", timeoutMs: 10 }, expect.stringMatching(/^agent:mcp:/), expect.anything());
    const waitsBefore = waitForStatusChange.mock.calls.length;
    // The retired project target fails input validation, alone or beside a run: never a dispatch.
    for (const args of [{ projectId, cursor: "project-cursor", timeoutMs: 10 }, { projectId, runId: queuedRun.id, cursor: "run-cursor", timeoutMs: 10 }]) {
      const refused = await client.callTool({ name: "wait_for_status_change", arguments: args });
      expect(refused).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringContaining("Input validation error") }] });
    }
    expect(waitForStatusChange).toHaveBeenCalledTimes(waitsBefore);

    await client.callTool({
      name: "run_test",
      arguments: { projectId, worktreePath: "/code/web", presetId: "node:test", idempotencyKey: "test-job-1" },
    });
    expect(enqueueTest).toHaveBeenCalledWith(projectId, "/code/web", "node:test", {
      owner: expect.stringMatching(/^agent:mcp:/), leaseToken: undefined,
    }, "test-job-1", undefined);
    await client.callTool({
      name: "run_test",
      arguments: { projectId, worktreePath: "/code/web", presetId: "node:qa", idempotencyKey: "test-job-args", args: ["--viewport", "mobile"] },
    });
    expect(enqueueTest).toHaveBeenLastCalledWith(projectId, "/code/web", "node:qa", {
      owner: expect.stringMatching(/^agent:mcp:/), leaseToken: undefined,
    }, "test-job-args", ["--viewport", "mobile"]);
    const enqueued = enqueueTest.mock.calls.length;
    for (const args of [[], [""], "--diff", Array.from({ length: 33 }, () => "--a")]) {
      const refused = await client.callTool({
        name: "run_test",
        arguments: { projectId, worktreePath: "/code/web", presetId: "node:qa", idempotencyKey: "test-job-bad-args", args },
      });
      expect(refused.isError).toBe(true);
    }
    expect(enqueueTest).toHaveBeenCalledTimes(enqueued);
    const compactEnqueue = await client.callTool({
      name: "run_test",
      arguments: { projectId, worktreePath: "/code/web", presetId: "node:test", idempotencyKey: "test-job-compact", responseMode: "compact" },
    });
    expect(JSON.stringify(compactEnqueue)).toContain("run-cursor");
    await client.callTool({ name: "get_test_run", arguments: { runId: queuedRun.id } });
    expect(testRun).toHaveBeenCalledWith(queuedRun.id);
    await client.callTool({ name: "cancel_test_run", arguments: { runId: queuedRun.id } });
    expect(cancelTest).toHaveBeenCalledWith(queuedRun.id, { owner: expect.stringMatching(/^agent:mcp:/) });

    const compactRun = await client.callTool({ name: "get_test_run_status", arguments: { runId: queuedRun.id } });
    expect(JSON.stringify(compactRun)).toContain("run-cursor");
    const storageResult = await client.callTool({ name: "get_project_storage", arguments: { projectId } });
    const storageText = (storageResult as { content: Array<{ type: "text"; text: string }> }).content[0].text;
    expect(JSON.parse(storageText)[0]).toMatchObject({ worktreePath: "/code/web", nextCacheBytes: 300_000 });

    // The claim and runtime tools left this listener (D3-4/D3-5): unknown tools, with the arguments they once accepted,
    // that leave no claim handle or renewal timer in the session.
    for (const name of RETIRED_CLAIM_RUNTIME_TOOLS) {
      expect(await client.callTool({ name, arguments: {
        projectId, reservationId, worktreePath: "/code/web", reason: "Run tests", idempotencyKey: `retired-${name}`, ttlSeconds: 30, responseMode: "compact",
      } }), name).toMatchObject(notFound(name));
    }
    expect(await controller.diagnosticsSnapshot()).toMatchObject({ claims: 0, renewalTimers: 0 });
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
    const { controller, client } = await setup({ serverCapacity: async () => { await pending; return { enabled: false, limit: 0, used: 0, available: 0, holders: [] }; } } as unknown as Partial<ControlService>);
    const call = client.callTool({ name: "get_server_capacity", arguments: {} }).catch(() => undefined);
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
});
