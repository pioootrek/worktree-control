import { unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import { SqliteStateStore } from "./sqlite-store";
import { AuthenticationService } from "./modules/authentication";
import { IdentityService } from "./modules/identity";
import { KnowledgeService } from "./modules/knowledge";
import { AgentTokenVerifier } from "./modules/operations";
import { ControlService } from "./control-service";
import { ProcessManager } from "./process-manager";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { EventStream } from "./events";
import type { DirectoryBrowser } from "./directory-browser";
import { authenticationAdminHandler } from "./authentication-admin";
import type { AppPaths } from "./paths";
import { runKnowledgeCommand } from "../cli/knowledge-management";
import { runIdentityCommand } from "../cli/identity-management";
import { writeServiceAccess } from "../cli/service-access";
import { OWNER_CREDENTIAL_REQUIRED } from "../cli/credentials";
import { scopedAgent } from "./infrastructure/sqlite/fixtures/token-mode-identity";
import { legacyAgentTokens } from "./legacy-agent-token-fixture";
import { knowledgeContentNames } from "@/shared/contracts/knowledge-content";
import { legacyKnowledgeSchemas } from "@/shared/contracts/knowledge";

const cleanups: Array<() => void | Promise<void>> = [];
/** The identity and project reads that left every legacy /mcp mode with the project family (D3-1e), with no alias. */
const RETIRED_TOOLS = ["get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees"] as const;
const RETIRED_URIS = (projectId: string) => ["worktree-switcher://projects", `worktree-switcher://projects/${projectId}/status`, `worktree-switcher://projects/${projectId}/worktrees`];
/** Each retired read is an unknown tool for this client. */
async function expectRetiredTools(client: Client, projectId: string) {
  const names = (await client.listTools()).tools.map(({ name }) => name);
  for (const name of RETIRED_TOOLS) {
    expect(names).not.toContain(name);
    expect(await client.callTool({ name, arguments: { projectId } })).toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
  }
}
/** Installation authority keeps the capacity and queue resources only: the project URIs and both templates are unknown. */
async function expectInstallationResources(client: Client, projectId: string) {
  expect((await client.listResources()).resources.map(({ uri }) => uri)).toEqual(["worktree-switcher://capacity", "worktree-switcher://tests/queue"]);
  expect((await client.listResourceTemplates()).resourceTemplates).toEqual([]);
  for (const uri of RETIRED_URIS(projectId)) {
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
  // The project and a read-only scoped agent are set up in token mode (the default of a fresh
  // installation) by its installation token, before the mode under test is selected.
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
  // D3-2c: no attachment service; the legacy route serves the three project lifecycle writes only.
  const knowledge = new KnowledgeService(store, identity, undefined, undefined, events.publishKnowledge);
  const git = { list: vi.fn(async () => []) };
  const service = new ControlService(store, git as never, new ProcessManager(), undefined, undefined, undefined, undefined, undefined, undefined, undefined, knowledge);
  const web = createControllerServer({
    service, identity, authentication, events, directoryBrowser: {} as DirectoryBrowser, webRoot: directory,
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
  const knowledgeCall = (token: string, operation: string, input: unknown) => fetch(`${base}/api/knowledge`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ operation, input }),
  });
  const mcpClient = async (token: string) => {
    const client = new Client({ name: "installation-test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    cleanups.push(() => client.close());
    return client;
  };
  // CLI commands discover this controller; the database path must never be opened offline.
  const cliPaths = { serviceAccessPath: join(directory, "access.json"), databasePath: join(directory, "never-open.sqlite3"), controllerLockPath: join(directory, "never-lock") } as AppPaths;
  writeServiceAccess(cliPaths.serviceAccessPath, { pid: process.pid, startedAt: new Date().toISOString(), version: "test", dashboardEndpoint: base, mcpEndpoint: endpoint.href, accessUrl: base, logDirectory: directory });
  const cli = async (command: "knowledge" | "identity", args: string[], environment: Record<string, string> = {}) => {
    const output: string[] = [];
    const run = command === "knowledge" ? runKnowledgeCommand : runIdentityCommand;
    await run(args, cliPaths, { environment, write: (line) => output.push(line) });
    return JSON.parse(output[0]!) as Record<string, unknown>;
  };
  /** The legacy route's remaining writes are project lifecycle ones; each takes the current revision. */
  const lifecycle = (idempotencyKey: string) =>
    ({ projectId: project.id, expectedRevision: store.getKnowledgeProject(project.id)!.revision, idempotencyKey });
  /**
   * The non-mutating probe of those writes: the current revision plus seven
   * under a fresh key. A caller who is authorized reaches the revision check
   * (`revision_conflict`, rolled back, nothing written); every other caller is
   * refused before it.
   */
  let probes = 0;
  const stale = () => ({ projectId: project.id, expectedRevision: store.getKnowledgeProject(project.id)!.revision + 7, idempotencyKey: `stale-${++probes}` });
  /** History of the project lifecycle writes only, not of the setup's project creation. */
  const lifecycleHistory = () => {
    const database = unmanagedFixtureDatabase(databasePath, { readonly: true });
    try {
      return database.prepare("SELECT operation, principal_id, authentication_method FROM knowledge_history WHERE record_kind = 'project' AND operation IN ('archived', 'updated') ORDER BY id").all();
    } finally { database.close(); }
  };
  return { store, service, web, databasePath, authentication, identity, project, agent, agentToken, agentCredential, installationToken, base, endpoint, knowledgeCall, mcpClient, mcp, events, cli, lifecycle, stale, lifecycleHistory };
}

/**
 * Thread creation, the two project reads and the 26 content operations
 * (D3-2b) and the five attachment operations (D3-2c, declared here by hand)
 * left both legacy routes.
 */
const RETIRED_KNOWLEDGE = ["create_thread", "project", "projects", ...knowledgeContentNames,
  "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment"] as const;
/** The Knowledge tools the legacy `/mcp` listener still registers until D3-3, sorted. */
const LEGACY_KNOWLEDGE_TOOLS = ["knowledge_archive_project", "knowledge_link_runtime", "knowledge_restore_project"] as const;

describe("installation token mode across transports", () => {
  it("accepts only the installation token for the runtime API and rejects legacy secrets", async () => {
    const f = await setup();
    const dashboard = (headers: Record<string, string>) => fetch(`${f.base}/api/metrics`, { headers });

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

  it("gives the installation authority full knowledge access and records it in history", async () => {
    const f = await setup();
    const archived = await f.knowledgeCall(f.installationToken, "archive_project", f.lifecycle("installation-archive"));
    expect(archived.status).toBe(200);
    expect(await archived.json()).toMatchObject({ value: { id: f.project.id, status: "archived" } });
    // The reader has no knowledge:write; its refusal leaves the revision unchanged.
    const revision = f.store.getKnowledgeProject(f.project.id)!.revision;
    const denied = await f.knowledgeCall(f.agentToken, "restore_project", f.lifecycle("reader-restore"));
    expect(denied.status).toBe(403);
    expect(f.store.getKnowledgeProject(f.project.id)!.revision).toBe(revision);
    expect((await f.knowledgeCall(f.installationToken, "restore_project", f.lifecycle("installation-restore"))).status).toBe(200);
    // The stale probe: the installation is authorized and stopped at the revision check; the reader is authenticated
    // and refused before it. Neither writes anything.
    const conflict = await f.knowledgeCall(f.installationToken, "archive_project", f.stale());
    expect(conflict.status).toBe(409);
    expect(await conflict.json()).toMatchObject({ code: "revision_conflict", currentRevision: revision + 1 });
    const refused = await f.knowledgeCall(f.agentToken, "archive_project", f.stale());
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "knowledge_forbidden" });
    expect(f.store.getKnowledgeProject(f.project.id)!.revision).toBe(revision + 1);
    // The retired operations are one authenticated refusal for this authority and the reader alike, with no effect.
    expect(RETIRED_KNOWLEDGE).toHaveLength(34);
    expect(Object.keys(legacyKnowledgeSchemas).map(name => `knowledge_${name}`).sort()).toEqual([...LEGACY_KNOWLEDGE_TOOLS]);
    const before = f.store.getKnowledgeProject(f.project.id);
    for (const operation of RETIRED_KNOWLEDGE) for (const token of [f.installationToken, f.agentToken]) {
      const retired = await f.knowledgeCall(token, operation, { projectId: f.project.id });
      expect(retired.status, operation).toBe(400);
      expect(await retired.json(), operation).toEqual({ code: "invalid_request", error: "Invalid knowledge operation." });
    }
    expect(f.store.getKnowledgeProject(f.project.id)).toEqual(before);

    // `GET /api/identity` and `POST /api/runtime/read` were retired (D3-1e, rows 11.1 and 1.1): a
    // terminal 404 for this authority too, with no describe call. The installation's authority is
    // evidenced on supported surfaces instead: the archive and restore above, and below the retained
    // administration action and the history row written as the installation token.
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    for (const path of ["/api/identity", "/api/runtime/read"]) for (const method of ["GET", "POST"]) {
      const retired = await fetch(`${f.base}${path}`, { method, headers: { Authorization: `Bearer ${f.installationToken}`, "X-Worktree-Control-Token": f.installationToken } });
      expect(retired.status, `${method} ${path}`).toBe(404);
      expect(await retired.json(), `${method} ${path}`).toEqual({ code: "not_found" });
    }
    expect(describeIdentity).not.toHaveBeenCalled();
    describeIdentity.mockRestore();
    const admin = (token: string, body: unknown) => fetch(`${f.base}/api/identity/admin`, {
      method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const grants = f.store.listKnowledgeProjectGrants(f.agent.id);
    expect(grants).toEqual([expect.objectContaining({ projectId: f.project.id })]);
    expect([...grants[0]!.permissions].sort()).toEqual(["attachments:read", "knowledge:read"]);
    const credentials = f.store.listPrincipalCredentials(f.agent.id);
    expect(credentials).toEqual([expect.objectContaining({ id: f.agentCredential.id, kind: "agent_token", status: "active" })]);
    // The legacy grant and role administration (D3-1b) and the agent token and runtime credential
    // administration (D3-1c, rows 11.8, 11.10, 11.21 and 11.22) were removed: unknown actions for
    // every authenticated caller, refused with no read or write; an unauthenticated caller gets 401 first.
    for (const body of [
      { action: "list-knowledge-grants", principalId: f.agent.id },
      { action: "grant-knowledge", principalId: f.agent.id, projectId: f.project.id, permissions: ["knowledge:read", "knowledge:write"] },
      { action: "revoke-knowledge-grant", principalId: f.agent.id, projectId: f.project.id },
      { action: "set-knowledge-role", principalId: f.agent.id, projectId: f.project.id, role: "reader", expectedRevision: 0 },
      { action: "issue-agent-token", principalId: f.agent.id, label: "escalation" },
      { action: "revoke-token", credentialId: f.agentCredential.id },
      { action: "issue-runtime-credential", principalId: f.agent.id, label: "escalation", projects: [{ projectId: f.project.id, actions: ["projects:read"] }] },
      { action: "rotate-runtime-credential", credentialId: f.agentCredential.id },
    ]) {
      for (const token of [f.installationToken, f.agentToken]) {
        const response = await admin(token, body);
        expect(response.status, body.action).toBe(400);
        const text = await response.text();
        expect(text).not.toContain("grants");
        expect(text).not.toContain("wts_");
      }
      const anonymous = await fetch(`${f.base}/api/identity/admin`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(anonymous.status, body.action).toBe(401);
    }
    expect(f.store.listKnowledgeProjectGrants(f.agent.id)).toEqual(grants);
    expect(f.store.listKnowledgeRoleBindings(f.agent.id)).toEqual([]);
    // Only the bearer check's usage stamp may move; no credential was issued, revoked or rescoped.
    const unchanged = (list: typeof credentials) => list.map(credential => ({ ...credential, lastUsedAt: null }));
    expect(unchanged(f.store.listPrincipalCredentials(f.agent.id))).toEqual(unchanged(credentials));
    expect(f.store.listRuntimeCredentialScopes(f.agentCredential.id)).toEqual([]);
    // Positive control: a retained action is still the installation's alone.
    expect((await admin(f.installationToken, { action: "create-knowledge-project", name: "Retained" })).status).toBe(200);
    expect((await admin(f.agentToken, { action: "create-knowledge-project", name: "Escalation" })).status).toBe(403);

    expect(f.lifecycleHistory()).toEqual([
      { operation: "archived", principal_id: "installation", authentication_method: "installation_token" },
      { operation: "updated", principal_id: "installation", authentication_method: "installation_token" },
    ]);
  });

  it("opens runtime and knowledge MCP tools for the installation token and rejects the legacy MCP token", async () => {
    const f = await setup();
    const client = await f.mcpClient(f.installationToken);
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    const tools = (await client.listTools()).tools.map(({ name }) => name);
    expect(tools).toEqual(expect.arrayContaining(["wait_for_status_change", "claim_project", "list_test_presets", "get_server_capacity"]));
    // Only the remaining legacy Knowledge operations are tools here; the retired ones are unknown (D3-2b, D3-2c).
    const legacyTools = [...LEGACY_KNOWLEDGE_TOOLS];
    expect(tools.filter(name => name.startsWith("knowledge_")).sort()).toEqual(legacyTools);
    for (const name of ["knowledge_create_task", "knowledge_projects", "knowledge_create_thread", "knowledge_attachment_policy", "knowledge_create_attachment"]) {
      expect(await client.callTool({ name, arguments: { projectId: randomUUID() } })).toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
    }
    await expectRetiredTools(client, randomUUID());
    await expectInstallationResources(client, randomUUID());

    const legacy = await fetch(f.endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer legacy-mcp", "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "legacy", version: "1" } } }),
    });
    expect(legacy.status).toBe(401);
    const scoped = await f.mcpClient(f.agentToken);
    const scopedTools = (await scoped.listTools()).tools.map(({ name }) => name);
    expect(scopedTools.filter(name => name.startsWith("knowledge_")).sort()).toEqual(legacyTools);
    expect(scopedTools).not.toContain("wait_for_status_change");
    await expectRetiredTools(scoped, randomUUID());
    // The read-only Knowledge agent registers no resource: every resource method is unknown, the retired URIs included.
    await expect(scoped.listResources()).rejects.toMatchObject({ code: -32601 });
    await expect(scoped.listResourceTemplates()).rejects.toMatchObject({ code: -32601 });
    for (const uri of RETIRED_URIS(randomUUID())) await expect(scoped.readResource({ uri })).rejects.toMatchObject({ code: -32601 });
    expect(describeIdentity).not.toHaveBeenCalled();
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
    const refusedAccount = await f.knowledgeCall(accountToken, "archive_project", f.stale());
    expect(refusedAccount.status).toBe(401);
    expect(await refusedAccount.json()).toMatchObject({ code: "invalid_credential" });
    expect((await fetch(`${f.base}/api/identity/admin`, {
      method: "POST", headers: { Authorization: `Bearer ${accountToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "create-knowledge-project", name: "Account" }),
    })).status).toBe(401);
    const initialize = await fetch(f.endpoint, {
      method: "POST",
      headers: { Authorization: `Bearer ${accountToken}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "account", version: "1" } } }),
    });
    expect(initialize.status).toBe(401);
    // Refused before usage: the credential is untouched, still active and never marked used.
    expect(f.store.getCredentialForAuthentication(tokenId)).toMatchObject({ status: "active", revokedAt: null, lastUsedAt: null });
    // Positive controls in the same token-mode controller: the synthetic agent authenticates over HTTP (its missing
    // knowledge:write is a grant refusal, not a credential one), the installation reaches the revision check, and the
    // agent opens an MCP session.
    const authenticated = await f.knowledgeCall(f.agentToken, "archive_project", f.stale());
    expect(authenticated.status).toBe(403);
    expect(await authenticated.json()).toMatchObject({ code: "knowledge_forbidden" });
    expect((await f.knowledgeCall(f.installationToken, "archive_project", f.stale())).status).toBe(409);
    expect((await (await f.mcpClient(f.agentToken)).listTools()).tools.length).toBeGreaterThan(0);
    // The same rows under the shared better-auth agent verifier: the account token is valid, the synthetic one is not.
    const betterAuth = new AgentTokenVerifier({ reader: f.store.machineCredentialReader(), now: () => Date.now() });
    expect(betterAuth.verify("agent_token", accountToken)).toMatchObject({ identity: { path: "agent_token", credentialId: tokenId } });
    expect(betterAuth.verify("agent_token", f.agentToken)).toBeNull();
  });

  it("invalidates the previous installation token immediately after rotation", async () => {
    const f = await setup();
    const actor = f.authentication.authenticateInstallation(f.installationToken)!;
    const rotated = f.authentication.rotateToken("test").token;

    expect((await fetch(`${f.base}/api/metrics`, { headers: { "X-Worktree-Control-Token": f.installationToken } })).status).toBe(401);
    expect((await fetch(`${f.base}/api/metrics`, { headers: { "X-Worktree-Control-Token": rotated } })).status).toBe(200);
    // Long-lived consumers such as SSE filters recheck the actor and lose knowledge access at once.
    expect(() => f.identity.authorizeKnowledge(actor, f.project.id, "knowledge:read")).toThrow("Nieprawidłowe lub nieaktywne poświadczenie.");
  });

  it("requires no credentials in open mode and records anonymous installation authority", async () => {
    const f = await setup("open");
    expect((await fetch(`${f.base}/api/metrics`)).status).toBe(200);
    const dashboard = await (await fetch(`${f.base}/api/dashboard`)).json() as { authentication: { mode: string; listen: string } };
    expect(dashboard.authentication).toEqual({ mode: "open", listen: "127.0.0.1:0" });
    // Grants are no boundary for anonymous callers: even a read-only agent credential is ignored.
    const archived = await f.knowledgeCall(f.agentToken, "archive_project", f.lifecycle("open-archive"));
    expect(archived.status).toBe(200);
    // A retired operation is refused for the anonymous authority too, before any dispatch.
    expect((await f.knowledgeCall(f.agentToken, "create_task", {
      projectId: f.project.id, title: "Anonymous task", description: "Open mode", idempotencyKey: "open-task",
    })).status).toBe(400);
    // Owner bootstrap was removed (D3-1a): open mode serves no such endpoint, and never issues an owner session.
    const bootstrap = await fetch(`${f.base}/api/identity/bootstrap`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(bootstrap.status).toBe(404);
    expect(JSON.stringify(await bootstrap.json())).not.toContain("token");
    // Open mode once described the anonymous installation on `GET /api/identity`. Both retired routes
    // are now the same terminal 404 for an anonymous caller and for any ignored credential.
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    const retiredHeaders: Record<string, string>[] = [{}, { Authorization: `Bearer ${f.agentToken}` }];
    for (const path of ["/api/identity", "/api/runtime/read"]) for (const headers of retiredHeaders) {
      const retired = await fetch(`${f.base}${path}`, { headers });
      expect(retired.status, path).toBe(404);
      expect(await retired.json(), path).toEqual({ code: "not_found" });
    }
    expect(describeIdentity).not.toHaveBeenCalled();
    describeIdentity.mockRestore();

    const client = new Client({ name: "anonymous", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(f.endpoint));
    cleanups.push(() => client.close());
    const anonymousTools = (await client.listTools()).tools.map(({ name }) => name);
    expect(anonymousTools).toEqual(expect.arrayContaining(["wait_for_status_change", "claim_project", "knowledge_archive_project"]));
    expect(anonymousTools).not.toContain("knowledge_create_task");
    await expectRetiredTools(client, randomUUID());
    await expectInstallationResources(client, randomUUID());

    expect(f.lifecycleHistory()).toEqual([{ operation: "archived", principal_id: "installation", authentication_method: "none" }]);

    const anonymous = f.authentication.anonymousInstallation()!;
    f.authentication.setMode("token", "test");
    expect((await fetch(`${f.base}/api/metrics`)).status).toBe(200);
    await f.mcp.close(); await f.web.close(); await f.service.shutdown();
    const nextStore = new SqliteStateStore(f.databasePath);
    cleanups.push(() => nextStore.close());
    const nextAuth = new AuthenticationService(nextStore);
    const nextIdentity = new IdentityService(nextStore, undefined, undefined, undefined, nextAuth);
    expect(nextAuth.anonymousInstallation()).toBeNull();
    expect(() => nextIdentity.authorizeKnowledge(anonymous, f.project.id, "knowledge:read")).toThrow("Nieprawidłowe lub nieaktywne poświadczenie.");
    const nextWeb = createControllerServer({ service: f.service, authentication: nextAuth, identity: nextIdentity,
      events: f.events, directoryBrowser: {} as DirectoryBrowser, webRoot: ".", host: "127.0.0.1", port: 0, accessToken: "pairing",
      mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
    await new Promise<void>(resolve => nextWeb.server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => nextWeb.close());
    expect((await fetch(`http://127.0.0.1:${(nextWeb.server.address() as AddressInfo).port}/api/metrics`)).status).toBe(401);
  });

  it("runs knowledge and identity CLI commands against an open-mode controller without token variables", async () => {
    const f = await setup("open");
    const archived = (await f.cli("knowledge", ["archive_project", "--json", JSON.stringify(f.lifecycle("open-cli-archive"))])).value as { id: string; status: string };
    expect(archived).toMatchObject({ id: f.project.id, status: "archived" });
    // A second request without token variables reaches the revision check as the anonymous installation, writing nothing.
    await expect(f.cli("knowledge", ["restore_project", "--json", JSON.stringify(f.stale())])).rejects.toThrow("revision_conflict");
    // Agents have no supported creator in this cut: the principal is established through the store.
    f.store.savePrincipal({ id: "open-agent", kind: "agent", status: "active" }, "fixture");
    expect((await f.cli("identity", ["create-knowledge-project", "--name", "Open CLI"])).project).toMatchObject({ name: "Open CLI" });
    // The removed grant (D3-1b) and token and runtime credential (D3-1c) commands are unknown even to
    // the open-mode controller's anonymous authority: refused by the CLI before any endpoint is called.
    for (const command of [
      ["grant-knowledge", "--principal-id", "open-agent", "--project-id", f.project.id, "--permissions", "knowledge:read"],
      ["list-knowledge-grants", "--principal-id", "open-agent"],
      ["issue-agent-token", "--principal-id", "open-agent", "--label", "open"],
      ["revoke-token", "--credential-id", f.agentCredential.id],
      ["issue-runtime-credential", "--principal-id", "open-agent", "--label", "open", "--projects-json", JSON.stringify([{ projectId: f.project.id, actions: ["projects:read"] }])],
      ["rotate-runtime-credential", "--credential-id", f.agentCredential.id],
    ]) await expect(f.cli("identity", command), command[0]).rejects.toThrow("Available identity commands");
    expect(f.store.listKnowledgeProjectGrants("open-agent")).toEqual([]);
    expect(f.store.listPrincipalCredentials("open-agent")).toEqual([]);
    expect(f.store.listPrincipalCredentials(f.agent.id)).toEqual([expect.objectContaining({ id: f.agentCredential.id, status: "active", revokedAt: null })]);

    expect(f.lifecycleHistory()).toEqual([{ operation: "archived", principal_id: "installation", authentication_method: "none" }]);
  });

  it("keeps CLI credentials mandatory in token mode and scoped agent tokens within their grants", async () => {
    const f = await setup();
    const create = (environment: Record<string, string>, key: string) => f.cli("knowledge", ["archive_project", "--json", JSON.stringify(f.lifecycle(key))], environment);
    /** The stale probe through the CLI: authorized callers get revision_conflict, nothing is written. */
    const probe = (environment: Record<string, string>) => f.cli("knowledge", ["restore_project", "--json", JSON.stringify(f.stale())], environment);
    await expect(create({}, "missing")).rejects.toThrow(/WORKTREE_CONTROL_KNOWLEDGE_TOKEN.*worktree-control MCP server.*Never ask the user/);
    const administer = ["create-knowledge-project", "--name", "Administered"];
    await expect(f.cli("identity", administer)).rejects.toThrow(OWNER_CREDENTIAL_REQUIRED);
    const forged = `${f.installationToken.slice(0, -1)}${f.installationToken.endsWith("0") ? "1" : "0"}`;
    await expect(create({ WORKTREE_CONTROL_TOKEN: forged }, "forged")).rejects.toThrow("invalid_credential");
    await expect(f.cli("identity", administer, { WORKTREE_CONTROL_TOKEN: forged })).rejects.toThrow("A valid access token is required.");

    // A read-only agent authenticates through the CLI but cannot write or administer identity: a grant refusal, not a
    // credential one.
    const reader = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: f.agentToken };
    await expect(probe(reader)).rejects.toThrow("knowledge_forbidden");
    await expect(create(reader, "reader")).rejects.toThrow("knowledge_forbidden");
    await expect(f.cli("identity", administer, { WORKTREE_CONTROL_OWNER_TOKEN: f.agentToken })).rejects.toThrow("uprawnień instalacji");

    const installation = { WORKTREE_CONTROL_TOKEN: f.installationToken };
    await expect(probe(installation)).rejects.toThrow("revision_conflict");
    expect((await f.cli("identity", administer, installation)).project).toMatchObject({ name: "Administered" });
    // The pre-rename variable is still honored (with a deprecation warning on stderr).
    expect((await f.cli("identity", administer, { WORKTREE_SWITCHER_TOKEN: f.installationToken })).project).toMatchObject({ name: "Administered" });
    // The removed revoke-token command (D3-1c, row 11.10) is unknown for every caller, refused by the CLI
    // before the credential check and the endpoint; the agent token keeps working.
    const retired = ["revoke-token", "--credential-id", f.agentCredential.id];
    const callers: Array<Record<string, string>> = [{}, installation, { WORKTREE_CONTROL_OWNER_TOKEN: f.agentToken }];
    for (const environment of callers) {
      await expect(f.cli("identity", retired, environment)).rejects.toThrow("Available identity commands");
    }
    await expect(probe(reader)).rejects.toThrow("knowledge_forbidden");
    // Historical token mode (deferred): the agent token is revoked by the test-only writer as the current
    // installation actor, and the CLI refuses it at once.
    legacyAgentTokens(f.store, f.identity, f.authentication.authenticateInstallation(f.installationToken)!).revoke(f.agentCredential.id);
    await expect(probe(reader)).rejects.toThrow("invalid_credential");
    expect(f.store.getKnowledgeProject(f.project.id)).toMatchObject({ status: "active" });
    expect((await create(installation, "installation")).value).toMatchObject({ status: "archived" });
  });

  it("ends live MCP sessions and event streams when the admin channel changes the policy", async () => {
    const f = await setup();
    const client = await f.mcpClient(f.installationToken);
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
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
    await expect(client.listTools()).resolves.toBeDefined();

    const rotated = await admin({ command: "token rotate" }) as { token: string };
    let ended = false;
    while (!ended) ended = (await reader.read()).done;
    await expect(client.listTools()).rejects.toThrow();
    const fresh = await f.mcpClient(rotated.token);
    expect((await fresh.listTools()).tools.length).toBeGreaterThan(0);
    await expect(admin({ command: "mode set", value: "legacy" })).rejects.toThrow("Dostępne tryby");
    await expect(admin({ command: "drop tables" })).rejects.toThrow("Available auth commands");
  });
});
