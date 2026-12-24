// test-tier: heavy (network listeners, durable SQLite stores)
import { configurationFixture } from "@/server/configuration-fixture";
import { unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSnapshot, Worktree } from "@/shared/contracts";
import type { RuntimeAction } from "@/shared/contracts/runtime-access";
import { IDENTITY_REMOVED, removedCommandRefusal } from "../cli/help";
import { ControlService } from "./control-service";
import type { DirectoryBrowser } from "./directory-browser";
import { EventStream } from "./events";
import type { GitWorktreeReader } from "./git-worktrees";
import { createControllerServer } from "./http-server";
import { createMcpControllerServer } from "./mcp-http-server";
import { AuthenticationService } from "./modules/authentication";
import { IdentityService } from "./modules/identity";
import { legacyAgentTokens } from "./legacy-agent-token-fixture";
import { ManualMcpClock } from "./modules/mcp-sessions/manual-clock";
import { RuntimeAccessDenied, ScopedRuntimeError } from "./modules/runtime";
import { resolveAppPaths } from "./paths";
import type { ProcessManager } from "./process-manager";
import { syntheticRuntimeAuthority } from "./scoped-runtime-authority-fixture";
import { SqliteStateStore } from "./sqlite-store";

const all: RuntimeAction[] = ["projects:read", "claims:manage", "runtime:control"];
const configurationActions: RuntimeAction[] = [...all, "profiles:select", "config:write"];
const SENTINEL = "PRIVATE-ENV-LOG-ERROR-DETAIL";
/** The identity and project reads that left every legacy /mcp mode with the project family (D3-1e), with no alias. */
const RETIRED_TOOLS = ["get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees"] as const;
/**
 * The scoped claim and runtime tools, retired with no alias in the joint cutover (D3-4/D3-5): claims and runtime
 * control are the `claim_*` and `runtime_*` tools of /mcp/operations, which a coordination session presents.
 */
const RETIRED_CLAIM_RUNTIME_TOOLS = ["claim_project", "start_project", "restart_project", "stop_project", "renew_project_claim", "release_project_claim"] as const;
const METHOD_NOT_FOUND = -32601;
/** The scoped test tools and the shared wait, retired with no alias (D3-7): `test_run_*` and `test_queue_*` on /mcp/operations replace them. */
const RETIRED_TEST_TOOLS = ["run_test", "get_test_run", "get_test_run_status", "get_test_run_summary", "cancel_test_run", "list_test_runs",
  "get_test_metrics", "compare_test_runs", "get_test_queue", "wait_for_status_change"] as const;
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.useRealTimers(); }
});

// Own loopback listeners and temporary SQLite. No installed service, real Git,
// managed process, or configuration from the host participates in this fixture.
// Runtime delegations and scoped credentials are synthetic rows sponsored by an
// active human account and written through the store writers: since D3-1a no
// caller can administer them, and since D3-1c no identity route, command or
// service method issues, rotates or revokes an agent token, which the HTTP
// and CLI tests below prove. A revocation in this historical token mode goes
// through the test-only legacy writer as the current installation actor, as
// the removed `revoke-token` action did. The identity administration route and
// command were retired with their last action, create-knowledge-project
// (D3-3b): `project.create` replaces it on the operations surface.
// `eagerClients` connects one MCP client per issued credential. After its
// `initialized` notification each client opens its standalone SSE stream with
// a GET that `connect` does not await, and that GET authenticates the bearer
// and records credential usage at an unspecified later moment. A test that
// counts bearer checks or usage passes false and connects its clients itself.
async function fixture(clock?: ManualMcpClock, eagerClients = true) {
  const directory = mkdtempSync(join(tmpdir(), "scoped-runtime-transports-"));
  cleanups.push(() => rmSync(directory, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(directory, "data"), join(directory, "state"));
  const store = new SqliteStateStore(paths.databasePath);
  cleanups.push(() => store.close());
  const authentication = new AuthenticationService(store);
  const installationToken = authentication.generateToken("test").token;
  authentication.setMode("token", "test");
  const identity = new IdentityService(store, undefined, undefined, undefined, authentication, store);
  const installation = authentication.authenticateInstallation(installationToken)!;
  // Token mode: both writers store the verifier this identity service expects for an agent token.
  const authority = syntheticRuntimeAuthority(store, undefined, identity);
  const agentTokens = legacyAgentTokens(store, identity, installation);
  const projects = ["Alpha", "Beta"].map((name, index) => store.addProject({ name, repositoryPath: `/code/${name}`, port: 3620 + index,
    executable: "pnpm", args: ["run", "dev"],
  }));
  for (const project of projects) {
    const config = configurationFixture(store, project.id);
    config.profile("default", { PRIVATE_API_KEY: SENTINEL });
    config.profile("staging", { PRIVATE_STAGE_KEY: SENTINEL });
  }
  const worktrees = new Map(projects.map(project => [project.repositoryPath, [{ path: project.repositoryPath, head: "a".repeat(40), shortHead: "aaaaaaa", branch: "main", detached: false, locked: false, prunable: false, dirty: false, statusError: SENTINEL } satisfies Worktree]]));
  const git = { list: vi.fn(async (path: string) => worktrees.get(path) ?? []) };
  const runtimes = new Map<string, RuntimeSnapshot>(projects.map(project => [project.id, {
    phase: "stopped", pid: null, worktreePath: null, startedAt: null, error: SENTINEL, failure: null, logs: [SENTINEL],
    resources: { status: "idle", currentRssBytes: null, peakRssBytes: null, cpuPercent: null, processCount: null, sampledAt: null, sampleAgeSeconds: null, warningThresholdBytes: null, history: [] },
  }]));
  const processes = {
    snapshot: (id: string) => ({ ...runtimes.get(id)! }),
    statusSummary: vi.fn((id: string) => {
      const { phase, worktreePath, startedAt } = runtimes.get(id)!;
      return { phase, worktreePath, startedAt, ownsProcess: phase === "running", failureCode: null };
    }),
    start: vi.fn(async (project: { id: string }, path: string, beforeSpawn?: () => void) => {
      beforeSpawn?.();
      Object.assign(runtimes.get(project.id)!, { phase: "running", pid: 500, worktreePath: path, startedAt: new Date().toISOString() });
    }),
    stop: vi.fn(async (id: string) => { Object.assign(runtimes.get(id)!, { phase: "stopped", pid: null, worktreePath: null, startedAt: null }); }),
  };
  const service = new ControlService(store, git as unknown as GitWorktreeReader, processes as unknown as ProcessManager, undefined,
    { resolve: () => ({ preset: "node", executable: "pnpm", args: ["run", "dev"], portMethod: "environment", tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }) },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, identity);
  const agents = projects.map(() => authority.agent());
  const grant = (index: number, actions = all, expiresAt?: string, expectedRevision = 0) => authority.delegate({ principalId: agents[index].id, projectId: projects[index].id, actions, expiresAt, expectedRevision });
  for (const index of [0, 1]) grant(index);
  const issue = (index: number, actions = all, expiresAt?: string) => authority.issue({ principalId: agents[index].id, label: `client-${index}`, projects: [{ projectId: projects[index].id, actions }], expiresAt });
  const issued = [issue(0), issue(1)];
  const events = new EventStream();
  cleanups.push(() => events.close());
  const web = createControllerServer({ service, identity, authentication, events, directoryBrowser: {} as DirectoryBrowser, webRoot: directory, host: "127.0.0.1", port: 0, accessToken: "pairing", mcpStatus: () => ({ phase: "disabled", endpoint: null, transport: "streamable-http", network: "loopback", authentication: "bearer", activeSessions: 0 }) });
  const mcp = createMcpControllerServer({ service, identity, authentication, port: 0, accessToken: "legacy", sessionClock: clock });
  for (const controller of [web, mcp]) {
    await new Promise<void>((resolve, reject) => { controller.server.once("error", reject); controller.server.listen(0, "127.0.0.1", resolve); });
    cleanups.push(() => controller.close());
  }
  const base = `http://127.0.0.1:${(web.server.address() as AddressInfo).port}`;
  const endpoint = new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}/mcp`);
  /** Each client's bearer and transport, whose MCP session ID names the session owner `agent:mcp:<id>`. */
  const sessions = new Map<Client, { token: string; transport: StreamableHTTPClientTransport }>();
  const connect = async (token: string) => {
    const client = new Client({ name: "scoped-fixture", version: "1" });
    cleanups.push(() => client.close());
    const transport = new StreamableHTTPClientTransport(endpoint, { requestInit: { headers: { Authorization: `Bearer ${token}` } } });
    await client.connect(transport);
    sessions.set(client, { token, transport });
    return client;
  };
  const clients: Client[] = eagerClients ? [await connect(issued[0].token), await connect(issued[1].token)] : [];
  /** The retired identity administration route (D3-3b): a terminal 404 for every caller, before authentication. */
  const admin = (body: unknown, token: string | null = installationToken) => fetch(`${base}/api/identity/admin`, {
    method: "POST", headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body),
  });
  const expectSecretFree = (output: string) => {
    for (const secret of [SENTINEL, "PRIVATE_API_KEY", "PRIVATE_STAGE_KEY", "agent:mcp:", ...issued.map(entry => entry.token)]) expect(output).not.toContain(secret);
  };
  const call = async (client: Client, name: string, input: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: input });
    const output = (result.content as Array<{ text: string }>)[0].text;
    expectSecretFree(output);
    return { error: result.isError === true, output, value: result.isError ? undefined : JSON.parse(output) };
  };
  // The project target left wait_for_status_change for project.wait on /mcp/operations (D3-3c), no /mcp tool reads a
  // project's status any more, and the scoped status view left with the scoped runtime service (D3-4/D3-5). `status`
  // probes the current authority every remaining scoped tool of this listener checks, for this client's credential,
  // authenticated as the /mcp bearer check does: current delegation, credential ceiling, expiry and sponsor decide it.
  // It answers the project and its current actions, or the fixed scoped refusal, the same for a foreign and a missing
  // project. An inactive credential throws in authentication: `authenticated` proves the transport's 401.
  const status = async (client: Client, projectId: string) => {
    const { token } = sessions.get(client)!;
    const actor = identity.authenticateBearer(token);
    try {
      identity.authorizeRuntime(actor, projectId, "projects:read");
      const actions = identity.runtimeAccessFor(actor).find(entry => entry.projectId === projectId)?.actions ?? [];
      const output = JSON.stringify({ id: projectId, actions });
      expectSecretFree(output);
      return { error: false, output, value: JSON.parse(output) };
    } catch (error) {
      if (!(error instanceof RuntimeAccessDenied || error instanceof ScopedRuntimeError || (error instanceof Error && (error as { code?: unknown }).code === "runtime_forbidden"))) throw error;
      return { error: true, output: "project_access_denied: The project is not accessible.", value: undefined };
    }
  };
  /** One request with the session's own bearer, which the transport checks each time: an inactive one is a 401. */
  const authenticated = (client: Client) => client.ping();
  /** An unknown tool: of a session with other tools by name, of a session without any as an unknown method. */
  const expectUnknownTool = async (client: Client, name: string, input: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: input }).then(value => ({ value }), error => ({ error }));
    if ("error" in result) expect(result.error, name).toMatchObject({ code: METHOD_NOT_FOUND });
    else expect(result.value, name).toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
  };
  /** A session without a tool-bearing right has no tools/list either. */
  const toolNames = (client: Client) => client.listTools().then(({ tools }) => tools.map(tool => tool.name), (error: unknown) => {
    expect(error).toMatchObject({ code: METHOD_NOT_FOUND });
    return [] as string[];
  });
  /** Each retired read is an unknown tool; without a resource-bearing action the resource methods do not exist. */
  const expectRetiredReadsAbsent = async (client: Client, projectIds: string[]) => {
    const names = await toolNames(client);
    for (const name of RETIRED_TOOLS) {
      expect(names).not.toContain(name);
      await expectUnknownTool(client, name, { projectId: projectIds[0] });
    }
    const uris = ["worktree-switcher://projects", ...projectIds.flatMap(id => [`worktree-switcher://projects/${id}/status`, `worktree-switcher://projects/${id}/worktrees`])];
    await expect(client.listResources()).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
    await expect(client.listResourceTemplates()).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
    for (const uri of uris) await expect(client.readResource({ uri })).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
  };
  /**
   * Each retired claim, runtime and test tool, with arguments it once accepted, is an unknown tool for this client: one
   * answer for own, foreign and missing projects, which reaches no discovery, process or store.
   */
  const expectScopedToolsRetired = async (client: Client, projectIds: string[]) => {
    const names = await toolNames(client);
    for (const name of [...RETIRED_CLAIM_RUNTIME_TOOLS, ...RETIRED_TEST_TOOLS]) {
      expect(names).not.toContain(name);
      for (const projectId of projectIds) {
        await expectUnknownTool(client, name, { projectId, worktreePath: projects[0].repositoryPath, presetId: "node:test", runId: randomUUID(), cursor: "unobserved",
          reservationId: randomUUID(), reason: "transport verification", idempotencyKey: randomUUID(), ttlSeconds: 120, start: true });
      }
    }
    expect(service.statusWaitDiagnostics().waiters).toBe(0);
    expect(store.listTestRuns()).toEqual([]);
  };
  /**
   * A live coordination-session claim on project `index` through the store's claim slot writer: the only claim issuer at
   * schema 61. Its holder is a synthetic agent session that no /mcp session can present. Returns the claim.
   */
  const sessionClaim = (index = 0, worktreePath = projects[index].repositoryPath) => {
    const claimed = store.claimSlots().acquire({ registrationId: projects[index].id, claimId: randomUUID(), worktreePath, reason: SENTINEL,
      holder: { id: randomUUID(), generation: 1, binding: { kind: "credential", path: "agent_token", credentialId: randomUUID(), generation: 1 } },
      ttlMs: 600_000, now: Date.now() });
    if (claimed.outcome !== "acquired") throw new Error(`Fixture claim refused: ${claimed.outcome}`);
    return claimed.claim;
  };
  const liveClaim = (index = 0) => store.claimSlots().readSlot(projects[index].id, Date.now())?.claim ?? null;
  return { paths, store, service, identity, authority, agentTokens, installation, installationToken, projects, agents, issued, clients, processes, runtimes, git, issue, grant, connect, admin, call, status, authenticated, toolNames, expectRetiredReadsAbsent, expectScopedToolsRetired, sessionClaim, liveClaim, base };
}

describe("scoped runtime HTTP/MCP/CLI boundaries", () => {
  // The run lifecycle those tools carried is `test_run.*` on the operations surfaces: transports/test-runs-transports.test.ts.
  it("retires the scoped test tools and every test route even for a tests:run credential (D3-7)", async () => {
    const f = await fixture();
    for (const index of [0, 1]) f.grant(index, ["tests:run"], undefined, 1);
    const first = f.issue(0, ["tests:run"]);
    const client = await f.connect(first.token);
    const projectId = f.projects[0].id, runId = randomUUID();
    // The right alone registers no tool on this listener any more.
    expect(await f.toolNames(client)).toEqual([]);
    await f.expectScopedToolsRetired(client, [projectId, f.projects[1].id, randomUUID()]);
    // A terminal 404 before authentication: the same for the scoped agent, the installation and no credential.
    for (const token of [first.token, f.installationToken, null]) {
      const headers = { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", Origin: f.base };
      for (const [method, path] of [["GET", `/api/projects/${projectId}`], ["GET", `/api/test-runs/${runId}`], ["GET", `/api/projects/${projectId}/test-runs`],
        ["GET", `/api/projects/${projectId}/test-metrics`], ["POST", `/api/projects/${projectId}/tests`], ["POST", `/api/test-runs/${runId}/cancel`],
        ["POST", "/api/runtime/tests"], ["POST", "/api/settings/test-queue"]] as const) {
        const response = await fetch(`${f.base}${path}`, { method, headers, ...(method === "POST" ? { body: "{}" } : {}) });
        expect(response.status, path).toBe(404);
        expect(await response.json(), path).toEqual({ code: "not_found" });
      }
    }
    // The removed HTTP revoke-token (D3-1c, row 11.10) left with the whole route (D3-3b) and revokes nothing.
    expect((await f.admin({ action: "revoke-token", credentialId: first.credential.id })).status).toBe(404);
    expect(await f.authenticated(client)).toEqual({});
    f.agentTokens.revoke(first.credential.id);
    await expect(f.authenticated(client)).rejects.toMatchObject({ code: 401 });
    expect(f.git.list).not.toHaveBeenCalled();
    expect(f.processes.start).not.toHaveBeenCalled(); expect(f.processes.stop).not.toHaveBeenCalled();
  });

  it("removes the configuration tools even from a credential with all their former permissions", async () => {
    const f = await fixture();
    const actions: RuntimeAction[] = [...configurationActions, "tests:run", "capacity:read"];
    f.grant(0, actions, undefined, 1);
    const client = await f.connect(f.issue(0, actions).token);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    expect(names).toEqual(["get_server_capacity"]);
    const projectId = f.projects[0].id;
    const before = f.store.getProject(projectId);
    f.git.list.mockClear();
    for (const name of ["list_test_presets", "list_environment_profiles", "select_environment_profile",
      "get_project_configuration", "set_test_preset_timeout"]) {
      expect(names).not.toContain(name);
      expect(await f.call(client, name, { projectId })).toEqual({
        error: true, output: `MCP error -32602: Tool ${name} not found`, value: undefined,
      });
    }
    expect(f.git.list).not.toHaveBeenCalled();
    expect(f.store.getProject(projectId)).toEqual(before);
  });

  it("filters two credentials across status and worktree discovery and exposes no privileged runtime capabilities or retired reads", async () => {
    const f = await fixture();
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    for (const index of [0, 1]) {
      const client = f.clients[index], project = f.projects[index], foreign = f.projects[1 - index];
      // The effective scope the retired list, status and identity reads were bounded by: own project only.
      const own = await f.status(client, project.id);
      expect(own.value).toEqual({ id: project.id, actions: all });
      for (const forbidden of [foreign.id, foreign.name, SENTINEL, "PRIVATE_API_KEY", "pnpm", "environment", "logs", "capacity", "tls", f.issued[index].token]) expect(own.output).not.toContain(forbidden);
      f.git.list.mockClear();
      // Foreign and missing projects are indistinguishable, and refused before any discovery.
      const denied = await f.status(client, foreign.id), missing = await f.status(client, randomUUID());
      expect(denied).toEqual(missing);
      expect(denied.output).toMatch(/^project_access_denied:/);
      // The claim, runtime and test tools are gone (D3-4/D3-5, D3-7): own, foreign and missing projects get one unknown-tool answer
      // that reaches no discovery, no process and no store.
      await f.expectScopedToolsRetired(client, [project.id, foreign.id, randomUUID()]);
      expect(f.git.list).not.toHaveBeenCalled();
      // Without a diagnostics right this listener registers no tool for a scoped session.
      expect(await f.toolNames(client)).toEqual([]);
      await f.expectRetiredReadsAbsent(client, [project.id, foreign.id, randomUUID()]);
      for (const uri of ["worktree-switcher://capacity", "worktree-switcher://tests/queue"]) await expect(client.readResource({ uri })).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
      for (const path of [`/api/projects/${project.id}/worktrees`, `/api/projects/${project.id}/start`]) {
        const response = await fetch(`${f.base}${path}`, { headers: { Authorization: `Bearer ${f.issued[index].token}` } });
        expect(response.status).toBe(401);
        expect(await response.text()).not.toContain(project.id);
      }
      // The collection path left with project creation (D3-3b): a terminal 404 that names no project.
      const retired = await fetch(`${f.base}/api/projects`, { headers: { Authorization: `Bearer ${f.issued[index].token}` } });
      expect(retired.status).toBe(404);
      expect(await retired.json()).toEqual({ code: "not_found" });
      // After every refusal the stored scope still authorizes exactly as before.
      expect((await f.status(client, project.id)).value.actions).toEqual(all);
    }
    // capacity:read keeps the one aggregate resource: the test queue and the retired project URIs are unknown resources there, with no template.
    f.grant(0, [...all, "capacity:read"], undefined, 1);
    const aggregate = await f.connect(f.issue(0, [...all, "capacity:read"]).token);
    expect((await aggregate.listResources()).resources.map(resource => resource.uri)).toEqual(["worktree-switcher://capacity"]);
    expect((await aggregate.listResourceTemplates()).resourceTemplates).toEqual([]);
    for (const uri of ["worktree-switcher://tests/queue", "worktree-switcher://projects", `worktree-switcher://projects/${f.projects[0].id}/status`, `worktree-switcher://projects/${f.projects[0].id}/worktrees`]) {
      await expect(aggregate.readResource({ uri })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(`Resource ${uri} not found`) });
    }
    for (const name of RETIRED_TOOLS) expect((await f.call(aggregate, name, { projectId: f.projects[0].id })).output).toBe(`MCP error -32602: Tool ${name} not found`);
    expect(describeIdentity).not.toHaveBeenCalled();
    expect(f.processes.start).not.toHaveBeenCalled();
    expect(f.processes.stop).not.toHaveBeenCalled();
    expect(f.liveClaim(0)).toBeNull();
    expect(f.liveClaim(1)).toBeNull();
  });

  it("lets current authority decide the scoped view while a session outlives a revoked delegation", async () => {
    const f = await fixture();
    const client = f.clients[0], projectId = f.projects[0].id, foreignId = f.projects[1].id;
    expect((await f.status(client, projectId)).value).toEqual({ id: projectId, actions: all });
    // A runtime change alters no authority; project.wait on /mcp/operations now delivers it.
    f.runtimes.get(projectId)!.phase = "running";
    expect((await f.status(client, projectId)).value).toEqual({ id: projectId, actions: all });
    f.authority.revokeDelegation({ principalId: f.agents[0].id, projectId, expectedRevision: 1 });
    // A fresh read after the revocation is refused at once; no resource view exists to discover instead.
    expect((await f.status(client, projectId)).output).toMatch(/^project_access_denied:/);
    // The revocation changes no retired answer, and the session still authenticates.
    await f.expectScopedToolsRetired(client, [projectId, foreignId, randomUUID()]);
    expect(await f.authenticated(client)).toEqual({});
    await f.expectRetiredReadsAbsent(client, [projectId]);
    expect(f.git.list).not.toHaveBeenCalled();
    // The other credential keeps its own project.
    expect((await f.status(f.clients[1], foreignId)).value).toMatchObject({ id: foreignId, actions: all });
  });

  it("answers the retired identity administration route with a terminal 404 for every action and caller, before authentication, recording no credential usage (D3-3b)", async () => {
    // No eager MCP client: their unawaited SSE GETs would authenticate while the spies below observe.
    // No MCP session exists until the spies are restored, so every observed call would come from the route.
    const f = await fixture(undefined, false);
    expect(f.clients).toHaveLength(0);
    const target = { principalId: f.agents[0].id, projectId: f.projects[0].id };
    const worker = f.identity.createWorker(f.installation);
    const workerToken = f.identity.issueWorkerToken({ principalId: worker.id, label: "worker" }, f.installation).token;
    const delegation = f.store.getRuntimeDelegation(target.principalId, target.projectId);
    const credentials = f.store.listPrincipalCredentials(target.principalId);
    const workerCredentials = f.store.listPrincipalCredentials(worker.id);
    const scopes = f.store.listRuntimeCredentialScopes(f.issued[0].credential.id);
    const knowledgeProjects = () => f.store.listKnowledgeProjects(null, 100, 0).items.map(project => project.name).sort();
    const projects = knowledgeProjects();
    // Observe the bearer check and the only usage writer without replacing them.
    const authenticateBearer = vi.spyOn(f.identity, "authenticateBearer");
    const usage = vi.spyOn(f.store, "recordCredentialUsed");
    // The delegation actions (D3-1b, rows 11.18 to 11.20), the scoped credential issue and rotation
    // (D3-1c, rows 11.21 and 11.22), the agent token issue and revocation (D3-1c, rows 11.8 and
    // 11.10) and the last action of the route, create-knowledge-project (D3-3b).
    const bodies = [
      { action: "set-runtime-delegation", ...target, actions: configurationActions, expectedRevision: 1 },
      { action: "set-runtime-delegation", ...target, actions: all, expectedRevision: 1, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
      { action: "set-runtime-delegation", ...target, actions: all, expectedRevision: 1, expiresAt: null },
      { action: "revoke-runtime-delegation", ...target, expectedRevision: 1 },
      { action: "list-runtime-access", principalId: target.principalId },
      { action: "issue-runtime-credential", principalId: target.principalId, label: "http", projects: [{ projectId: target.projectId, actions: all }] },
      { action: "issue-runtime-credential", principalId: target.principalId, label: "http", projects: [{ projectId: target.projectId, actions: configurationActions }], sponsorId: f.authority.sponsor.id },
      { action: "rotate-runtime-credential", credentialId: f.issued[0].credential.id },
      { action: "rotate-runtime-credential", credentialId: f.issued[0].credential.id, projects: [{ projectId: target.projectId, actions: configurationActions }] },
      { action: "issue-agent-token", principalId: target.principalId, label: "http" },
      { action: "revoke-token", credentialId: f.issued[0].credential.id },
      { action: "revoke-token", credentialId: f.issued[1].credential.id },
      // The last retained action, retired with the route (D3-3b): project.create replaces it.
      { action: "create-knowledge-project", name: "Retained" },
    ];
    for (const body of bodies) {
      // Installation authority, the scoped agent itself, a worker and no credential at all: one answer.
      for (const token of [f.installationToken, f.issued[0].token, workerToken, null]) {
        const response = await f.admin(body, token);
        expect(response.status, `${body.action} ${token === null ? "anonymous" : "authenticated"}`).toBe(404);
        const text = await response.text();
        expect(JSON.parse(text), body.action).toEqual({ code: "not_found" });
        expect(text).not.toContain("wts_");
      }
    }
    // The route answers before authentication: unlike the removed handler's refusals (the documented D3-1
    // exception of docs/auth-phase-p-delivery-plan.md), no bearer check runs and no lastUsedAt moves.
    // Counts only: a failure message must not print the bearer arguments.
    expect(authenticateBearer.mock.calls.length).toBe(0);
    expect(usage.mock.calls.length).toBe(0);
    authenticateBearer.mockRestore();
    usage.mockRestore();
    expect(knowledgeProjects()).toEqual(projects);
    expect(f.store.getRuntimeDelegation(target.principalId, target.projectId)).toEqual(delegation);
    expect(f.store.listPrincipalCredentials(target.principalId)).toEqual(credentials);
    expect(f.store.listPrincipalCredentials(worker.id)).toEqual(workerCredentials);
    expect(f.store.getCredentialForAuthentication(f.issued[1].credential.id)).toMatchObject({ status: "active", revokedAt: null });
    expect(f.store.listRuntimeCredentialScopes(f.issued[0].credential.id)).toEqual(scopes);
    // The stored scope still authorizes: the refusals changed nothing. The first MCP session connects only now.
    const client = await f.connect(f.issued[0].token);
    expect((await f.status(client, target.projectId)).value).toMatchObject({ id: target.projectId, actions: all });
  });

  it("refuses every removed identity command, the last action included, before any request or store, and keeps no CLI module for it (D3-3b)", async () => {
    const f = await fixture();
    const target = { principalId: f.agents[0].id, projectId: f.projects[0].id };
    const delegation = f.store.getRuntimeDelegation(target.principalId, target.projectId);
    const scopes = f.store.listRuntimeCredentialScopes(f.issued[0].credential.id);
    const credentials = f.store.listPrincipalCredentials(target.principalId);
    const knowledgeProjects = () => f.store.listKnowledgeProjects(null, 100, 0).items.map(project => project.name).sort();
    const projects = knowledgeProjects();
    const fetches = vi.spyOn(globalThis, "fetch");
    try {
      // The delegation commands (D3-1b), the scoped credential issue and rotation (D3-1c, rows 11.21 and
      // 11.22), the agent token issue and revocation (D3-1c, rows 11.8 and 11.10) and the last command,
      // create-knowledge-project (D3-3b, replaced by projects create). The CLI entry refuses the whole
      // `identity` command with this answer before any path, handoff check, lock, store or request.
      const removed = [
        ["list-runtime-access", "--principal-id", target.principalId],
        ["set-runtime-delegation", "--principal-id", target.principalId, "--project-id", target.projectId, "--actions", "projects:read", "--expected-revision", "1", "--expires-at", "none"],
        ["revoke-runtime-delegation", "--principal-id", target.principalId, "--project-id", target.projectId, "--expected-revision", "1"],
        ["issue-runtime-credential", "--principal-id", target.principalId, "--label", "online", "--projects-json", JSON.stringify([{ projectId: target.projectId, actions: configurationActions }])],
        ["rotate-runtime-credential", "--credential-id", f.issued[0].credential.id],
        ["issue-agent-token", "--principal-id", target.principalId, "--label", "online"],
        ["revoke-token", "--credential-id", f.issued[0].credential.id],
        ["create-knowledge-project", "--name", "Online"],
        [],
      ];
      for (const command of removed) expect(removedCommandRefusal(["identity", ...command]), command[0] ?? "identity").toBe(IDENTITY_REMOVED);
      expect(IDENTITY_REMOVED).toContain("projects create");
      expect(existsSync(join(process.cwd(), "src/cli/identity-management.ts"))).toBe(false);
      expect(fetches).not.toHaveBeenCalled();
    } finally { fetches.mockRestore(); }
    expect(knowledgeProjects()).toEqual(projects);
    expect(f.store.getRuntimeDelegation(target.principalId, target.projectId)).toEqual(delegation);
    expect(f.store.listRuntimeCredentialScopes(f.issued[0].credential.id)).toEqual(scopes);
    expect(f.store.listPrincipalCredentials(target.principalId)).toEqual(credentials);
    const db = unmanagedFixtureDatabase(f.paths.databasePath, { readonly: true });
    try {
      const persisted = JSON.stringify(db.prepare("SELECT * FROM principal_credentials").all()) + JSON.stringify(db.prepare("SELECT * FROM controller_audit_events").all());
      expect(persisted).not.toContain(f.issued[0].token);
      expect(persisted).not.toContain(f.installationToken);
    } finally { db.close(); }
  });

  it("retires the scoped claim, runtime and test tools for every right and lets no session or credential act as a session claim's holder", async () => {
    const f = await fixture();
    // Every right set, read only, claim only and full: the tools are unknown, and neither a claim nor a process appears.
    for (const actions of [["projects:read"], ["claims:manage"], ["projects:read", "claims:manage"], all] as RuntimeAction[][]) {
      const client = await f.connect(f.issue(0, actions).token);
      await f.expectScopedToolsRetired(client, [f.projects[0].id, f.projects[1].id]);
    }
    await f.expectScopedToolsRetired(f.clients[0], [f.projects[0].id]);
    expect(f.liveClaim(0)).toBeNull();
    expect(f.git.list).not.toHaveBeenCalled();
    expect(f.processes.start).not.toHaveBeenCalled(); expect(f.processes.stop).not.toHaveBeenCalled();
    // A live session claim gives no /mcp session, its holder principal's credential included, a way to act on it: the
    // tools stay unknown, and the claim and process stay as they were.
    const claim = f.sessionClaim();
    const sameCredential = await f.connect(f.issued[0].token);
    for (const client of [f.clients[0], sameCredential]) {
      await f.expectScopedToolsRetired(client, [f.projects[0].id]);
    }
    expect(f.liveClaim(0)?.claimId).toBe(claim.claimId);
    expect(f.liveClaim(1)).toBeNull();
    expect(f.processes.start).not.toHaveBeenCalled(); expect(f.processes.stop).not.toHaveBeenCalled();
  });

  it("revokes a rotated credential on the next MCP call and gives a replacement session no claim", async () => {
    const f = await fixture(), client = f.clients[0], projectId = f.projects[0].id;
    const held = f.sessionClaim();
    const rotated = f.authority.rotate({ credentialId: f.issued[0].credential.id, projects: [{ projectId, actions: ["projects:read", "claims:manage"] }] });
    await expect(f.authenticated(client)).rejects.toMatchObject({ code: 401 });
    const replacement = await f.connect(rotated.token);
    expect((await f.status(replacement, projectId)).value).toEqual({ id: projectId, actions: ["projects:read", "claims:manage"] });
    await f.expectScopedToolsRetired(replacement, [projectId]);
    expect(f.liveClaim()?.claimId).toBe(held.claimId);
    // The removed HTTP revoke-token (D3-1c, row 11.10) left with the whole route (D3-3b): the replacement session keeps working.
    expect((await f.admin({ action: "revoke-token", credentialId: rotated.credential.id })).status).toBe(404);
    expect((await f.status(replacement, projectId)).error).toBe(false);
    expect(await f.authenticated(replacement)).toEqual({});
    f.agentTokens.revoke(rotated.credential.id);
    await expect(f.authenticated(replacement)).rejects.toMatchObject({ code: 401 });
    await expect(f.status(replacement, projectId)).rejects.toThrow();
  });

  it("applies credential/delegation expiry and sponsor disablement while sponsorship needs no sponsor session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = new ManualMcpClock(Date.now(), now => vi.setSystemTime(now));
    const f = await fixture(clock);
    const expiring = await f.connect(f.issue(0, all, new Date(Date.now() + 60_000).toISOString()).token);
    f.grant(0, all, new Date(Date.now() + 60_000).toISOString(), 1);
    clock.advance(61_000);
    await expect(f.authenticated(expiring)).rejects.toMatchObject({ code: 401 });
    expect((await f.status(f.clients[0], f.projects[0].id)).output).toMatch(/^project_access_denied:/);
    // The second delegation has no expiry and the agent credential is durable.
    clock.advance(240_000);
    expect((await f.status(f.clients[1], f.projects[1].id)).value).toEqual({ id: f.projects[1].id, actions: all });
    // The sponsor is an account, not a session: it holds no credential at all.
    expect(f.store.listPrincipalCredentials(f.authority.sponsor.id)).toEqual([]);
    f.authority.disableSponsor();
    expect((await f.status(f.clients[1], f.projects[1].id)).output).toMatch(/^project_access_denied:/);
  });
});
