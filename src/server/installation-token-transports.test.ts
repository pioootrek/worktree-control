import { unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SqliteStateStore } from "./sqlite-store";
import { AuthenticationService } from "./modules/authentication";
import { IdentityService } from "./modules/identity";
import { AgentTokenVerifier } from "./modules/operations";
import { ControlService } from "./control-service";
import { ProcessManager } from "./process-manager";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { EventStream } from "./events";
import { authenticationAdminHandler } from "./authentication-admin";
import type { AppPaths } from "./paths";
import { runKnowledgeCommand } from "../cli/knowledge-management";
import { IDENTITY_REMOVED, removedCommandRefusal } from "../cli/help";
import { writeServiceAccess } from "../cli/service-access";
import { scopedAgent } from "./infrastructure/sqlite/fixtures/token-mode-identity";
import { legacyAgentTokens } from "./legacy-agent-token-fixture";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";

const cleanups: Array<() => void | Promise<void>> = [];
/** The identity and project reads that left every legacy /mcp mode with the project family (D3-1e), with no alias. */
const RETIRED_TOOLS = ["get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees"] as const;
/** The legacy claim and runtime tools, retired with the joint claim and runtime cutover (D3-4/D3-5): the `claim_*` and `runtime_*` tools of `/mcp/operations` replace them. */
const RETIRED_CLAIM_RUNTIME_TOOLS = ["claim_project", "renew_project_claim", "release_project_claim", "start_project", "restart_project", "stop_project"] as const;
/** Their HTTP routes: `/api/operations/claim.*`, `runtime.*` and `runtime.metrics` replace them. */
const RETIRED_CLAIM_RUNTIME_PATHS = ["/api/runtime/mutate", "/api/metrics", "/api/projects/registration/operation", "/api/projects/registration/reservation"] as const;
const RETIRED_URIS = (projectId: string) => ["worktree-switcher://projects", `worktree-switcher://projects/${projectId}/status`, `worktree-switcher://projects/${projectId}/worktrees`];
const notFoundTool = (name: string) => ({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
/** Each retired read is an unknown tool for this client. */
async function expectRetiredTools(client: Client, projectId: string) {
  const names = (await client.listTools()).tools.map(({ name }) => name);
  for (const name of [...RETIRED_TOOLS, ...RETIRED_CLAIM_RUNTIME_TOOLS,
    "list_test_presets", "get_project_configuration", "set_project_environment", "list_environment_profiles", "save_environment_profile",
    "select_environment_profile", "delete_environment_profile", "list_test_environment_profiles", "save_test_environment_profile",
    "delete_test_environment_profile", "assign_test_preset_profile", "set_test_preset_timeout",
    // The test tools and the shared wait left with the test-run operations (D3-7).
    "run_test", "get_test_run", "get_test_run_status", "get_test_run_summary", "cancel_test_run", "list_test_runs", "get_test_metrics",
    "compare_test_runs", "get_test_queue", "wait_for_status_change",
    // The last ordinary tools left with the system operations (D3-8a).
    "get_runtime_logs", "get_project_storage", "get_server_capacity", "configure_godot_web", "get_web_export_status", "rebuild_web_export"]) {
    expect(names).not.toContain(name);
    expect(await client.callTool({ name, arguments: { projectId } })).toMatchObject(notFoundTool(name));
  }
}
/** Installation authority keeps no resource and no template: the lists are empty and every former URI is unknown. */
async function expectInstallationResources(client: Client, projectId: string) {
  expect((await client.listResources()).resources).toEqual([]);
  expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
  for (const uri of ["worktree-switcher://capacity", "worktree-switcher://tests/queue", ...RETIRED_URIS(projectId)]) {
    await expect(client.readResource({ uri })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(`Resource ${uri} not found`) });
  }
}
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(mode: "token" | "open" = "token") {
  const directory = mkdtempSync(join(tmpdir(), "installation-token-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "index.html"), "<title>Dashboard</title>");
  const databasePath = join(directory, "state.sqlite3");
  const store = new SqliteStateStore(databasePath);
  cleanups.push(() => store.close());
  const configuration = new AuthenticationService(store);
  const installationToken = configuration.generateToken("test").token;
  // The Knowledge project and a read-only scoped agent are seeded in token mode (the default of a fresh
  // installation) by its installation token, before the mode under test is selected. No transport under
  // test creates them: the project's write path is `project.create` on the operations surface.
  const setupActor = configuration.authenticateInstallation(installationToken)!;
  const setupIdentity = new IdentityService(store, undefined, undefined, undefined, configuration);
  const project = setupIdentity.createKnowledgeProject({ name: "Shared" }, setupActor);
  const agent = scopedAgent(store, { identity: setupIdentity, installation: setupActor }, { id: "reader-agent", projectId: project.id, permissions: ["knowledge:read", "attachments:read"], label: "reader" });
  const { token: agentToken, credential: agentCredential } = agent;
  configuration.setMode(mode, "test");
  const authentication = new AuthenticationService(store);
  const identity = new IdentityService(store, undefined, undefined, undefined, authentication);

  const events = new EventStream();
  cleanups.push(() => events.close());
  // D3-3b: no Knowledge application; the legacy routes and tools serve no Knowledge operation.
  const git = { list: vi.fn(async () => []) };
  const service = new ControlService(store, git as never, new ProcessManager());
  const web = createControllerServer({
    service, identity, authentication, events, webRoot: directory,
    host: "127.0.0.1", port: 0, accessToken: "pairing",
    mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }),
  });
  const mcp = createMcpControllerServer({ service, identity, authentication, port: 0, accessToken: "legacy-mcp" });
  for (const controller of [web, mcp]) {
    await new Promise<void>((resolve) => controller.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => controller.close());
  }
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  const endpoint = new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`);
  /** The retired envelope (D3-3b) with a body its old handler accepted, so only the route decides the answer. */
  const knowledgeCall = (token: string | null, operation: string, input: unknown) => fetch(`${base}/api/knowledge`, {
    method: "POST",
    headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), "Content-Type": "application/json" },
    body: JSON.stringify({ operation, input }),
  });
  /** The retired identity administration route (D3-3b), likewise. */
  const admin = (token: string | null, body: unknown) => fetch(`${base}/api/identity/admin`, {
    method: "POST", headers: { ...(token === null ? {} : { Authorization: `Bearer ${token}` }), "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const mcpClient = async (token: string) => {
    const client = new Client({ name: "installation-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanups.push(() => client.close());
    return client;
  };
  // A running controller the CLI could discover; the database path must never be opened offline.
  const cliPaths = { serviceAccessPath: join(directory, "access.json"), databasePath: join(directory, "never-open.sqlite3"), controllerLockPath: join(directory, "never-lock") } as AppPaths;
  writeServiceAccess(cliPaths.serviceAccessPath, { pid: process.pid, startedAt: new Date().toISOString(), version: "test", dashboardEndpoint: base, mcpEndpoint: endpoint.href, accessUrl: base, logDirectory: directory });
  /** `knowledge <args>` of the operator CLI: the local import command, which reads no credential. */
  const cli = async (args: string[]) => {
    const output: string[] = [];
    await runKnowledgeCommand(args, cliPaths, { write: (line) => output.push(line) });
    return output;
  };
  /** Input the retired lifecycle writes once accepted: the current revision under a fresh key. */
  let probes = 0;
  const lifecycle = () => ({ projectId: project.id, expectedRevision: store.getKnowledgeProject(project.id)!.revision, idempotencyKey: `retired-${++probes}` });
  /** History of project lifecycle writes only, not of the seeded project creation. */
  const lifecycleHistory = () => {
    const database = unmanagedFixtureDatabase(databasePath, { readonly: true });
    try {
      return database.prepare("SELECT operation, principal_id, authentication_method FROM knowledge_history WHERE record_kind = 'project' AND operation IN ('archived', 'updated', 'linked', 'unlinked') ORDER BY id").all();
    } finally { database.close(); }
  };
  const knowledgeProjects = () => store.listKnowledgeProjects(null, 100, 0).items;
  return { store, service, web, databasePath, directory, authentication, identity, project, agent, agentToken, agentCredential, installationToken, base, endpoint, knowledgeCall, admin, mcpClient, mcp, events, cli, cliPaths, lifecycle, lifecycleHistory, knowledgeProjects };
}

/**
 * The project lifecycle writes, the last names of both legacy Knowledge surfaces, retired with them (D3-3b):
 * `project.archive`, `project.restore`, `registration.attach` and `registration.move` replace them.
 */
const RETIRED_LIFECYCLE = ["archive_project", "restore_project", "link_runtime"] as const;
/**
 * Every Knowledge name the legacy routes once served: thread creation, the two project reads and the 26
 * content operations (D3-2b), the five attachment operations (D3-2c, declared here by hand) and the
 * lifecycle writes (D3-3b).
 */
const RETIRED_KNOWLEDGE = ["create_thread", "project", "projects", ...knowledgeContentNames,
  "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment", ...RETIRED_LIFECYCLE] as const;
/** Every identity administration action the route or command once served; the last one was create-knowledge-project. */
const retiredAdministration = (f: Awaited<ReturnType<typeof setup>>) => [
  { action: "list-knowledge-grants", principalId: f.agent.id },
  { action: "grant-knowledge", principalId: f.agent.id, projectId: f.project.id, permissions: ["knowledge:read", "knowledge:write"] },
  { action: "revoke-knowledge-grant", principalId: f.agent.id, projectId: f.project.id },
  { action: "set-knowledge-role", principalId: f.agent.id, projectId: f.project.id, role: "reader", expectedRevision: 0 },
  { action: "issue-agent-token", principalId: f.agent.id, label: "escalation" },
  { action: "revoke-token", credentialId: f.agentCredential.id },
  { action: "issue-runtime-credential", principalId: f.agent.id, label: "escalation", projects: [{ projectId: f.project.id, actions: ["projects:read"] }] },
  { action: "rotate-runtime-credential", credentialId: f.agentCredential.id },
  { action: "create-knowledge-project", name: "Retained" },
];

describe("installation token mode across transports", () => {
  it("accepts only the installation token for the runtime API and rejects legacy secrets", async () => {
    const f = await setup();
    // `GET /api/dashboard` is the runtime API probe.
    const dashboard = (headers: Record<string, string>) => fetch(`${f.base}/api/dashboard`, { headers });

    expect((await dashboard({ "X-Worktree-Control-Token": f.installationToken })).status).toBe(200);
    // Pre-rename header name, accepted during the transition.
    expect((await dashboard({ "X-Worktree-Switcher-Token": f.installationToken })).status).toBe(200);
    expect((await dashboard({ "X-Worktree-Switcher-Token": "pairing" })).status).toBe(401);
    expect((await dashboard({ Authorization: `Bearer ${f.installationToken}` })).status).toBe(200);
    expect((await dashboard({ "X-Worktree-Control-Token": "pairing" })).status).toBe(401);
    expect((await dashboard({ Authorization: `Bearer ${f.agentToken}` })).status).toBe(401);
    expect((await dashboard({ "X-Worktree-Control-Token": `${f.installationToken.slice(0, -1)}${f.installationToken.endsWith("0") ? "1" : "0"}` })).status).toBe(401);
    const bootstrap = await fetch(`${f.base}/api/identity/bootstrap`, {
      method: "POST", headers: { "X-Worktree-Control-Token": "pairing", "Content-Type": "application/json" }, body: "{}",
    });
    expect(bootstrap.status).toBe(401);
  });

  it("answers the retired Knowledge envelope and identity administration with a terminal 404 for the installation authority too, before authentication and with no effect (D3-3b)", async () => {
    const f = await setup();
    expect(RETIRED_KNOWLEDGE).toHaveLength(37);
    expect(new Set(RETIRED_KNOWLEDGE).size).toBe(37);
    const before = f.store.getKnowledgeProject(f.project.id);
    const projects = f.knowledgeProjects();
    const grants = f.store.listKnowledgeProjectGrants(f.agent.id);
    expect(grants).toEqual([expect.objectContaining({ projectId: f.project.id })]);
    expect([...grants[0]!.permissions].sort()).toEqual(["attachments:read", "knowledge:read"]);
    const credentials = f.store.listPrincipalCredentials(f.agent.id);
    expect(credentials).toEqual([expect.objectContaining({ id: f.agentCredential.id, kind: "agent_token", status: "active" })]);
    // Observe the bearer check and the only usage writer without replacing them.
    const authenticateBearer = vi.spyOn(f.identity, "authenticateBearer");
    const usage = vi.spyOn(f.store, "recordCredentialUsed");
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    // Every Knowledge name, the lifecycle writes with the current revision: one answer for the installation, the reader and no credential.
    for (const operation of RETIRED_KNOWLEDGE) for (const token of [f.installationToken, f.agentToken, null]) {
      const input = (RETIRED_LIFECYCLE as readonly string[]).includes(operation) ? { ...f.lifecycle(), runtimeProjectId: null } : { projectId: f.project.id };
      const retired = await f.knowledgeCall(token, operation, input);
      expect(retired.status, operation).toBe(404);
      expect(await retired.json(), operation).toEqual({ code: "not_found" });
    }
    // The legacy grant and role administration (D3-1b), the agent token and runtime credential administration
    // (D3-1c, rows 11.8, 11.10, 11.21 and 11.22) and the last action, create-knowledge-project (D3-3b, replaced by
    // project.create): the route is gone for every caller, the anonymous one included, before any read or write.
    for (const body of retiredAdministration(f)) for (const token of [f.installationToken, f.agentToken, null]) {
      const response = await f.admin(token, body);
      expect(response.status, body.action).toBe(404);
      const text = await response.text();
      expect(JSON.parse(text), body.action).toEqual({ code: "not_found" });
      expect(text).not.toContain("wts_");
    }
    // `GET /api/identity` and `POST /api/runtime/read` were retired earlier (D3-1e, rows 11.1 and 1.1), the legacy
    // claim and runtime routes with the joint cutover (D3-4/D3-5): the same terminal 404 for this authority, with no describe call.
    for (const path of ["/api/identity", "/api/runtime/read", ...RETIRED_CLAIM_RUNTIME_PATHS]) for (const method of ["GET", "POST"]) {
      const retired = await fetch(`${f.base}${path}`, { method, headers: { Authorization: `Bearer ${f.installationToken}`, "X-Worktree-Control-Token": f.installationToken } });
      expect(retired.status, `${method} ${path}`).toBe(404);
      expect(await retired.json(), `${method} ${path}`).toEqual({ code: "not_found" });
    }
    expect(authenticateBearer).not.toHaveBeenCalled();
    expect(usage).not.toHaveBeenCalled();
    expect(describeIdentity).not.toHaveBeenCalled();
    for (const spy of [authenticateBearer, usage, describeIdentity]) spy.mockRestore();
    expect(f.store.getKnowledgeProject(f.project.id)).toEqual(before);
    expect(f.knowledgeProjects()).toEqual(projects);
    expect(f.store.listKnowledgeProjectGrants(f.agent.id)).toEqual(grants);
    expect(f.store.listKnowledgeRoleBindings(f.agent.id)).toEqual([]);
    expect(f.store.listPrincipalCredentials(f.agent.id)).toEqual(credentials);
    expect(f.store.listRuntimeCredentialScopes(f.agentCredential.id)).toEqual([]);
    expect(f.lifecycleHistory()).toEqual([]);
    // Positive control: the same token still authenticates the runtime API on this listener.
    expect((await fetch(`${f.base}/api/dashboard`, { headers: { Authorization: `Bearer ${f.installationToken}` } })).status).toBe(200);
  });

  it("opens an MCP session without tools for the installation token, lists no tool for any session and rejects the legacy MCP token", async () => {
    const f = await setup();
    const client = await f.mcpClient(f.installationToken);
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    // D3-8a: without a vault or remote verification the installation session has no tool; its list is empty, not unknown.
    expect((await client.listTools()).tools).toEqual([]);
    // Every Knowledge tool left this listener, the lifecycle writes last (D3-2b, D3-2c, D3-3b): an unknown tool, never a dispatch.
    const lifecycle = { ...f.lifecycle(), runtimeProjectId: null };
    for (const name of RETIRED_KNOWLEDGE.map(operation => `knowledge_${operation}`)) {
      expect(await client.callTool({ name, arguments: lifecycle }), name).toMatchObject(notFoundTool(name));
    }
    await expectRetiredTools(client, randomUUID());
    await expectInstallationResources(client, randomUUID());

    const legacy = await fetch(f.endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer legacy-mcp", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legacy", version: "1" } } }),
    });
    expect(legacy.status).toBe(401);
    // The read-only Knowledge agent still opens a session, but this listener registers nothing for it: every tool and
    // resource method is unknown, the retired Knowledge tools, project reads and URIs included.
    const scoped = await f.mcpClient(f.agentToken);
    await expect(scoped.listTools()).rejects.toMatchObject({ code: -32601 });
    for (const name of [...RETIRED_KNOWLEDGE.map(operation => `knowledge_${operation}`), ...RETIRED_TOOLS, ...RETIRED_CLAIM_RUNTIME_TOOLS,
    "list_test_presets", "get_project_configuration", "set_project_environment", "list_environment_profiles", "save_environment_profile",
    "select_environment_profile", "delete_environment_profile", "list_test_environment_profiles", "save_test_environment_profile",
    "delete_test_environment_profile", "assign_test_preset_profile", "set_test_preset_timeout",
    // The test tools and the shared wait left with the test-run operations (D3-7).
    "run_test", "get_test_run", "get_test_run_status", "get_test_run_summary", "cancel_test_run", "list_test_runs", "get_test_metrics",
    "compare_test_runs", "get_test_queue", "wait_for_status_change",
    // The last ordinary tools left with the system operations (D3-8a).
    "get_runtime_logs", "get_project_storage", "get_server_capacity", "configure_godot_web", "get_web_export_status", "rebuild_web_export"]) {
      await expect(scoped.callTool({ name, arguments: lifecycle }), name).rejects.toMatchObject({ code: -32601 });
    }
    await expect(scoped.listResources()).rejects.toMatchObject({ code: -32601 });
    await expect(scoped.listResourceTemplates()).rejects.toMatchObject({ code: -32601 });
    for (const uri of RETIRED_URIS(randomUUID())) await expect(scoped.readResource({ uri })).rejects.toMatchObject({ code: -32601 });
    expect(describeIdentity).not.toHaveBeenCalled();
    expect(f.lifecycleHistory()).toEqual([]);
  });

  it("refuses an unexpired account token over HTTP and MCP in token mode before any use, while the better-auth verifier still accepts it (OPEN-19)", async () => {
    const f = await setup();
    // An agent holding a token exactly as account.token_issue stores it: the `wts_` wire format, the plain SHA-256
    // of the whole token, the same store writer, active and unexpired, with a read grant on the project.
    const accountAgent = randomUUID(), tokenId = randomUUID(), accountToken = `wts_${tokenId}_${randomBytes(32).toString("hex")}`;
    f.store.savePrincipal({ id: accountAgent, kind: "agent", status: "active" }, "fixture");
    f.store.saveKnowledgeProjectGrant({ principalId: accountAgent, projectId: f.project.id, permissions: ["knowledge:read"], revokedAt: null }, "fixture");
    f.store.accountAdministration().issueToken({
      accountId: accountAgent, tokenId, label: "account", verifierHash: createHash("sha256").update(accountToken, "utf8").digest("hex"),
      expiresAt: "2999-01-01T00:00:00.000Z", at: new Date().toISOString(), author: { principalId: "installation", authenticationMethod: "installation_token" },
    });
    // The runtime API is the installation's alone; the retired Knowledge and identity routes answer before authentication.
    const runtime = await fetch(`${f.base}/api/dashboard`, { headers: { Authorization: `Bearer ${accountToken}` } });
    expect(runtime.status).toBe(401);
    const retired = await f.knowledgeCall(accountToken, "archive_project", f.lifecycle());
    expect(retired.status).toBe(404);
    expect(await retired.json()).toEqual({ code: "not_found" });
    expect((await f.admin(accountToken, { action: "create-knowledge-project", name: "Account" })).status).toBe(404);
    const initialize = await fetch(f.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${accountToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "account", version: "1" } } }),
    });
    expect(initialize.status).toBe(401);
    // Refused before usage: the credential is untouched, still active and never marked used.
    expect(f.store.getCredentialForAuthentication(tokenId)).toMatchObject({ status: "active", revokedAt: null, lastUsedAt: null });
    // Positive controls in the same token-mode controller: the synthetic agent opens an MCP session (an authenticated
    // session with nothing registered for it), and the installation reaches the runtime API.
    const agentSession = await f.mcpClient(f.agentToken);
    await expect(agentSession.listTools()).rejects.toMatchObject({ code: -32601 });
    expect((await fetch(`${f.base}/api/dashboard`, { headers: { Authorization: `Bearer ${f.installationToken}` } })).status).toBe(200);
    // The same rows under the shared better-auth agent verifier: the account token is valid, the synthetic one is not.
    const betterAuth = new AgentTokenVerifier({ reader: f.store.machineCredentialReader(), now: () => Date.now() });
    expect(betterAuth.verify("agent_token", accountToken)).toMatchObject({ identity: { path: "agent_token", credentialId: tokenId } });
    expect(betterAuth.verify("agent_token", f.agentToken)).toBeNull();
  });

  it("invalidates the previous installation token immediately after rotation", async () => {
    const f = await setup();
    const actor = f.authentication.authenticateInstallation(f.installationToken)!;
    const rotated = f.authentication.rotateToken("test").token;

    expect((await fetch(`${f.base}/api/dashboard`, { headers: { "X-Worktree-Control-Token": f.installationToken } })).status).toBe(401);
    expect((await fetch(`${f.base}/api/dashboard`, { headers: { "X-Worktree-Control-Token": rotated } })).status).toBe(200);
    // Long-lived consumers such as SSE filters recheck the actor and lose knowledge access at once.
    expect(() => f.identity.authorizeKnowledge(actor, f.project.id, "knowledge:read")).toThrow("Nieprawidłowe lub nieaktywne poświadczenie.");
  });

  it("requires no credentials in open mode, serves the anonymous installation authority on the runtime surfaces and keeps the retired routes and tools closed", async () => {
    const f = await setup("open");
    const opened = await fetch(`${f.base}/api/dashboard`);
    expect(opened.status).toBe(200);
    const dashboard = await opened.json() as { authentication: { mode: string; listen: string } };
    expect(dashboard.authentication).toEqual({ mode: "open", listen: "127.0.0.1:0" });
    // Grants were never a boundary for anonymous callers, and the retired Knowledge envelope and identity
    // administration are no fallback for them either: the same terminal 404, with or without an ignored credential.
    const before = f.store.getKnowledgeProject(f.project.id);
    const projects = f.knowledgeProjects();
    for (const token of [null, f.agentToken]) {
      for (const operation of RETIRED_LIFECYCLE) {
        const retired = await f.knowledgeCall(token, operation, { ...f.lifecycle(), runtimeProjectId: null });
        expect(retired.status, operation).toBe(404);
        expect(await retired.json(), operation).toEqual({ code: "not_found" });
      }
      expect((await f.knowledgeCall(token, "create_task", {
        projectId: f.project.id, title: "Anonymous task", description: "Open mode", idempotencyKey: "open-task",
      })).status).toBe(404);
      expect((await f.admin(token, { action: "create-knowledge-project", name: "Anonymous" })).status).toBe(404);
    }
    expect(f.store.getKnowledgeProject(f.project.id)).toEqual(before);
    expect(f.knowledgeProjects()).toEqual(projects);
    // Owner bootstrap was removed (D3-1a): open mode serves no such endpoint, and never issues an owner session.
    const bootstrap = await fetch(`${f.base}/api/identity/bootstrap`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(bootstrap.status).toBe(404);
    expect(JSON.stringify(await bootstrap.json())).not.toContain("token");
    // Open mode once described the anonymous installation on `GET /api/identity`. Both retired routes
    // are now the same terminal 404 for an anonymous caller and for any ignored credential.
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    const retiredHeaders: Record<string, string>[] = [{}, { Authorization: `Bearer ${f.agentToken}` }];
    for (const path of ["/api/identity", "/api/runtime/read", ...RETIRED_CLAIM_RUNTIME_PATHS]) for (const headers of retiredHeaders) {
      const retired = await fetch(`${f.base}${path}`, { headers });
      expect(retired.status, path).toBe(404);
      expect(await retired.json(), path).toEqual({ code: "not_found" });
    }
    expect(describeIdentity).not.toHaveBeenCalled();
    describeIdentity.mockRestore();

    const client = new Client({ name: "anonymous", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(f.endpoint));
    cleanups.push(() => client.close());
    expect((await client.listTools()).tools).toEqual([]);
    for (const name of RETIRED_LIFECYCLE.map(operation => `knowledge_${operation}`)) {
      expect(await client.callTool({ name, arguments: { ...f.lifecycle(), runtimeProjectId: null } }), name).toMatchObject(notFoundTool(name));
    }
    await expectRetiredTools(client, randomUUID());
    await expectInstallationResources(client, randomUUID());

    expect(f.lifecycleHistory()).toEqual([]);

    const anonymous = f.authentication.anonymousInstallation()!;
    f.authentication.setMode("token", "test");
    expect((await fetch(`${f.base}/api/dashboard`)).status).toBe(200);
    await f.mcp.close(); await f.web.close(); await f.service.shutdown();
    const nextStore = new SqliteStateStore(f.databasePath);
    cleanups.push(() => nextStore.close());
    const nextAuth = new AuthenticationService(nextStore);
    const nextIdentity = new IdentityService(nextStore, undefined, undefined, undefined, nextAuth);
    expect(nextAuth.anonymousInstallation()).toBeNull();
    expect(() => nextIdentity.authorizeKnowledge(anonymous, f.project.id, "knowledge:read")).toThrow("Nieprawidłowe lub nieaktywne poświadczenie.");
    const nextWeb = createControllerServer({ service: f.service, authentication: nextAuth, identity: nextIdentity,
      events: f.events, webRoot: ".", host: "127.0.0.1", port: 0, accessToken: "pairing",
      mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
    await new Promise<void>(resolve => nextWeb.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => nextWeb.close());
    expect((await fetch(`http://127.0.0.1:${(nextWeb.server.address() as AddressInfo).port}/api/dashboard`)).status).toBe(401);
  });

  it.each(["open", "token"] as const)("refuses the retired Knowledge lifecycle and identity CLI commands against a %s-mode controller before any credential, request or store (D3-3b)", async mode => {
    const f = await setup(mode);
    const before = f.store.getKnowledgeProject(f.project.id);
    const projects = f.knowledgeProjects();
    const fetches = vi.spyOn(globalThis, "fetch");
    try {
      // Each lifecycle name names its replacement on the operations command; the input is one the old route accepted.
      const replacements: Record<(typeof RETIRED_LIFECYCLE)[number], string> = {
        archive_project: "knowledge archive_project was removed. Use: projects archive",
        restore_project: "knowledge restore_project was removed. Use: projects restore",
        link_runtime: "knowledge link_runtime was removed. Use: projects attach",
      };
      for (const operation of RETIRED_LIFECYCLE) {
        await expect(f.cli([operation, "--json", JSON.stringify({ ...f.lifecycle(), runtimeProjectId: null })]), operation).rejects.toThrow(replacements[operation]);
        await expect(f.cli([operation]), operation).rejects.toThrow(replacements[operation]);
      }
      // The identity command left with its last action (D3-3b); the token and runtime credential commands (D3-1c)
      // and the grant commands (D3-1b) went before it. The CLI entry refuses the whole command with this answer.
      for (const command of [
        ["create-knowledge-project", "--name", "Open CLI"],
        ["grant-knowledge", "--principal-id", f.agent.id, "--project-id", f.project.id, "--permissions", "knowledge:read"],
        ["list-knowledge-grants", "--principal-id", f.agent.id],
        ["issue-agent-token", "--principal-id", f.agent.id, "--label", "cli"],
        ["revoke-token", "--credential-id", f.agentCredential.id],
        ["issue-runtime-credential", "--principal-id", f.agent.id, "--label", "cli", "--projects-json", JSON.stringify([{ projectId: f.project.id, actions: ["projects:read"] }])],
        ["rotate-runtime-credential", "--credential-id", f.agentCredential.id],
      ]) expect(removedCommandRefusal(["identity", ...command]), command[0]).toBe(IDENTITY_REMOVED);
      expect(fetches).not.toHaveBeenCalled();
    } finally { fetches.mockRestore(); }
    expect(existsSync(f.cliPaths.databasePath)).toBe(false);
    expect(f.store.getKnowledgeProject(f.project.id)).toEqual(before);
    expect(f.knowledgeProjects()).toEqual(projects);
    expect(f.store.listKnowledgeProjectGrants(f.agent.id)).toEqual([expect.objectContaining({ projectId: f.project.id })]);
    expect(f.store.listPrincipalCredentials(f.agent.id)).toEqual([expect.objectContaining({ id: f.agentCredential.id, status: "active", revokedAt: null })]);
    expect(f.lifecycleHistory()).toEqual([]);
  });

  it("refuses a historical agent token at once on MCP after the test-only writer revokes it", async () => {
    const f = await setup();
    const reader = await f.mcpClient(f.agentToken);
    await expect(reader.listTools()).rejects.toMatchObject({ code: -32601 });
    // Historical token mode (deferred): the agent token is revoked by the test-only writer as the current
    // installation actor, as the removed revoke-token command did.
    legacyAgentTokens(f.store, f.identity, f.authentication.authenticateInstallation(f.installationToken)!).revoke(f.agentCredential.id);
    const initialize = await fetch(f.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${f.agentToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "revoked", version: "1" } } }),
    });
    expect(initialize.status).toBe(401);
    // The open session is reauthenticated on its next request: a transport 401, not the unknown method above.
    await expect(reader.listTools()).rejects.toMatchObject({ code: 401 });
    expect(f.store.getKnowledgeProject(f.project.id)).toMatchObject({ status: "active" });
    // The installation token is unaffected: its session still answers, with the empty list of a composition that has no legacy tool left.
    await expect((await f.mcpClient(f.installationToken)).listTools()).resolves.toMatchObject({ tools: [] });
  });

  it("ends live MCP sessions and event streams when the admin channel changes the policy", async () => {
    const f = await setup();
    const client = await f.mcpClient(f.installationToken);
    await expect(client.listTools()).resolves.toMatchObject({ tools: [] });
    const stream = await fetch(`${f.base}/api/events`, { headers: { "X-Worktree-Control-Token": f.installationToken } });
    expect(stream.status).toBe(200);
    const reader = stream.body!.getReader();
    await reader.read();

    const admin = authenticationAdminHandler({
      authentication: f.authentication,
      closeMcpSessions: () => f.mcp.closeSessions(),
      disconnectEvents: () => f.events.disconnectAll(),
    });
    expect(await admin({ command: "status" })).toMatchObject({ mode: "token" });
    await expect(client.listTools()).resolves.toMatchObject({ tools: [] });

    const rotated = await admin({ command: "token rotate" }) as { token: string };
    let ended = false;
    while (!ended) ended = (await reader.read()).done;
    await expect(client.listTools()).rejects.toThrow();
    const fresh = await f.mcpClient(rotated.token);
    await expect(fresh.listTools()).resolves.toMatchObject({ tools: [] });
    await expect(admin({ command: "mode set", value: "legacy" })).rejects.toThrow("Dostępne tryby");
    await expect(admin({ command: "drop tables" })).rejects.toThrow("Available auth commands");
  });
});
