import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ControlService } from "./control-service";
import { DirectoryBrowser } from "./directory-browser";
import { EventStream } from "./events";
import { createControllerServer, type ControllerServer } from "./http-server";
import { IdentityError, type IdentityService } from "./modules/identity";
import { directAdmission, type DatabaseAdmission } from "./database-admission";

const controllers: ControllerServer[] = [];
const directories: string[] = [];

async function fixture(options: {
  publicOrigin?: string;
  identity?: IdentityService;
  admission?: DatabaseAdmission;
  authentication?: Parameters<typeof createControllerServer>[0]["authentication"];
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-http-"));
  directories.push(directory);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "index.html"), "<!doctype html><title>Switcher</title>");
  const capacity = { enabled: true, limit: 2, used: 0, available: 2, holders: [] };
  const testQueue = { limit: 1, running: 0, queued: 0 };
  const dashboard = vi.fn(async () => ({ projects: [], capacity, testQueue }));
  const dashboardLive = vi.fn(() => ({ projects: [], capacity, testQueue }));
  const refreshProjectMetadata = vi.fn(async () => ({
    project: { id: "project-1" }, runtime: { error: null }, reservation: null,
    worktrees: [], storage: [], testPresets: [], testRuns: [],
  }));
  const addProject = vi.fn(async () => ({ id: "project-1" }));
  const removeProject = vi.fn(async () => ({ id: "project-1", name: "App" }));
  const executeKnowledge = vi.fn(() => ({ ok: true }));
  const setProjectTls = vi.fn(async () => undefined);
  const setProjectEnvironment = vi.fn(() => ({ id: "project-1" }));
  const saveEnvironmentProfile = vi.fn(async () => ({ id: "project-1" }));
  const selectEnvironmentProfile = vi.fn(async () => ({ id: "project-1" }));
  const deleteEnvironmentProfile = vi.fn(() => ({ id: "project-1" }));
  const testEnvironmentProfiles = vi.fn(() => ({ profiles: [], presetProfiles: {}, systemVariableNames: ["PATH"] }));
  const redactedTestProject = {
    id: "project-1",
    testEnvironmentProfiles: [{ name: "e2e", variableNames: ["E2E_RESET_DB_CONFIRM"] }],
  };
  const saveTestEnvironmentProfile = vi.fn(async () => redactedTestProject);
  const deleteTestEnvironmentProfile = vi.fn(async () => redactedTestProject);
  const setTestPresetTimeout = vi.fn(async () => redactedTestProject);
  const assignTestPresetProfile = vi.fn(async () => redactedTestProject);
  const setServerCapacity = vi.fn(() => capacity);
  const setTestQueueLimit = vi.fn(() => testQueue);
  const enqueueTest = vi.fn(async () => ({ id: "run-1", phase: "queued" }));
  const cancelTest = vi.fn(async () => ({ id: "run-1", phase: "cancelled" }));
  const testRun = vi.fn(() => ({ id: "run-1", phase: "running" }));
  const runtimeMetrics = vi.fn(() => ({ projects: [] }));
  const refreshWorktreeStorage = vi.fn(async () => undefined);
  const deleteWorktreeCache = vi.fn(async () => ({ cache: "next" as const, worktreePath: "/code/web-feature", removed: true }));
  const listDirectories = vi.fn(async () => ({
    root: "/home/test",
    current: "/home/test",
    parent: null,
    directories: [{ name: "code", path: "/home/test/code" }],
    files: [],
  }));
  const service = { addProject, executeKnowledge, setTestPresetTimeout, assignTestPresetProfile, cancelTest, dashboard, dashboardLive, deleteEnvironmentProfile, deleteTestEnvironmentProfile, saveTestEnvironmentProfile, testEnvironmentProfiles, deleteWorktreeCache, enqueueTest, refreshProjectMetadata, refreshWorktreeStorage, removeProject, runtimeMetrics, saveEnvironmentProfile, selectEnvironmentProfile, setProjectEnvironment, setProjectTls, setServerCapacity, setTestQueueLimit, testRun } as unknown as ControlService;
  const controller = createControllerServer({
    service,
    directoryBrowser: { list: listDirectories } as unknown as DirectoryBrowser,
    events: new EventStream(),
    mcpStatus: () => ({
      phase: "running",
      endpoint: "http://127.0.0.1:47832/mcp",
      transport: "streamable-http",
      network: "loopback",
      authentication: "bearer",
      activeSessions: 2,
    }),
    webRoot: directory,
    host: "0.0.0.0",
    port: 0,
    accessToken: "test-access-token",
    publicOrigin: options.publicOrigin,
    identity: options.identity,
    admission: options.admission,
    authentication: options.authentication,
  });
  controllers.push(controller);
  await new Promise<void>((resolve, reject) => {
    controller.server.once("error", reject);
    controller.server.listen(0, "127.0.0.1", resolve);
  });
  const address = controller.server.address() as AddressInfo;
  return { addProject, executeKnowledge, setTestPresetTimeout, assignTestPresetProfile, base: `http://127.0.0.1:${address.port}`, cancelTest, deleteTestEnvironmentProfile, saveTestEnvironmentProfile, testEnvironmentProfiles, dashboard, dashboardLive, deleteEnvironmentProfile, deleteWorktreeCache, enqueueTest, listDirectories, refreshProjectMetadata, refreshWorktreeStorage, removeProject, runtimeMetrics, saveEnvironmentProfile, selectEnvironmentProfile, setProjectEnvironment, setProjectTls, setServerCapacity, setTestQueueLimit, testRun };
}

afterEach(async () => {
  await Promise.all(controllers.splice(0).map((controller) => controller.close()));
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("controller access boundary", () => {
  it("allows the inline bootstrap scripts required by a static Next.js export", async () => {
    const { base } = await fixture();
    const response = await fetch(base);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self' 'unsafe-inline'");
  });

  it("protects dashboard data with the pairing token", async () => {
    const { base, dashboard } = await fixture();
    expect((await fetch(`${base}/api/dashboard`)).status).toBe(401);

    const response = await fetch(`${base}/api/dashboard`, {
      headers: { "X-Worktree-Control-Token": "test-access-token" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      projects: [],
      capacity: { enabled: true, limit: 2, used: 0, available: 2, holders: [] },
      testQueue: { limit: 1, running: 0, queued: 0 },
      mcp: {
        phase: "running",
        endpoint: "http://127.0.0.1:47832/mcp",
        transport: "streamable-http",
        network: "loopback",
        authentication: "bearer",
        activeSessions: 2,
      },
      authentication: { mode: "legacy", listen: "0.0.0.0:0" },
    });
    expect(dashboard).toHaveBeenCalledOnce();
  });

  it("accepts the pre-rename token header during the transition and prefers the current one", async () => {
    const { base } = await fixture();
    expect((await fetch(`${base}/api/dashboard`, { headers: { "X-Worktree-Switcher-Token": "test-access-token" } })).status).toBe(200);
    expect((await fetch(`${base}/api/dashboard`, { headers: { "X-Worktree-Switcher-Token": "wrong-token" } })).status).toBe(401);
    expect((await fetch(`${base}/api/dashboard`, {
      headers: { "X-Worktree-Control-Token": "wrong-token", "X-Worktree-Switcher-Token": "test-access-token" },
    })).status).toBe(401);
  });

  it("answers the retired identity and runtime read routes with a terminal 404 for every method and credential, before authentication, admission or any service (D3-1e)", async () => {
    const actor = {
      principalId: "agent-1", principalKind: "agent" as const,
      credentialId: "credential-1", authenticationMethod: "agent_token" as const,
    };
    const project = { id: "knowledge-1", name: "Shared", status: "active", revision: 1, createdAt: "2026-12-18T00:00:00.000Z", updatedAt: "2026-12-18T00:00:00.000Z" };
    const authenticateBearer = vi.fn((token: string) => {
      if (token !== "scoped-token") throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
      return actor;
    });
    // Every reader the old handler, or a broader fallback, could reach.
    const readers = { describeIdentity: vi.fn(), requireOwnerSession: vi.fn(), authorizeRuntime: vi.fn(), authorizeKnowledge: vi.fn() };
    const createKnowledgeProject = vi.fn(() => project);
    const identity = { authenticateBearer, createKnowledgeProject, ...readers } as unknown as IdentityService;
    let busy = false;
    const run = vi.fn(<T,>(operation: () => T | Promise<T>) => busy
      ? Promise.reject(Object.assign(new Error("fixture contention"), { name: "ExclusiveConnectionError", code: "busy" }))
      : directAdmission.run(operation));
    const { base, dashboard, runtimeMetrics } = await fixture({ identity, admission: { ...directAdmission, run: run as DatabaseAdmission["run"] } });

    const credentials: Array<[string, Record<string, string>]> = [
      ["none", {}],
      ["scoped bearer", { Authorization: "Bearer scoped-token" }],
      ["pairing token", { "X-Worktree-Control-Token": "test-access-token" }],
      ["pre-rename pairing header", { "X-Worktree-Switcher-Token": "test-access-token" }],
      ["installation-shaped bearer", { Authorization: `Bearer wsi_${"a".repeat(64)}` }],
      ["refused account token", { Authorization: `Bearer wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}` }],
      ["pairing token and scoped bearer", { "X-Worktree-Control-Token": "test-access-token", Authorization: "Bearer scoped-token" }],
      ["foreign origin", { Authorization: "Bearer scoped-token", Origin: "https://attacker.invalid" }],
    ];
    const retired = ["/api/identity", "/api/identity?principal=agent-1", "/api/runtime/read", "/api/runtime/read?operation=list-projects"];
    for (const path of retired) for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"]) for (const [name, headers] of credentials) {
      const label = `${method} ${path} with ${name}`;
      const body = method === "GET" || method === "HEAD" ? undefined : JSON.stringify({ operation: "list-projects" });
      const response = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) }, body });
      expect(response.status, label).toBe(404);
      expect(response.headers.get("cache-control"), label).toBe("no-store");
      expect(response.headers.get("allow"), label).toBeNull();
      if (method === "HEAD") expect(await response.text(), label).toBe("");
      else expect(await response.json(), label).toEqual({ code: "not_found" });
    }
    // Contention cannot reach them either: the answer needs no admission.
    busy = true;
    for (const path of ["/api/identity", "/api/runtime/read"]) {
      expect((await fetch(`${base}${path}`, { headers: { Authorization: "Bearer scoped-token" } })).status, path).toBe(404);
    }
    expect(run).not.toHaveBeenCalled();
    expect(authenticateBearer).not.toHaveBeenCalled();
    for (const [name, spy] of Object.entries(readers)) expect(spy, name).not.toHaveBeenCalled();
    expect(createKnowledgeProject).not.toHaveBeenCalled();
    expect(dashboard).not.toHaveBeenCalled();

    // A provider cookie keeps its fixed terminal refusal on the retired paths, before the 404.
    for (const path of ["/api/identity", "/api/runtime/read"]) for (const method of ["GET", "POST"]) {
      const refused = await fetch(`${base}${path}`, { method, headers: { Cookie: "__Secure-wtc.session_token=fixture", Authorization: "Bearer scoped-token" } });
      expect(refused.status, `${method} ${path}`).toBe(401);
      expect(await refused.json(), `${method} ${path}`).toEqual({ code: "invalid_credential" });
    }
    expect(run).not.toHaveBeenCalled();
    // Contention on a supported route is still reported as such, never as an invalid credential.
    const contended = await fetch(`${base}/api/metrics`, { headers: { "X-Worktree-Control-Token": "test-access-token" } });
    expect(contended.status).toBe(503);
    expect(await contended.json()).toMatchObject({ code: "database_busy" });
    expect(run).toHaveBeenCalledOnce();
    busy = false;
    // The match is exact: neighbouring paths stay behind legacy authentication and its own 404.
    for (const path of ["/api/identity/", "/api/identityx", "/api/identity/describe", "/api/runtime/read/", "/api/runtime/reads"]) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(401);
    }
    for (const path of ["/api/identity/", "/api/identityx"]) {
      const unknown = await fetch(`${base}${path}`, { headers: { "X-Worktree-Control-Token": "test-access-token" } });
      expect(unknown.status, path).toBe(404);
      expect(await unknown.json(), path).not.toEqual({ code: "not_found" });
    }
    run.mockClear();

    // Equivalent evidence through supported surfaces: the scoped credential still opens no runtime
    // API, the pairing token still does. Identity administration itself was retired (D3-3b).
    expect((await fetch(`${base}/api/dashboard`, { headers: { Authorization: "Bearer scoped-token" } })).status).toBe(401);
    expect((await fetch(`${base}/api/metrics`, { headers: { "X-Worktree-Control-Token": "test-access-token" } })).status).toBe(200);
    expect(runtimeMetrics).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalled();
    expect(createKnowledgeProject).not.toHaveBeenCalled();
    expect(dashboard).not.toHaveBeenCalled();
    for (const [name, spy] of Object.entries(readers)) expect(spy, name).not.toHaveBeenCalled();
  });

  it("keeps the fixed account-mode credential refusals ahead of the retired routes' 404, with no fallback (D3-1e, D3-3b)", async () => {
    const authenticateBearer = vi.fn(() => { throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie."); });
    const describeIdentity = vi.fn(), authenticateInstallation = vi.fn(() => null), anonymousInstallation = vi.fn(() => null);
    const identity = { authenticateBearer, describeIdentity } as unknown as IdentityService;
    const run = vi.fn(directAdmission.run);
    const { base, dashboard } = await fixture({ identity, admission: { ...directAdmission, run: run as DatabaseAdmission["run"] },
      authentication: { mode: () => "better-auth", authenticateInstallation, anonymousInstallation } });
    // Product tokens and a cookie beside an Authorization header are refused first, as on every API path.
    const refusedHeaders: Record<string, string>[] = [
      { "X-Worktree-Control-Token": "test-access-token" }, { "X-Worktree-Switcher-Token": "test-access-token" },
      { Authorization: `Bearer wsi_${"a".repeat(64)}` }, { Cookie: "__Secure-wtc.session_token=fixture", Authorization: "Bearer agent" },
      { Cookie: "__Secure-wtc.session_token=fixture" },
    ];
    // An agent token or no credential at all reaches the terminal 404, never authentication.
    const retiredHeaders: Record<string, string>[] = [{}, { Authorization: `Bearer wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}` }];
    const paths = ["/api/identity", "/api/runtime/read", "/api/projects", "/api/projects/project-1", "/api/knowledge", "/api/identity/admin"];
    for (const path of paths) for (const method of ["GET", "POST", "DELETE"]) {
      const send = (headers: Record<string, string>) => fetch(`${base}${path}`, { method, headers });
      for (const headers of refusedHeaders) {
        const refused = await send(headers);
        expect(refused.status, `${method} ${path} ${Object.keys(headers).join("+")}`).toBe(401);
        expect(await refused.json()).toEqual({ code: "invalid_credential" });
      }
      for (const headers of retiredHeaders) {
        const retired = await send(headers);
        expect(retired.status, `${method} ${path}`).toBe(404);
        expect(await retired.json()).toEqual({ code: "not_found" });
      }
    }
    expect(run).not.toHaveBeenCalled();
    for (const spy of [authenticateBearer, describeIdentity, authenticateInstallation, anonymousInstallation]) expect(spy).not.toHaveBeenCalled();
    expect(dashboard).not.toHaveBeenCalled();
    // Negative controls: a neighbouring unknown path and a project subpath still enter legacy
    // routing and its runtime authentication.
    expect((await fetch(`${base}/api/identity/describe`, { headers: { Authorization: "Bearer agent" } })).status).toBe(401);
    expect((await fetch(`${base}/api/projects/project-1/metadata/refresh`, { method: "POST", headers: { Authorization: "Bearer agent" }, body: "{}" })).status).toBe(401);
    expect(run).toHaveBeenCalledTimes(2);
    expect(describeIdentity).not.toHaveBeenCalled();
  });

  it("answers the retired project, Knowledge and identity administration routes with a terminal 404 for every method and credential, before authentication, admission or any service (D3-3b)", async () => {
    // The authority that once administered them, so a refusal cannot be a missing permission.
    const actor = {
      principalId: "installation", principalKind: "installation" as const,
      credentialId: "installation-token", authenticationMethod: "installation_token" as const,
    };
    const authenticateBearer = vi.fn((token: string) => {
      if (token !== "installation-bearer") throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie.");
      return actor;
    });
    // Every writer and reader an old handler, or a broader fallback, could reach.
    const writers = {
      createKnowledgeProject: vi.fn(), issueAgentToken: vi.fn(), revokeCredential: vi.fn(), issueRuntimeCredential: vi.fn(),
      setKnowledgeGrant: vi.fn(), setKnowledgeRole: vi.fn(), setRuntimeDelegation: vi.fn(), bootstrapOwnerSession: vi.fn(),
      describeIdentity: vi.fn(), requireOwnerSession: vi.fn(), authorizeRuntime: vi.fn(), authorizeKnowledge: vi.fn(),
    };
    const identity = { authenticateBearer, ...writers } as unknown as IdentityService;
    let busy = false;
    const run = vi.fn(<T,>(operation: () => T | Promise<T>) => busy
      ? Promise.reject(Object.assign(new Error("fixture contention"), { name: "ExclusiveConnectionError", code: "busy" }))
      : directAdmission.run(operation));
    const f = await fixture({ identity, admission: { ...directAdmission, run: run as DatabaseAdmission["run"] } });
    const { base } = f;
    const services = { addProject: f.addProject, removeProject: f.removeProject, executeKnowledge: f.executeKnowledge, dashboard: f.dashboard };

    const credentials: Array<[string, Record<string, string>]> = [
      ["none", {}],
      ["installation bearer", { Authorization: "Bearer installation-bearer" }],
      ["pairing token", { "X-Worktree-Control-Token": "test-access-token" }],
      ["pre-rename pairing header", { "X-Worktree-Switcher-Token": "test-access-token" }],
      ["installation-shaped bearer", { Authorization: `Bearer wsi_${"a".repeat(64)}` }],
      ["refused account token", { Authorization: `Bearer wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}` }],
      ["pairing token and bearer", { "X-Worktree-Control-Token": "test-access-token", Authorization: "Bearer installation-bearer" }],
      ["foreign origin", { "X-Worktree-Control-Token": "test-access-token", Origin: "https://attacker.invalid" }],
    ];
    // Each path with a body its old handler once accepted, so only the route decides the refusal.
    // Dot segments are not listed: fetch removes them before sending, and the server derives the
    // same pathname from them as the legacy router did.
    const addition = { name: "App", repositoryPath: "/tmp/app", port: 3000, launchPreset: "godot-web", godotWeb: { exporter: { kind: "preset", preset: "Web" } } };
    const retired: Array<[string, object]> = [
      ["/api/projects", addition],
      ["/api/projects?name=App", addition],
      ["/api/projects/project-1", {}],
      ["/api/projects/project%2F1", {}],
      ["/api/knowledge", { operation: "archive_project", input: { projectId: "knowledge-1", expectedRevision: 1 } }],
      ["/api/knowledge?operation=link_runtime", { operation: "link_runtime", input: { projectId: "knowledge-1", runtimeProjectId: "project-1" } }],
      ["/api/identity/admin", { action: "create-knowledge-project", name: "Shared" }],
    ];
    for (const [path, payload] of retired) for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"]) for (const [name, headers] of credentials) {
      const label = `${method} ${path} with ${name}`;
      const body = method === "GET" || method === "HEAD" ? undefined : JSON.stringify(payload);
      const response = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) }, body });
      expect(response.status, label).toBe(404);
      expect(response.headers.get("cache-control"), label).toBe("no-store");
      expect(response.headers.get("allow"), label).toBeNull();
      if (method === "HEAD") expect(await response.text(), label).toBe("");
      else expect(await response.json(), label).toEqual({ code: "not_found" });
    }
    // Contention cannot reach them either: the answer needs no admission.
    busy = true;
    for (const [path, payload] of retired) {
      const response = await fetch(`${base}${path}`, { method: "POST", headers: { Authorization: "Bearer installation-bearer", "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      expect(response.status, path).toBe(404);
    }
    busy = false;
    expect(run).not.toHaveBeenCalled();
    expect(authenticateBearer).not.toHaveBeenCalled();
    for (const [name, spy] of Object.entries({ ...writers, ...services })) expect(spy, name).not.toHaveBeenCalled();

    // A provider cookie keeps its fixed terminal refusal on the retired paths, before the 404.
    for (const path of ["/api/projects", "/api/projects/project-1", "/api/knowledge", "/api/identity/admin"]) for (const method of ["POST", "DELETE"]) {
      const refused = await fetch(`${base}${path}`, { method, headers: { Cookie: "__Secure-wtc.session_token=fixture", "Content-Type": "application/json" }, body: "{}" });
      expect(refused.status, `${method} ${path}`).toBe(401);
      expect(await refused.json(), `${method} ${path}`).toEqual({ code: "invalid_credential" });
    }
    expect(run).not.toHaveBeenCalled();

    // The match is exact: neighbouring paths stay behind legacy authentication and its own 404.
    const neighbours = ["/api/projects/", "/api/projectsx", "/api/projects/project-1/", "/api/knowledge/", "/api/knowledgex", "/api/identity/admin/", "/api/identity/adminx"];
    for (const path of neighbours) expect((await fetch(`${base}${path}`, { method: "POST", body: "{}" })).status, path).toBe(401);
    for (const path of neighbours) {
      const unknown = await fetch(`${base}${path}`, { method: "POST", headers: { "X-Worktree-Control-Token": "test-access-token", "Content-Type": "application/json" }, body: "{}" });
      expect(unknown.status, path).toBe(404);
      expect(await unknown.json(), path).not.toEqual({ code: "not_found" });
    }
    expect(run).toHaveBeenCalledTimes(neighbours.length * 2);
    // Project subpaths and the directory listing are kept.
    const token = { "X-Worktree-Control-Token": "test-access-token", "Content-Type": "application/json" };
    expect((await fetch(`${base}/api/projects/project-1/metadata/refresh`, { method: "POST", headers: token, body: "{}" })).status).toBe(200);
    expect(f.refreshProjectMetadata).toHaveBeenCalledWith("project-1");
    expect((await fetch(`${base}/api/projects/project-1/environment`, { method: "POST", headers: token, body: JSON.stringify({ environment: { A: "1" } }) })).status).toBe(200);
    expect(f.setProjectEnvironment).toHaveBeenCalledWith("project-1", { A: "1" });
    expect((await fetch(`${base}/api/directories`, { headers: token })).status).toBe(200);
    expect(f.listDirectories).toHaveBeenCalledOnce();
    for (const [name, spy] of Object.entries({ ...writers, ...services })) expect(spy, name).not.toHaveBeenCalled();
  });

  it("has no owner bootstrap endpoint", async () => {
    const bootstrapOwnerSession = vi.fn();
    const identity = { authenticateBearer: vi.fn(), bootstrapOwnerSession } as unknown as IdentityService;
    const { base } = await fixture({ identity });

    // Without runtime authentication: refused as before.
    expect((await fetch(`${base}/api/identity/bootstrap`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
    })).status).toBe(401);
    // With the legacy pairing token, which once bootstrapped an owner: an unknown endpoint.
    const bootstrap = await fetch(`${base}/api/identity/bootstrap`, {
      method: "POST",
      headers: { "X-Worktree-Control-Token": "test-access-token", "Content-Type": "application/json" },
      body: JSON.stringify({ label: "First owner", sessionLifetimeSeconds: 300 }),
    });
    expect(bootstrap.status).toBe(404);
    expect(JSON.stringify(await bootstrap.json())).not.toContain("token");
    expect(bootstrapOwnerSession).not.toHaveBeenCalled();
  });

  it("requires the event token in a header and rejects cross-origin event reads", async () => {
    const { base } = await fixture({ publicOrigin: "https://switcher.example.test" });
    expect((await fetch(`${base}/api/events?token=test-access-token`)).status).toBe(401);
    expect((await fetch(`${base}/api/dashboard`, {
      headers: {
        Origin: "https://attacker.invalid",
        "X-Worktree-Control-Token": "test-access-token",
      },
    })).status).toBe(403);
    expect((await fetch(`${base}/api/events`, {
      headers: {
        Origin: "https://attacker.invalid",
        "X-Worktree-Control-Token": "test-access-token",
      },
    })).status).toBe(403);
    expect((await fetch(`${base}/api/events`, {
      headers: {
        Origin: "null",
        "X-Worktree-Control-Token": "test-access-token",
      },
    })).status).toBe(403);

    const controller = new AbortController();
    const response = await fetch(`${base}/api/events`, {
      headers: {
        Origin: "https://switcher.example.test",
        "X-Worktree-Control-Token": "test-access-token",
      },
      signal: controller.signal,
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    controller.abort();
  });

  it("serves lightweight runtime metrics without rediscovering worktrees", async () => {
    const { base, dashboard, runtimeMetrics } = await fixture();
    const response = await fetch(`${base}/api/metrics`, {
      headers: { "X-Worktree-Control-Token": "test-access-token" },
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ projects: [] });
    expect(runtimeMetrics).toHaveBeenCalledOnce();
    expect(dashboard).not.toHaveBeenCalled();
  });

  it("serves bounded authenticated live sections without invoking the full dashboard", async () => {
    const { base, dashboard, dashboardLive } = await fixture();
    const response = await fetch(`${base}/api/dashboard/live?project=project-1&section=runtime&section=controller`, {
      headers: { "X-Worktree-Control-Token": "test-access-token" },
    });
    expect(response.status).toBe(200);
    expect(dashboardLive).toHaveBeenCalledWith(["project-1"], ["runtime", "controller"]);
    expect(dashboard).not.toHaveBeenCalled();
    expect((await response.json()).version).toMatchObject({ revision: 0 });

    const invalid = await fetch(`${base}/api/dashboard/live?section=metadata`, {
      headers: { "X-Worktree-Control-Token": "test-access-token" },
    });
    expect(invalid.status).toBe(400);
  });

  it("validates and authorizes explicit metadata refresh", async () => {
    const { base, refreshProjectMetadata } = await fixture();
    expect((await fetch(`${base}/api/projects/project-1/metadata/refresh`, { method: "POST", body: "{}" })).status).toBe(401);
    const foreign = await fetch(`${base}/api/projects/project-1/metadata/refresh`, {
      method: "POST",
      headers: { Origin: "http://attacker.invalid", "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: "{}",
    });
    expect(foreign.status).toBe(403);
    const response = await fetch(`${base}/api/projects/project-1/metadata/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: "{}",
    });
    expect(response.status).toBe(200);
    expect(refreshProjectMetadata).toHaveBeenCalledWith("project-1");
  });

  it("authorizes the configured HTTPS origin without trusting Host or forwarding headers", async () => {
    const { base, refreshProjectMetadata } = await fixture({ publicOrigin: "https://switcher.example.test" });
    const accepted = await fetch(`${base}/api/projects/project-1/metadata/refresh`, {
      method: "POST",
      headers: {
        Origin: "https://switcher.example.test",
        Host: "forged.example.test",
        "Forwarded": "host=forged.example.test;proto=https",
        "X-Forwarded-Host": "forged.example.test",
        "X-Forwarded-Proto": "https",
        "Content-Type": "application/json",
        "X-Worktree-Control-Token": "test-access-token",
      },
      body: "{}",
    });
    expect(accepted.status).toBe(200);
    expect(refreshProjectMetadata).toHaveBeenCalledOnce();

    const rejected = await fetch(`${base}/api/projects/project-1/metadata/refresh`, {
      method: "POST",
      headers: {
        Origin: "https://attacker.invalid",
        Host: "switcher.example.test",
        "X-Forwarded-Host": "switcher.example.test",
        "X-Forwarded-Proto": "https",
        "Content-Type": "application/json",
        "X-Worktree-Control-Token": "test-access-token",
      },
      body: "{}",
    });
    expect(rejected.status).toBe(403);
  });

  it("localizes API errors from Accept-Language", async () => {
    const { base } = await fixture();
    const response = await fetch(`${base}/api/dashboard`, { headers: { "Accept-Language": "en-US" } });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "A valid access token is required." });
  });

  it("keeps conflict status codes when localizing an error", async () => {
    const { base, setProjectTls } = await fixture();
    setProjectTls.mockRejectedValueOnce(new Error("Projekt jest zablokowany przez agent:test."));
    const response = await fetch(`${base}/api/projects/project-1/tls`, {
      method: "POST",
      headers: {
        "Accept-Language": "en-US",
        "Content-Type": "application/json",
        "X-Worktree-Control-Token": "test-access-token",
      },
      body: JSON.stringify({ mode: "generated" }),
    });
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "The project is locked by agent:test." });
  });

  it("serves authenticated directory listings through the browser service", async () => {
    const { base, listDirectories } = await fixture();
    const response = await fetch(`${base}/api/directories?path=${encodeURIComponent("/home/test/code")}`, {
      headers: { "X-Worktree-Control-Token": "test-access-token" },
    });

    expect(response.status).toBe(200);
    expect((await response.json()).directories).toEqual([{ name: "code", path: "/home/test/code" }]);
    expect(listDirectories).toHaveBeenCalledWith("/home/test/code", false);
  });

  it("rejects authenticated mutations from a different browser origin", async () => {
    const { base, setProjectEnvironment } = await fixture();
    const response = await fetch(`${base}/api/projects/project-1/environment`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://attacker.invalid",
        "X-Worktree-Control-Token": "test-access-token",
      },
      body: JSON.stringify({ environment: { A: "1" } }),
    });
    expect(response.status).toBe(403);
    expect(setProjectEnvironment).not.toHaveBeenCalled();
  });

  it("accepts explicit Next.js TLS settings", async () => {
    const { base, setProjectTls } = await fixture();
    const response = await fetch(`${base}/api/projects/project-1/tls`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: JSON.stringify({ mode: "custom", keyPath: "/certs/key.pem", certPath: "/certs/cert.pem", caPath: null }),
    });
    expect(response.status).toBe(200);
    expect(setProjectTls).toHaveBeenCalledWith("project-1", {
      mode: "custom",
      keyPath: "/certs/key.pem",
      certPath: "/certs/cert.pem",
      caPath: null,
    });
  });

  it("accepts literal project environment overrides", async () => {
    const { base, setProjectEnvironment } = await fixture();
    const environment = { PLAYWRIGHT_E2E: "1", WINPATH_DEV_ROUTE_DELAY_MS: "0" };
    const response = await fetch(`${base}/api/projects/project-1/environment`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: JSON.stringify({ environment }),
    });
    expect(response.status).toBe(200);
    expect(setProjectEnvironment).toHaveBeenCalledWith("project-1", environment);
  });

  it("saves, selects, and deletes named environment profiles", async () => {
    const { base, deleteEnvironmentProfile, saveEnvironmentProfile, selectEnvironmentProfile } = await fixture();
    const headers = { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" };
    expect((await fetch(`${base}/api/projects/project-1/environment-profiles`, {
      method: "POST", headers, body: JSON.stringify({ name: "e2e", environment: { PLAYWRIGHT_E2E: "1" }, restart: true }),
    })).status).toBe(200);
    expect(saveEnvironmentProfile).toHaveBeenCalledWith("project-1", "e2e", { PLAYWRIGHT_E2E: "1" }, { owner: "local-user" }, true);
    expect((await fetch(`${base}/api/projects/project-1/environment-profile-selection`, {
      method: "POST", headers, body: JSON.stringify({ name: "e2e", restart: false }),
    })).status).toBe(200);
    expect(selectEnvironmentProfile).toHaveBeenCalledWith("project-1", "e2e", { owner: "local-user" }, false);
    expect((await fetch(`${base}/api/projects/project-1/environment-profiles`, {
      method: "DELETE", headers, body: JSON.stringify({ name: "e2e" }),
    })).status).toBe(200);
    expect(deleteEnvironmentProfile).toHaveBeenCalledWith("project-1", "e2e");
  });

  it("updates the global server capacity", async () => {
    const { base, setServerCapacity } = await fixture();
    const response = await fetch(`${base}/api/settings/capacity`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: JSON.stringify({ enabled: true, limit: 2 }),
    });
    expect(response.status).toBe(200);
    expect(setServerCapacity).toHaveBeenCalledWith({ enabled: true, limit: 2 });
  });

  it("updates the test limit and controls test runs", async () => {
    const { base, cancelTest, enqueueTest, setTestQueueLimit, testRun } = await fixture();
    const headers = { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" };
    expect((await fetch(`${base}/api/settings/test-queue`, {
      method: "POST", headers, body: JSON.stringify({ limit: 3 }),
    })).status).toBe(200);
    expect(setTestQueueLimit).toHaveBeenCalledWith(3);

    const queued = await fetch(`${base}/api/projects/project-1/tests`, {
      method: "POST", headers, body: JSON.stringify({ worktreePath: "/code/web", presetId: "node:test" }),
    });
    expect(queued.status).toBe(202);
    expect(enqueueTest).toHaveBeenCalledWith("project-1", "/code/web", "node:test", undefined, undefined, undefined);
    expect((await fetch(`${base}/api/projects/project-1/tests`, {
      method: "POST", headers, body: JSON.stringify({ worktreePath: "/code/web", presetId: "node:qa", args: ["--viewport", "mobile"] }),
    })).status).toBe(202);
    expect(enqueueTest).toHaveBeenLastCalledWith("project-1", "/code/web", "node:qa", undefined, undefined, ["--viewport", "mobile"]);
    for (const args of [[], [""], "--diff", [1], Array.from({ length: 33 }, () => "--a")]) {
      expect((await fetch(`${base}/api/projects/project-1/tests`, {
        method: "POST", headers, body: JSON.stringify({ worktreePath: "/code/web", presetId: "node:qa", args }),
      })).status).toBe(400);
    }
    expect(enqueueTest).toHaveBeenCalledTimes(2);

    expect((await fetch(`${base}/api/test-runs/run-1`, { headers })).status).toBe(200);
    expect(testRun).toHaveBeenCalledWith("run-1");
    const cancelled = await fetch(`${base}/api/test-runs/run-1/cancel`, { method: "POST", headers, body: "{}" });
    expect(cancelled.status).toBe(200);
    expect(await cancelled.json()).toEqual({ run: { id: "run-1", phase: "cancelled" } });
    expect(cancelTest).toHaveBeenCalledWith("run-1");
  });

  it("validates and authorizes preset timeout changes and explicit resets", async () => {
    const { base, setTestPresetTimeout } = await fixture();
    const url = `${base}/api/projects/project-1/test-preset-timeouts`;
    const headers = { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" };
    for (const timeoutMs of [1_800_000, null]) {
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ presetId: "godot:check", timeoutMs }) })).status).toBe(200);
      expect(setTestPresetTimeout).toHaveBeenLastCalledWith("project-1", "godot:check", timeoutMs);
    }
    setTestPresetTimeout.mockClear();
    for (const body of [
      { presetId: "godot:check" }, { presetId: "godot:check", timeoutMs: 0 },
      { presetId: "godot:check", timeoutMs: "1800000" }, { presetId: "godot:check", timeoutMs: 86_400_001 },
      { presetId: "godot:check", timeoutMs: 1.5 }, { presetId: "__proto__", timeoutMs: 1000 },
      { presetId: "godot:check", timeoutMs: 1000, limit: 5 },
    ]) {
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(body) })).status).toBe(400);
    }
    expect((await fetch(url, { method: "POST", body: JSON.stringify({ presetId: "godot:check", timeoutMs: 1000 }) })).status).toBe(401);
    expect(setTestPresetTimeout).not.toHaveBeenCalled();
  });

  it("manages test environment profiles and preset assignments", async () => {
    const { base, assignTestPresetProfile, saveTestEnvironmentProfile, testEnvironmentProfiles } = await fixture();
    const headers = { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" };

    const listed = await fetch(`${base}/api/projects/project-1/test-environment-profiles`, { headers });
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({ profiles: [], presetProfiles: {}, systemVariableNames: ["PATH"] });
    expect(testEnvironmentProfiles).toHaveBeenCalledWith("project-1");

    const saved = await fetch(`${base}/api/projects/project-1/test-environment-profiles`, {
      method: "POST", headers, body: JSON.stringify({ name: "e2e", environment: { E2E_RESET_DB_CONFIRM: "yes" }, mode: "inherit-server-profile", serverProfile: "qa-shots", nodeEnv: null, requiredVariables: ["PLAYWRIGHT_E2E"] }),
    });
    expect(saved.status).toBe(200);
    expect(saveTestEnvironmentProfile).toHaveBeenCalledWith("project-1", {
      name: "e2e",
      environment: { E2E_RESET_DB_CONFIRM: "yes" },
      mode: "inherit-server-profile",
      serverProfile: "qa-shots",
      nodeEnv: null,
      requiredVariables: ["PLAYWRIGHT_E2E"],
    });

    const assigned = await fetch(`${base}/api/projects/project-1/test-preset-profiles`, {
      method: "POST", headers, body: JSON.stringify({ presetId: "node:test", name: "e2e" }),
    });
    expect(assigned.status).toBe(200);
    expect(assignTestPresetProfile).toHaveBeenCalledWith("project-1", "node:test", "e2e");

    const rejected = await fetch(`${base}/api/projects/project-1/test-environment-profiles`, {
      method: "POST", headers, body: JSON.stringify({ name: "e2e", environment: {}, mode: "wrong" }),
    });
    expect(rejected.status).toBe(400);
  });

  it("queues a storage refresh for an explicit worktree", async () => {
    const { base, refreshWorktreeStorage } = await fixture();
    const response = await fetch(`${base}/api/projects/project-1/storage/refresh`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: JSON.stringify({ worktreePath: "/code/web-feature" }),
    });
    expect(response.status).toBe(202);
    expect(refreshWorktreeStorage).toHaveBeenCalledWith("project-1", "/code/web-feature");
  });

  it("accepts only the allowlisted Next.js cache deletion", async () => {
    const { base, deleteWorktreeCache } = await fixture();
    const response = await fetch(`${base}/api/projects/project-1/storage/cache`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: JSON.stringify({ worktreePath: "/code/web-feature", cache: "next" }),
    });
    expect(response.status).toBe(200);
    expect(deleteWorktreeCache).toHaveBeenCalledWith("project-1", "/code/web-feature", "next");

    const rejected = await fetch(`${base}/api/projects/project-1/storage/cache`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", "X-Worktree-Control-Token": "test-access-token" },
      body: JSON.stringify({ worktreePath: "/code/web-feature", cache: "node_modules" }),
    });
    expect(rejected.status).toBe(400);
    expect(deleteWorktreeCache).toHaveBeenCalledOnce();
  });
});
