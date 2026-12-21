// test-tier: heavy (network listeners, durable SQLite stores)
import { unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { RuntimeSnapshot, TestPreset, TestRun, Worktree } from "@/shared/contracts";
import type { RuntimeAction } from "@/shared/contracts/runtime-access";
import { IDENTITY_REMOVED, removedCommandRefusal } from "../cli/help";
import { nullLogWriter } from "./log-writer";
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
import type { EnqueueTestInput, VerificationJobs } from "./modules/verification";
import { resolveAppPaths } from "./paths";
import type { ProcessManager } from "./process-manager";
import { syntheticRuntimeAuthority } from "./scoped-runtime-authority-fixture";
import { SqliteStateStore } from "./sqlite-store";
import type { ProjectTestCommandResolver } from "./test-command";
import { TestJobManager } from "./test-job-manager";

const all: RuntimeAction[] = ["projects:read", "claims:manage", "runtime:control"];
const configurationActions: RuntimeAction[] = [...all, "profiles:select", "config:write"];
const SENTINEL = "PRIVATE-ENV-LOG-ERROR-DETAIL";
/** The identity and project reads that left every legacy /mcp mode with the project family (D3-1e), with no alias. */
const RETIRED_TOOLS = ["get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees"] as const;
const METHOD_NOT_FOUND = -32601;
/** The strict run-only schema of `wait_for_status_change` (D3-3c): a project target never reaches a service. */
const WAIT_VALIDATION = /^MCP error -32602: Input validation error: Invalid arguments for tool wait_for_status_change: /;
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
async function fixture(clock?: ManualMcpClock, verificationOnly = false, realTests = false, eagerClients = true) {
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
    ...(verificationOnly && index === 0 ? { launchPreset: "none" as const, executable: "", args: [] } : { executable: "pnpm", args: ["run", "dev"] }),
  }));
  for (const project of projects) {
    store.updateProjectEnvironment(project.id, { PRIVATE_API_KEY: SENTINEL }, "test");
    store.saveProjectEnvironmentProfile(project.id, { name: "staging", environment: { PRIVATE_STAGE_KEY: SENTINEL } }, "test");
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
  const presets: TestPreset[] = [{ id: "node:test", name: "test", adapter: "node", timeoutMs: 900_000 }];
  // Capture the external queue admission boundary without spawning finite jobs.
  const enqueue = vi.fn((input: EnqueueTestInput) => ({ id: randomUUID(), ...input }) as unknown as TestRun);
  const queueStatus = () => ({ limit: 1, running: 0, queued: 0 });
  const jobs: VerificationJobs = realTests ? new TestJobManager(store, nullLogWriter) : { enqueue, status: queueStatus, setLimit: queueStatus, cancel: vi.fn() };
  if (jobs instanceof TestJobManager) cleanups.push(() => jobs.shutdown());
  const service = new ControlService(store, git as unknown as GitWorktreeReader, processes as unknown as ProcessManager, undefined,
    { resolve: () => ({ preset: "node", executable: "pnpm", args: ["run", "dev"], portMethod: "environment", tls: { mode: "off", keyPath: null, certPath: null, caPath: null } }) },
    undefined, undefined, {
      discover: () => presets,
      resolve: (path: string, presetId: string) => {
        const preset = presets.find(entry => entry.id === presetId);
        if (!preset) throw new Error(SENTINEL);
        return realTests ? { preset, executable: process.execPath, args: ["-e", `console.log('${SENTINEL}');setTimeout(()=>{},200)`], cwd: directory }
          : { preset, executable: "pnpm", args: ["run", "test"], cwd: path };
      },
    } as unknown as ProjectTestCommandResolver,
    jobs as unknown as TestJobManager, undefined, undefined, undefined, identity);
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
  // The project target left wait_for_status_change for project.wait on /mcp/operations (D3-3c), and no
  // /mcp tool reads a project's status any more. `status` reads the same scoped view through the service
  // read the wait used to deliver, ControlService.scopedProjectStatus (kept until D3-4), for this client's
  // credential, authenticated as the /mcp bearer check does, and its own MCP session owner: current
  // delegation, credential ceiling, expiry and sponsor decide it, and claim "own" means this very session.
  // A refusal has the fixed `code: message` form of the scoped tools, the same for a foreign and a missing
  // project. An inactive credential throws in authentication: `runWait` proves the transport's 401.
  const status = async (client: Client, projectId: string) => {
    const { token, transport } = sessions.get(client)!;
    const actor = identity.authenticateBearer(token);
    try {
      // As JSON, the form a tool result carried it in.
      const output = JSON.stringify(service.scopedProjectStatus(actor, { owner: `agent:mcp:${transport.sessionId!}` }, projectId));
      expectSecretFree(output);
      return { error: false, output, value: JSON.parse(output) };
    } catch (error) {
      if (!(error instanceof RuntimeAccessDenied || error instanceof ScopedRuntimeError)) throw error;
      return { error: true, output: `${error.code}: ${error.message}`, value: undefined };
    }
  };
  /** The retained run target for a run no credential queued: authenticated sessions get the scoped refusal, inactive bearers a 401. */
  const runWait = (client: Client) => call(client, "wait_for_status_change", { runId: randomUUID(), cursor: "unobserved", timeoutMs: 1 });
  /**
   * The retired project target (D3-3c): input validation refuses it with one answer for own, foreign and
   * missing projects, which names none of them, before any authorization, waiter or discovery. Returns it.
   */
  const expectProjectWaitRetired = async (client: Client, projectIds: string[]) => {
    const outputs = new Set<string>();
    for (const projectId of projectIds) for (const timeoutMs of [1, 3000]) {
      const result = await call(client, "wait_for_status_change", { projectId, cursor: "unobserved", timeoutMs });
      expect(result.error).toBe(true);
      expect(result.output).toMatch(WAIT_VALIDATION);
      for (const id of projectIds) expect(result.output).not.toContain(id);
      outputs.add(result.output);
    }
    expect(outputs.size).toBe(1);
    expect(service.statusWaitDiagnostics().waiters).toBe(0);
    return [...outputs][0];
  };
  /** Each retired read is an unknown tool; without a resource-bearing action the resource methods do not exist. */
  const expectRetiredReadsAbsent = async (client: Client, projectIds: string[]) => {
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of RETIRED_TOOLS) {
      expect(names).not.toContain(name);
      expect(await call(client, name, { projectId: projectIds[0] })).toEqual({ error: true, output: `MCP error -32602: Tool ${name} not found`, value: undefined });
    }
    const uris = ["worktree-switcher://projects", ...projectIds.flatMap(id => [`worktree-switcher://projects/${id}/status`, `worktree-switcher://projects/${id}/worktrees`])];
    await expect(client.listResources()).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
    await expect(client.listResourceTemplates()).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
    for (const uri of uris) await expect(client.readResource({ uri })).rejects.toMatchObject({ code: METHOD_NOT_FOUND });
  };
  const claim = (client: Client, index = 0, extra: Record<string, unknown> = {}) => call(client, "claim_project", {
    projectId: projects[index].id, worktreePath: projects[index].repositoryPath, reason: "transport verification", idempotencyKey: randomUUID(), ttlSeconds: 120, ...extra,
  });
  const configurationClient = async (index = 0, actions = configurationActions, expiresAt?: string) => {
    grant(index, configurationActions, undefined, 1);
    const credential = issue(index, actions, expiresAt);
    return { client: await connect(credential.token), credential };
  };
  const audits = () => {
    const db = unmanagedFixtureDatabase(paths.databasePath, { readonly: true });
    try { return db.prepare("SELECT actor, event_type, details_json FROM audit_events WHERE event_type LIKE 'configuration.%' ORDER BY id").all() as Array<{ actor: string; event_type: string; details_json: string }>; }
    finally { db.close(); }
  };
  return { paths, store, service, identity, authority, agentTokens, installation, installationToken, authentication, projects, agents, issued, clients, processes, runtimes, git, worktrees, presets, enqueue, issue, grant, connect, admin, call, status, runWait, expectProjectWaitRetired, expectRetiredReadsAbsent, claim, base, mcp, configurationClient, audits };
}

describe("scoped runtime HTTP/MCP/CLI boundaries", () => {
  it("executes tests:run through actual MCP with safe own-run results, strict fields, reconnect and HTTP denials", async () => {
    const f = await fixture(undefined, true, true);
    for (const index of [0, 1]) f.grant(index, ["tests:run"], undefined, 1);
    const first = f.issue(0, ["tests:run"]);
    const client = await f.connect(first.token);
    const foreign = await f.connect(f.issue(1, ["tests:run"]).token);
    const replacement = await f.connect(f.issue(0, ["tests:run"]).token);
    const projectId = f.projects[0].id;
    const discovery = await f.call(client, "list_test_presets", { projectId });
    expect(discovery.value).toEqual([{ worktreePath: f.projects[0].repositoryPath, presets: [{ id: "node:test", timeoutMs: 900000 }] }]);
    const input = { projectId, worktreePath: discovery.value[0].worktreePath, presetId: "node:test", idempotencyKey: "mcp-test" };
    for (const field of ["actor", "requester", "principalId", "credentialId", "command", "args", "environment", "profile", "leaseToken"]) {
      expect((await f.call(client, "run_test", { ...input, [field]: "injected" })).error).toBe(true);
    }
    expect(f.store.listTestRuns()).toHaveLength(0);
    const run = await f.call(client, "run_test", input);
    expect(run.error).toBe(false);
    const runId = run.value.status.runId;
    expect((await f.call(client, "run_test", input)).value.status.runId).toBe(runId);
    expect((await f.call(client, "run_test", { ...input, worktreePath: "/foreign" })).error).toBe(true);
    // The run target of the wait stays (D3-3c) and refuses other credentials as the run read does.
    const denied: string[] = [];
    for (const other of [foreign, replacement]) for (const id of [runId, randomUUID()]) {
      for (const [name, args] of [["get_test_run", { runId: id }], ["wait_for_status_change", { runId: id, cursor: run.value.cursor, timeoutMs: 10 }]] as const) {
        const result = await f.call(other, name, args);
        expect(result.error).toBe(true); denied.push(result.output);
      }
    }
    expect(new Set(denied).size).toBe(1);
    expect(denied[0]).toMatch(/^project_access_denied:/);
    // The project target left the wait for project.wait (D3-3c): beside the own run it fails input validation too.
    const retired = await f.expectProjectWaitRetired(client, [projectId, f.projects[1].id, randomUUID()]);
    for (const target of [projectId, f.projects[1].id]) {
      const combined = await f.call(client, "wait_for_status_change", { projectId: target, runId, cursor: run.value.cursor, timeoutMs: 3000 });
      expect(combined.output).toMatch(WAIT_VALIDATION);
      expect(combined.output).not.toContain(runId);
    }
    expect(retired).not.toMatch(/project_access_denied/);
    const reconnect = await f.connect(first.token);
    expect((await f.call(reconnect, "get_test_run_status", { runId })).error).toBe(false);
    expect((await f.call(reconnect, "cancel_test_run", { runId })).error).toBe(true);
    const ownWait = await f.call(client, "wait_for_status_change", { runId, cursor: run.value.cursor, timeoutMs: 10 });
    expect(ownWait.error).toBe(false);
    for (const result of [run, await f.call(client, "get_test_run", { runId }), ownWait,
      await f.call(client, "cancel_test_run", { runId })]) {
      expect(result.output).not.toMatch(/queuePosition|variableNames|environment|logs|executable|args|credentialId|principalId|capacity|profile/);
    }
    for (const path of [`/api/projects/${projectId}/test-presets`, `/api/test-runs/${runId}`, "/api/tests/queue"]) {
      expect([401, 403]).toContain((await fetch(`${f.base}${path}`, { headers: { Authorization: `Bearer ${first.token}` } })).status);
    }
    // The one-segment project path was retired with project removal (D3-3b): the same terminal 404 for any method.
    const retiredProject = await fetch(`${f.base}/api/projects/${projectId}`, { headers: { Authorization: `Bearer ${first.token}` } });
    expect(retiredProject.status).toBe(404);
    expect(await retiredProject.json()).toEqual({ code: "not_found" });
    for (const [path, body] of [[`/api/projects/${projectId}/tests`, input], [`/api/test-runs/${runId}/cancel`, {}]] as const) {
      expect([401, 403]).toContain((await fetch(`${f.base}${path}`, { method: "POST", headers: {
        Authorization: `Bearer ${first.token}`, "Content-Type": "application/json", Origin: f.base,
      }, body: JSON.stringify(body) })).status);
    }
    // The removed HTTP revoke-token (D3-1c, row 11.10) left with the whole route (D3-3b) and revokes nothing.
    expect((await f.admin({ action: "revoke-token", credentialId: first.credential.id })).status).toBe(404);
    expect((await f.call(client, "get_test_run_status", { runId })).error).toBe(false);
    f.agentTokens.revoke(first.credential.id);
    await expect(f.call(client, "run_test", input)).rejects.toThrow();
    await expect(f.call(client, "wait_for_status_change", { runId, cursor: run.value.cursor, timeoutMs: 10 })).rejects.toMatchObject({ code: 401 });
    expect(f.store.listTestRuns()).toHaveLength(1);
    expect(f.processes.start).not.toHaveBeenCalled(); expect(f.processes.stop).not.toHaveBeenCalled();
  });

  it("does not let denied configuration requests consume the shared runtime retry ledger", async () => {
    const f = await fixture();
    const readonly = f.issue(1, ["projects:read"]);
    const projectId = f.projects[0].id;
    // Eight sessions with 64 distinct denied keys used to fill all 512 global entries.
    for (let index = 0; index < 8; index += 1) {
      const client = await f.connect(readonly.token);
      for (let key = 0; key < 64; key += 1) {
        const input = { projectId, expectedRevision: 2, idempotencyKey: `denied-${key}` };
        const denied = key % 2 === 0
          ? await f.call(client, "select_environment_profile", { ...input, name: "staging" })
          : await f.call(client, "set_test_preset_timeout", { ...input, worktreePath: f.projects[0].repositoryPath, presetId: "node:test", timeoutMs: 1000 });
        expect(denied.error).toBe(true);
        expect(denied.output).toMatch(/^project_access_denied:/);
      }
    }
    const { client } = await f.configurationClient();
    expect((await f.call(client, "select_environment_profile", {
      projectId, name: "staging", expectedRevision: 2, idempotencyKey: "authorized-config",
    })).value).toMatchObject({ outcome: "completed" });
    const held = (await f.claim(client)).value;
    expect((await f.call(client, "stop_project", {
      projectId, reservationId: held.reservationId, idempotencyKey: "authorized-runtime",
    })).value).toMatchObject({ outcome: "noop" });
    // 512 sequential calls: 5.5 s median, 16.6 s maximum in 66 passing CI runs, and two timeouts at 20 s on slow runners.
  }, 60_000);

  it("filters two credentials across status and worktree discovery and exposes no privileged runtime capabilities or retired reads", async () => {
    const f = await fixture();
    const describeIdentity = vi.spyOn(f.identity, "describeIdentity");
    for (const index of [0, 1]) {
      const client = f.clients[index], project = f.projects[index], foreign = f.projects[1 - index];
      // The effective scope and safe view the retired list, status and identity reads returned: own project only.
      const own = await f.status(client, project.id);
      expect(own.value).toEqual({
        id: project.id, name: project.name, port: project.port, actions: all, phase: "stopped", worktreePath: null, claim: "none",
        selectedWorktreePath: null, startedAt: null, managedServer: true, ownClaim: null,
      });
      for (const forbidden of [foreign.id, foreign.name, SENTINEL, "PRIVATE_API_KEY", "pnpm", "environment", "logs", "capacity", "tls", f.issued[index].token]) expect(own.output).not.toContain(forbidden);
      f.git.list.mockClear();
      // Foreign and missing projects are indistinguishable, and refused before any discovery.
      const denied = await f.status(client, foreign.id), missing = await f.status(client, randomUUID());
      expect(denied).toEqual(missing);
      expect(denied.output).toMatch(/^project_access_denied:/);
      // The retired project wait (D3-3c) is no oracle either: one validation refusal for own, foreign and missing.
      await f.expectProjectWaitRetired(client, [project.id, foreign.id, randomUUID()]);
      const deniedClaim = await f.claim(client, 1 - index, { idempotencyKey: "foreign" });
      const missingClaim = await f.call(client, "claim_project", { projectId: randomUUID(), worktreePath: foreign.repositoryPath, reason: "transport verification", idempotencyKey: "missing", ttlSeconds: 120 });
      expect(deniedClaim).toEqual(missingClaim);
      expect(deniedClaim.output).toMatch(/^project_access_denied:/);
      expect(f.git.list).not.toHaveBeenCalled();
      // Worktree discovery under the credential's own scope: a discovered path is claimable, an undiscovered one is not.
      expect((await f.claim(client, index, { worktreePath: `${project.repositoryPath}-undiscovered` })).output).toMatch(/^worktree_unavailable:/);
      const discovered = await f.claim(client, index);
      expect(discovered.value).toMatchObject({ projectId: project.id, worktreePath: project.repositoryPath, startRequested: false, leaseHeld: true });
      expect(f.git.list).toHaveBeenCalledWith(project.repositoryPath);
      expect(f.git.list).not.toHaveBeenCalledWith(foreign.repositoryPath);
      expect((await f.call(client, "release_project_claim", { projectId: project.id, reservationId: discovered.value.reservationId })).value).toMatchObject({ released: true });
      const names = (await client.listTools()).tools.map(tool => tool.name);
      expect(names).toEqual(expect.arrayContaining(["claim_project", "start_project", "restart_project", "stop_project", "wait_for_status_change"]));
      for (const name of ["get_runtime_logs", "get_server_capacity", "set_project_environment", "save_environment_profile", "issue_runtime_credential", "set_runtime_delegation"]) expect(names).not.toContain(name);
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
    // capacity:read keeps the two aggregate resources: the retired project URIs are unknown resources there, with no template.
    f.grant(0, [...all, "capacity:read"], undefined, 1);
    const aggregate = await f.connect(f.issue(0, [...all, "capacity:read"]).token);
    expect((await aggregate.listResources()).resources.map(resource => resource.uri).sort()).toEqual(["worktree-switcher://capacity", "worktree-switcher://tests/queue"]);
    expect((await aggregate.listResourceTemplates()).resourceTemplates).toEqual([]);
    for (const uri of ["worktree-switcher://projects", `worktree-switcher://projects/${f.projects[0].id}/status`, `worktree-switcher://projects/${f.projects[0].id}/worktrees`]) {
      await expect(aggregate.readResource({ uri })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(`Resource ${uri} not found`) });
    }
    for (const name of RETIRED_TOOLS) expect((await f.call(aggregate, name, { projectId: f.projects[0].id })).output).toBe(`MCP error -32602: Tool ${name} not found`);
    expect(describeIdentity).not.toHaveBeenCalled();
    expect(f.processes.start).not.toHaveBeenCalled();
    expect(f.store.getActiveReservation(f.projects[0].id)).toBeNull();
    expect(f.store.getActiveReservation(f.projects[1].id)).toBeNull();
  });

  it("refuses the retired project target of the MCP wait in validation, combined targets included, while current authority decides the scoped view and the run target (D3-3c)", async () => {
    const f = await fixture();
    const client = f.clients[0], projectId = f.projects[0].id, foreignId = f.projects[1].id;
    expect((await f.status(client, projectId)).value).toMatchObject({ id: projectId, phase: "stopped", actions: all });
    // projectId alone, any timeout, for own, foreign and missing projects: one answer, no waiter, no discovery.
    const retired = await f.expectProjectWaitRetired(client, [projectId, foreignId, randomUUID()]);
    expect(retired).not.toMatch(/project_access_denied/);
    // Beside a run target projectId still fails validation, for own and foreign projects alike.
    const combined = new Set<string>();
    for (const target of [projectId, foreignId]) {
      const result = await f.call(client, "wait_for_status_change", { projectId: target, runId: randomUUID(), cursor: "unobserved", timeoutMs: 3000 });
      expect(result.output).toMatch(WAIT_VALIDATION);
      combined.add(result.output);
    }
    expect(combined.size).toBe(1);
    expect(f.service.statusWaitDiagnostics().waiters).toBe(0);
    // The run target remains and refuses a run this credential never queued with the scoped refusal.
    const unknownRun = await f.runWait(client);
    expect(unknownRun.output).toMatch(/^project_access_denied:/);
    // A change is visible to the authorized view; project.wait on /mcp/operations now delivers it.
    f.runtimes.get(projectId)!.phase = "running";
    const changed = await f.status(client, projectId);
    expect(changed.value).toMatchObject({ id: projectId, phase: "running" });
    expect(changed.output).not.toMatch(/capacity|testQueue|logs|environment/);
    f.authority.revokeDelegation({ principalId: f.agents[0].id, projectId, expectedRevision: 1 });
    // A fresh read after the revocation is refused at once; no resource view exists to discover instead.
    expect((await f.status(client, projectId)).output).toMatch(/^project_access_denied:/);
    // The revocation changes neither retired answer, and the session still authenticates for the run target.
    expect(await f.expectProjectWaitRetired(client, [projectId, randomUUID()])).toBe(retired);
    expect((await f.call(client, "wait_for_status_change", { projectId, runId: randomUUID(), cursor: "unobserved", timeoutMs: 1 })).output).toBe([...combined][0]);
    expect(await f.runWait(client)).toEqual(unknownRun);
    await f.expectRetiredReadsAbsent(client, [projectId]);
    expect(f.git.list).not.toHaveBeenCalled();
    expect(f.service.statusWaitDiagnostics().waiters).toBe(0);
    // The other credential keeps its own project.
    expect((await f.status(f.clients[1], foreignId)).value).toMatchObject({ id: foreignId, actions: all });
  });

  it("rechecks authority after asynchronous worktree discovery", async () => {
    const f = await fixture();
    const projectId = f.projects[0].id;
    f.git.list.mockImplementationOnce(async () => {
      f.authority.revokeDelegation({ principalId: f.agents[0].id, projectId, expectedRevision: 1 });
      return f.worktrees.get(f.projects[0].repositoryPath)!;
    });
    // The claim discovers worktrees, then rechecks: the revocation during discovery refuses it and stores nothing.
    expect((await f.claim(f.clients[0])).output).toMatch(/^project_access_denied:/);
    expect(f.git.list).toHaveBeenCalledOnce();
    expect(f.store.getActiveReservation(projectId)).toBeNull();
    expect(f.processes.start).not.toHaveBeenCalled();
  });

  it("answers the retired identity administration route with a terminal 404 for every action and caller, before authentication, recording no credential usage (D3-3b)", async () => {
    // No eager MCP client: their unawaited SSE GETs would authenticate while the spies below observe.
    // No MCP session exists until the spies are restored, so every observed call would come from the route.
    const f = await fixture(undefined, false, false, false);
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

  it("separates read, claim and control rights and binds a lease to its session and credential", async () => {
    const f = await fixture();
    const reader = await f.connect(f.issue(0, ["projects:read"]).token);
    expect((await f.claim(reader)).error).toBe(true);
    expect(f.store.getActiveReservation(f.projects[0].id)).toBeNull();
    const blindClaimant = await f.connect(f.issue(0, ["claims:manage"]).token);
    expect((await f.status(blindClaimant, f.projects[0].id)).output).toMatch(/^project_access_denied:/);
    const blindClaim = await f.claim(blindClaimant);
    expect(blindClaim.value).toMatchObject({ startRequested: false, leaseHeld: true, status: null });
    expect((await f.call(blindClaimant, "release_project_claim", { projectId: f.projects[0].id, reservationId: blindClaim.value.reservationId })).error).toBe(false);
    const claimCredential = f.issue(0, ["projects:read", "claims:manage"]);
    const claimOnly = await f.connect(claimCredential.token);
    expect((await f.claim(claimOnly, 0, { start: true })).error).toBe(true);
    expect(f.processes.start).not.toHaveBeenCalled();
    const held = await f.claim(claimOnly);
    expect(held.value).toMatchObject({ startRequested: false, leaseHeld: true, status: { phase: "stopped", claim: "own" } });
    const target = { projectId: f.projects[0].id, reservationId: held.value.reservationId };
    expect((await f.call(claimOnly, "start_project", { ...target, idempotencyKey: "denied-start" })).error).toBe(true);
    const otherSession = await f.connect(claimCredential.token);
    for (const client of [f.clients[0], otherSession]) {
      for (const name of ["renew_project_claim", "release_project_claim", "start_project"]) expect((await f.call(client, name, { ...target, ...(name === "start_project" ? { idempotencyKey: "stolen" } : {}) })).error).toBe(true);
      const status = (await f.status(client, target.projectId)).value;
      expect(status).toMatchObject({ claim: "other", ownClaim: null });
      expect(JSON.stringify(status)).not.toContain(target.reservationId);
    }
    expect(f.store.getActiveReservation(target.projectId)?.id).toBe(target.reservationId);
    expect((await f.call(claimOnly, "release_project_claim", target)).value).toMatchObject({ released: true });
    const full = await f.claim(f.clients[0], 0, { start: true, idempotencyKey: "explicit-start" });
    expect(full.value).toMatchObject({ startRequested: true, status: { phase: "running" } });
    expect(f.processes.start).toHaveBeenCalledOnce();
    expect((await f.claim(f.clients[0], 0, { start: true, idempotencyKey: "explicit-start" })).value.reservationId).toBe(full.value.reservationId);
    const operation = { projectId: target.projectId, reservationId: full.value.reservationId, idempotencyKey: "restart" };
    const restarted = await f.call(f.clients[0], "restart_project", operation);
    expect(restarted.value).toMatchObject({ outcome: "completed", replayed: false, leaseHeld: true });
    expect((await f.call(f.clients[0], "restart_project", operation)).value).toMatchObject({ replayed: true, operationId: restarted.value.operationId });
    expect(f.processes.start).toHaveBeenCalledTimes(2);
    const stopped = await f.call(f.clients[0], "stop_project", { ...operation, idempotencyKey: "stop" });
    expect(stopped.value).toMatchObject({ outcome: "completed", leaseHeld: true, runtime: { phase: "stopped" } });
    expect((await f.call(f.clients[0], "renew_project_claim", { projectId: target.projectId, reservationId: full.value.reservationId, ttlSeconds: 90 })).error).toBe(false);
    expect((await f.call(f.clients[0], "release_project_claim", { projectId: target.projectId, reservationId: full.value.reservationId })).error).toBe(false);
  });

  it("rejects changed claim retries and preserves the original renewal deadline on identical retries", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = new ManualMcpClock(Date.now(), now => vi.setSystemTime(now));
    const f = await fixture(clock), client = f.clients[0];
    const input = { idempotencyKey: "short-claim", ttlSeconds: 30, start: false };
    const acquired = await f.claim(client, 0, input);
    const projectId = f.projects[0].id;
    const original = f.store.getActiveReservation(projectId)!;
    clock.advance(9_000);
    for (const changed of [{ ttlSeconds: 1800 }, { start: true }]) {
      const result = await f.claim(client, 0, { ...input, ...changed });
      expect(result.error).toBe(true);
      expect(result.output).toContain("idempotency_conflict");
    }
    expect((await f.claim(client, 0, input)).value.reservationId).toBe(acquired.value.reservationId);
    expect(f.store.getActiveReservation(projectId)?.expiresAt).toBe(original.expiresAt);
    expect(f.processes.start).not.toHaveBeenCalled();
    clock.advance(2_000);
    const renewed = f.store.getActiveReservation(projectId)!;
    expect(renewed.id).toBe(original.id);
    expect(Date.parse(renewed.expiresAt!)).toBeGreaterThan(Date.parse(original.expiresAt!));
  });

  it.each(["released", "expired"] as const)("refuses retained runtime successes and failures after the original claim is %s", async mode => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = new ManualMcpClock(Date.now(), now => vi.setSystemTime(now));
    const f = await fixture(clock), client = f.clients[0], projectId = f.projects[0].id;
    const acquired = await f.claim(client, 0, { start: true });
    const target = { projectId, reservationId: acquired.value.reservationId };
    const success = { ...target, idempotencyKey: "retained-success" };
    expect((await f.call(client, "start_project", success)).value).toMatchObject({ outcome: "noop", leaseHeld: true });
    f.processes.start.mockRejectedValueOnce(new Error(SENTINEL));
    const failure = { ...target, idempotencyKey: "retained-failure" };
    expect((await f.call(client, "restart_project", failure)).value).toMatchObject({ outcome: "failed", leaseHeld: true });
    for (const [tool, input] of [["start_project", success], ["restart_project", failure]] as const) {
      expect((await f.call(client, tool, input)).value).toMatchObject({ replayed: true });
    }
    const starts = f.processes.start.mock.calls.length, stops = f.processes.stop.mock.calls.length;
    if (mode === "released") f.store.releaseReservation(projectId, "local-user", true);
    // Advance wall time without running renewal timers: the session still holds its old handle.
    else vi.setSystemTime(Date.now() + 121_000);
    expect(f.store.getActiveReservation(projectId)).toBeNull();
    for (const [tool, input] of [["start_project", success], ["restart_project", failure]] as const) {
      const denied = await f.call(client, tool, input);
      expect(denied.error).toBe(true);
      expect(denied.output).toMatch(/^claim_stale:/);
      expect(denied.output).not.toContain("leaseHeld");
    }
    expect(f.processes.start).toHaveBeenCalledTimes(starts);
    expect(f.processes.stop).toHaveBeenCalledTimes(stops);
  });

  it("reauthorizes receipt/claim replays after delegation revocation and stops automatic renewal without releasing or stopping", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = new ManualMcpClock(Date.now(), now => vi.setSystemTime(now));
    const f = await fixture(clock), client = f.clients[0];
    const acquired = await f.claim(client, 0, { start: true, idempotencyKey: "claim-replay" });
    const reservationId = acquired.value.reservationId, projectId = f.projects[0].id;
    const input = { projectId, reservationId, idempotencyKey: "runtime-replay" };
    expect((await f.call(client, "start_project", input)).value.outcome).toBe("noop");
    const lease = f.store.getActiveReservation(projectId)!;
    f.authority.revokeDelegation({ principalId: f.agents[0].id, projectId, expectedRevision: 1 });
    expect((await f.call(client, "start_project", input)).error).toBe(true);
    expect((await f.claim(client, 0, { start: true, idempotencyKey: "claim-replay" })).error).toBe(true);
    expect((await f.status(client, projectId)).output).toMatch(/^project_access_denied:/);
    for (const name of ["renew_project_claim", "release_project_claim"]) expect((await f.call(client, name, { projectId, reservationId })).error).toBe(true);
    clock.advance(45_000);
    expect(f.store.getActiveReservation(projectId)).toMatchObject({ id: reservationId, expiresAt: lease.expiresAt });
    expect(f.runtimes.get(projectId)?.phase).toBe("running");
    expect(f.processes.stop).not.toHaveBeenCalled();
    clock.advance(80_000);
    expect(f.store.getActiveReservation(projectId)).toBeNull();
    expect(f.runtimes.get(projectId)?.phase).toBe("running");
  });

  it("revokes a rotated credential on the next MCP call and prevents a replacement session adopting its lease", async () => {
    const f = await fixture(), client = f.clients[0], projectId = f.projects[0].id;
    const held = await f.claim(client);
    const rotated = f.authority.rotate({ credentialId: f.issued[0].credential.id, projects: [{ projectId, actions: ["projects:read", "claims:manage"] }] });
    await expect(f.runWait(client)).rejects.toMatchObject({ code: 401 });
    const replacement = await f.connect(rotated.token);
    const status = (await f.status(replacement, projectId)).value;
    expect(status).toMatchObject({ actions: ["projects:read", "claims:manage"], claim: "other", ownClaim: null });
    expect((await f.call(replacement, "renew_project_claim", { projectId, reservationId: held.value.reservationId })).error).toBe(true);
    expect(f.store.getActiveReservation(projectId)?.id).toBe(held.value.reservationId);
    // The removed HTTP revoke-token (D3-1c, row 11.10) left with the whole route (D3-3b): the replacement session keeps working.
    expect((await f.admin({ action: "revoke-token", credentialId: rotated.credential.id })).status).toBe(404);
    expect((await f.status(replacement, projectId)).error).toBe(false);
    expect((await f.runWait(replacement)).output).toMatch(/^project_access_denied:/);
    f.agentTokens.revoke(rotated.credential.id);
    await expect(f.runWait(replacement)).rejects.toMatchObject({ code: 401 });
    await expect(f.status(replacement, projectId)).rejects.toThrow();
  });

  it("applies credential/delegation expiry and sponsor disablement while sponsorship needs no sponsor session", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = new ManualMcpClock(Date.now(), now => vi.setSystemTime(now));
    const f = await fixture(clock);
    const expiring = await f.connect(f.issue(0, all, new Date(Date.now() + 60_000).toISOString()).token);
    f.grant(0, all, new Date(Date.now() + 60_000).toISOString(), 1);
    clock.advance(61_000);
    await expect(f.runWait(expiring)).rejects.toMatchObject({ code: 401 });
    expect((await f.status(f.clients[0], f.projects[0].id)).output).toMatch(/^project_access_denied:/);
    // The second delegation has no expiry and the agent credential is durable.
    clock.advance(240_000);
    expect((await f.status(f.clients[1], f.projects[1].id)).value).toMatchObject({ id: f.projects[1].id, actions: all });
    // The sponsor is an account, not a session: it holds no credential at all.
    expect(f.store.listPrincipalCredentials(f.authority.sponsor.id)).toEqual([]);
    f.authority.disableSponsor();
    expect((await f.status(f.clients[1], f.projects[1].id)).output).toMatch(/^project_access_denied:/);
  });
});

describe("independent scoped configuration transport boundaries", () => {
  it("isolates two principals/projects and preserves old credentials when delegations gain actions", async () => {
    const f = await fixture();
    for (const index of [0, 1]) {
      const { client } = await f.configurationClient(index);
      const projectId = f.projects[index].id, worktreePath = f.projects[index].repositoryPath;
      f.git.list.mockClear();
      const requests: Array<[string, Record<string, unknown>]> = [
        ["list_environment_profiles", {}],
        ["get_project_configuration", { worktreePath }],
        ["select_environment_profile", { name: "staging", expectedRevision: 2, idempotencyKey: "select" }],
        ["set_test_preset_timeout", { worktreePath, presetId: "node:test", timeoutMs: 1000, expectedRevision: 2, idempotencyKey: "timeout" }],
      ];
      for (const [name, args] of requests) {
        // Existing credentials retain the three-action ceiling, even in their existing session.
        expect((await f.call(f.clients[index], name, { ...args, projectId })).output).toMatch(/^project_access_denied:/);
        const denied = await f.call(client, name, { ...args, projectId: f.projects[1 - index].id });
        const missing = await f.call(client, name, { ...args, projectId: randomUUID(), ...(args.idempotencyKey ? { idempotencyKey: `${args.idempotencyKey}-missing` } : {}) });
        expect(denied).toEqual(missing);
        expect(denied.error).toBe(true);
      }
      expect(f.git.list).not.toHaveBeenCalled();
      const profiles = await f.call(client, "list_environment_profiles", { projectId });
      expect(profiles.value).toEqual({ schemaVersion: 1, projectId, configurationRevision: 2, selectedProfile: "default", profiles: [{ name: "default" }, { name: "staging" }] });
      const config = await f.call(client, "get_project_configuration", { projectId, worktreePath });
      expect(config.value).toEqual({ schemaVersion: 1, projectId, configurationRevision: 2, presets: [{ id: "node:test", timeoutMs: 900_000, overrideTimeoutMs: null }] });
      for (const result of [profiles, config]) expect(result.output).not.toContain(f.projects[1 - index].id);
      // A different session using the same credential has the same ceiling.
      const oldSession = await f.connect(f.issued[index].token);
      expect((await f.call(oldSession, "list_environment_profiles", { projectId })).error).toBe(true);
    }
    expect(f.audits()).toEqual([]);
  });

  it("separates profile and timeout metadata/mutations without requiring discovery or claim rights", async () => {
    const f = await fixture();
    const { client: profiles } = await f.configurationClient(0, ["profiles:select"]);
    const config = await f.connect(f.issue(0, ["config:write"]).token);
    const projectId = f.projects[0].id, worktreePath = f.projects[0].repositoryPath;
    const select = { projectId, name: "staging", expectedRevision: 2, idempotencyKey: "select" };
    const timeout = { projectId, worktreePath, presetId: "node:test", timeoutMs: 1000, expectedRevision: 3, idempotencyKey: "timeout" };
    expect((await f.call(config, "list_environment_profiles", { projectId })).error).toBe(true);
    expect((await f.call(config, "select_environment_profile", select)).error).toBe(true);
    expect((await f.call(profiles, "get_project_configuration", { projectId, worktreePath })).error).toBe(true);
    expect((await f.call(profiles, "set_test_preset_timeout", timeout)).error).toBe(true);
    for (const client of [profiles, config]) {
      expect((await f.status(client, projectId)).output).toMatch(/^project_access_denied:/);
      expect((await f.claim(client)).error).toBe(true);
    }
    expect((await f.call(profiles, "select_environment_profile", { ...select, idempotencyKey: "permitted-select" })).value).toMatchObject({ outcome: "completed", configurationRevision: 3 });
    expect((await f.call(config, "set_test_preset_timeout", { ...timeout, idempotencyKey: "permitted-timeout" })).value).toMatchObject({ outcome: "completed", configurationRevision: 4 });
    expect(f.store.getActiveReservation(projectId)).toBeNull();
    expect(f.processes.start).not.toHaveBeenCalled();
    expect(f.processes.stop).not.toHaveBeenCalled();
  });

  it("rejects field injection, HTTP config bypasses, privileged tools and resources", async () => {
    const f = await fixture(), { client, credential } = await f.configurationClient();
    const projectId = f.projects[0].id, worktreePath = f.projects[0].repositoryPath;
    const select = { projectId, name: "staging", expectedRevision: 2, idempotencyKey: "select" };
    const timeout = { projectId, worktreePath, presetId: "node:test", timeoutMs: 1000, expectedRevision: 2, idempotencyKey: "timeout" };
    for (const extra of [{ environment: { INJECTED: SENTINEL } }, { tls: { keyPath: SENTINEL } }, { executable: "sh" }, { args: ["-c", SENTINEL] },
      { role: "manager" }, { actions: ["config:write"] }, { restart: true }, { create: true }, { testProfile: "unit" }, { serverProfile: "default" }, { vault: "dev" }]) {
      for (const [name, input] of [["select_environment_profile", select], ["set_test_preset_timeout", timeout]] as const) {
        expect((await f.call(client, name, { ...input, ...extra })).error).toBe(true);
      }
    }
    for (const timeoutMs of [0, -1, 1.5, 86_400_001, "1000"]) expect((await f.call(client, "set_test_preset_timeout", { ...timeout, timeoutMs })).error).toBe(true);
    expect((await f.call(client, "set_test_preset_timeout", { ...timeout, presetId: "node:undiscovered" })).output).toMatch(/^preset_not_found:/);
    expect((await f.call(client, "get_project_configuration", { projectId, worktreePath: `${worktreePath}/../Alpha` })).output).toMatch(/^worktree_unavailable:/);
    const names = (await client.listTools()).tools.map(tool => tool.name);
    for (const name of ["set_project_environment", "save_environment_profile", "delete_environment_profile", "save_test_environment_profile", "assign_test_preset_profile", "set_runtime_delegation"]) {
      expect(names).not.toContain(name);
      expect((await f.call(client, name, { projectId })).error).toBe(true);
    }
    const configOnly = await f.connect(f.issue(0, ["config:write"]).token);
    await f.expectRetiredReadsAbsent(configOnly, [projectId]);
    // Without projects:read the scoped view is refused; the retired project wait answers validation alone (D3-3c).
    expect((await f.status(configOnly, projectId)).output).toMatch(/^project_access_denied:/);
    await f.expectProjectWaitRetired(configOnly, [projectId, f.projects[1].id]);
    for (const [suffix, body] of [
      ["environment", { environment: { INJECTED: SENTINEL } }],
      ["environment-profiles", { name: "new", environment: {} }],
      ["environment-profile-selection", { name: "staging" }],
      ["test-environment-profiles", { name: "new", environment: {} }],
      ["test-preset-timeouts", { presetId: "node:test", timeoutMs: 1000 }],
    ] as const) {
      const response = await fetch(`${f.base}/api/projects/${projectId}/${suffix}`, { method: "POST", headers: { Authorization: `Bearer ${credential.token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      expect(response.status).toBe(401);
      expect(await response.text()).not.toContain(SENTINEL);
    }
    expect(f.store.getProjectConfigurationRevision(projectId)).toBe(2);
    expect(f.audits()).toEqual([]);
  });

  it("changes only future queue admissions project-wide on a verification-only project and bounds metadata", async () => {
    const f = await fixture(undefined, true), { client } = await f.configurationClient(0, ["config:write"]);
    const projectId = f.projects[0].id, worktreePath = f.projects[0].repositoryPath, feature = `${worktreePath}-feature`;
    f.worktrees.get(worktreePath)!.push({ ...f.worktrees.get(worktreePath)![0], path: feature });
    await f.service.enqueueTest(projectId, worktreePath, "node:test");
    const admitted = f.enqueue.mock.lastCall![0];
    expect(admitted.command.preset.timeoutMs).toBe(900_000);
    const request = { projectId, worktreePath: feature, presetId: "node:test", timeoutMs: 1, expectedRevision: 2, idempotencyKey: "future" };
    expect((await f.call(client, "set_test_preset_timeout", request)).value).toMatchObject({ outcome: "completed", configurationRevision: 3 });
    await f.service.enqueueTest(projectId, worktreePath, "node:test");
    const overridden = f.enqueue.mock.lastCall![0];
    expect(overridden.command.preset.timeoutMs).toBe(1);
    expect(admitted.command.preset.timeoutMs).toBe(900_000);
    expect((await f.call(client, "set_test_preset_timeout", { ...request, timeoutMs: null, expectedRevision: 3, idempotencyKey: "restore" })).value).toMatchObject({ outcome: "completed", configurationRevision: 4 });
    await f.service.enqueueTest(projectId, feature, "node:test");
    expect(f.enqueue.mock.lastCall![0].command.preset.timeoutMs).toBe(900_000);
    expect(overridden.command.preset.timeoutMs).toBe(1);
    for (let index = 0; index < 256; index++) f.presets.push({ id: `node:test-${index}`, name: SENTINEL, adapter: "node", timeoutMs: 900_000 });
    const listed = await f.call(client, "get_project_configuration", { projectId, worktreePath });
    expect(listed.value.presets).toHaveLength(256);
    expect(f.store.getActiveReservation(projectId)).toBeNull();
    expect(f.processes.start).not.toHaveBeenCalled();
  });

  it("keeps profile and timeout receipts, retries, no-ops and audit attributable and secret-free", async () => {
    const f = await fixture(), { client, credential } = await f.configurationClient();
    const projectId = f.projects[0].id;
    const select = { projectId, name: "staging", expectedRevision: 2, idempotencyKey: "select" };
    const selected = (await f.call(client, "select_environment_profile", select)).value;
    expect(selected).toMatchObject({ schemaVersion: 1, projectId, operation: "select_environment_profile", outcome: "completed", replayed: false, configurationRevision: 3, selectedProfile: "staging" });
    expect((await f.call(client, "select_environment_profile", select)).value).toEqual({ ...selected, replayed: true });
    expect((await f.call(client, "select_environment_profile", { ...select, name: "default" })).output).toMatch(/^idempotency_conflict:/);
    // Configuration and runtime operations share one key namespace.
    const runtimeClaim = (await f.claim(client, 0, { idempotencyKey: "runtime-claim" })).value;
    expect((await f.call(client, "stop_project", { projectId, reservationId: runtimeClaim.reservationId, idempotencyKey: "select" })).output).toMatch(/^idempotency_conflict:/);
    await f.call(client, "release_project_claim", { projectId, reservationId: runtimeClaim.reservationId });
    const noOp = (await f.call(client, "select_environment_profile", { ...select, expectedRevision: 3, idempotencyKey: "noop" })).value;
    expect(noOp).toMatchObject({ outcome: "noop", configurationRevision: 3 });
    const stale = { ...select, idempotencyKey: "stale" };
    expect((await f.call(client, "select_environment_profile", stale)).output).toMatch(/^revision_conflict:/);
    expect((await f.call(client, "select_environment_profile", { ...stale, expectedRevision: 3 })).output).toMatch(/^idempotency_conflict:/);
    const timeout = { projectId, worktreePath: f.projects[0].repositoryPath, presetId: "node:test", timeoutMs: 86_400_000, expectedRevision: 3, idempotencyKey: "timeout" };
    const changed = (await f.call(client, "set_test_preset_timeout", timeout)).value;
    expect(changed).toMatchObject({ operation: "set_test_preset_timeout", outcome: "completed", configurationRevision: 4, timeoutMs: 86_400_000 });
    expect((await f.call(client, "set_test_preset_timeout", timeout)).value).toEqual({ ...changed, replayed: true });
    const audits = f.audits();
    expect(audits).toHaveLength(2);
    expect(audits.map(row => row.actor)).toEqual(Array(2).fill(`principal:${f.agents[0].id}`));
    expect(audits.map(row => JSON.parse(row.details_json))).toEqual([
      expect.objectContaining({ credentialId: credential.credential.id, operationId: selected.operationId, previousRevision: 2, revision: 3, reservationId: null }),
      expect.objectContaining({ credentialId: credential.credential.id, operationId: changed.operationId, previousRevision: 3, revision: 4, presetId: "node:test", timeoutMs: 86_400_000 }),
    ]);
    for (const secret of [SENTINEL, "PRIVATE_API_KEY", "PRIVATE_STAGE_KEY", "agent:mcp:", credential.token, f.installationToken]) expect(JSON.stringify([selected, noOp, changed, audits])).not.toContain(secret);
    // Compatibility writes invalidate fresh requests; retained results stay historical.
    await f.service.setProjectEnvironment(projectId, { PRIVATE_API_KEY: SENTINEL });
    expect((await f.call(client, "set_test_preset_timeout", { ...timeout, expectedRevision: 4, idempotencyKey: "after-compatibility" })).output).toMatch(/^revision_conflict:/);
    expect((await f.call(client, "set_test_preset_timeout", timeout)).value).toEqual({ ...changed, replayed: true });
    const other = await f.connect(credential.token);
    expect((await f.call(other, "set_test_preset_timeout", timeout)).output).toMatch(/^revision_conflict:/);
    expect(f.audits()).toHaveLength(2);
  });

  it("uses the own claim's worktree and refuses foreign, human, rotated and stale ownership", async () => {
    const f = await fixture(), { client, credential } = await f.configurationClient();
    const projectId = f.projects[0].id, main = f.projects[0].repositoryPath, feature = `${main}-feature`;
    f.worktrees.get(main)!.push({ ...f.worktrees.get(main)![0], path: feature });
    f.store.setSelectedWorktree(projectId, main);
    const claim = (await f.claim(client, 0, { worktreePath: feature })).value;
    expect(f.store.getProject(projectId)!.selectedWorktreePath).toBe(main);
    const input = { projectId, worktreePath: feature, presetId: "node:test", timeoutMs: 1000, expectedRevision: 2, idempotencyKey: "own", reservationId: claim.reservationId };
    expect((await f.call(client, "set_test_preset_timeout", { ...input, worktreePath: main, idempotencyKey: "wrong-path" })).output).toMatch(/^claim_worktree_mismatch:/);
    const sameCredential = await f.connect(credential.token);
    f.authority.delegate({ principalId: f.agents[1].id, projectId, actions: configurationActions, expectedRevision: 0 });
    const foreign = f.authority.issue({ principalId: f.agents[1].id, label: "foreign", projects: [{ projectId, actions: configurationActions }] });
    for (const other of [sameCredential, await f.connect(foreign.token)]) {
      expect((await f.call(other, "set_test_preset_timeout", input)).output).toMatch(/^claim_not_owned:/);
      expect((await f.call(other, "set_test_preset_timeout", { projectId, worktreePath: feature, presetId: "node:test", timeoutMs: 1000, expectedRevision: 2, idempotencyKey: "no-claim" })).output).toMatch(/^claim_required:/);
    }
    expect((await f.call(client, "set_test_preset_timeout", input)).value).toMatchObject({ outcome: "completed", configurationRevision: 3 });
    const select = { projectId, name: "staging", expectedRevision: 3, idempotencyKey: "profile", reservationId: claim.reservationId };
    f.runtimes.get(projectId)!.phase = "running";
    expect((await f.call(client, "select_environment_profile", select)).output).toMatch(/^runtime_active:/);
    f.runtimes.get(projectId)!.phase = "stopped";
    expect((await f.call(client, "select_environment_profile", { ...select, idempotencyKey: "stopped" })).value).toMatchObject({ outcome: "completed", configurationRevision: 4 });
    const rotated = f.authority.rotate({ credentialId: credential.credential.id });
    const replacement = await f.connect(rotated.token);
    await expect(f.call(client, "set_test_preset_timeout", input)).rejects.toMatchObject({ code: 401 });
    expect((await f.call(replacement, "set_test_preset_timeout", input)).output).toMatch(/^claim_not_owned:/);
    f.store.releaseReservation(projectId, "test", true);
    expect((await f.call(replacement, "set_test_preset_timeout", { ...input, expectedRevision: 4, idempotencyKey: "stale" })).output).toMatch(/^claim_not_owned:/);
    const held = f.store.acquireReservation({ projectId, worktreePath: main, kind: "human", owner: SENTINEL, reason: SENTINEL });
    expect((await f.call(replacement, "select_environment_profile", { projectId, name: "default", expectedRevision: 4, idempotencyKey: "human" })).output).toMatch(/^claim_required:/);
    expect(f.store.getActiveReservation(projectId)?.id).toBe(held.id);
    expect(f.store.getProjectConfigurationRevision(projectId)).toBe(4);
    expect(f.audits()).toHaveLength(2);
    expect(f.processes.start).not.toHaveBeenCalled();
    expect(f.processes.stop).not.toHaveBeenCalled();
  });

  it.each(["delegation-revoked", "delegation-expired", "sponsor-disabled", "credential-expired", "credential-revoked"] as const)("reauthorizes both successful and failed cached configuration requests after %s", async mode => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const clock = new ManualMcpClock(Date.now(), now => vi.setSystemTime(now));
    const f = await fixture(clock);
    const expiry = new Date(Date.now() + 60_000).toISOString();
    const { client, credential } = await f.configurationClient(0, configurationActions, mode === "credential-expired" ? expiry : undefined);
    const projectId = f.projects[0].id;
    const success = { projectId, name: "staging", expectedRevision: 2, idempotencyKey: "success" };
    const failed = { ...success, idempotencyKey: "failure" };
    expect((await f.call(client, "select_environment_profile", success)).value.outcome).toBe("completed");
    expect((await f.call(client, "select_environment_profile", failed)).output).toMatch(/^revision_conflict:/);
    if (mode === "delegation-revoked") f.authority.revokeDelegation({ principalId: f.agents[0].id, projectId, expectedRevision: 2 });
    if (mode === "delegation-expired") { f.grant(0, configurationActions, expiry, 2); clock.advance(61_000); }
    if (mode === "sponsor-disabled") f.authority.disableSponsor();
    if (mode === "credential-expired") clock.advance(61_000);
    if (mode === "credential-revoked") f.agentTokens.revoke(credential.credential.id);
    for (const input of [success, failed]) {
      if (mode.startsWith("credential-")) await expect(f.call(client, "select_environment_profile", input)).rejects.toMatchObject({ code: 401 });
      else expect((await f.call(client, "select_environment_profile", input)).output).toMatch(/^project_access_denied:/);
    }
    expect(f.audits()).toHaveLength(1);
    expect(f.store.getProjectConfigurationRevision(projectId)).toBe(3);
  });
});
