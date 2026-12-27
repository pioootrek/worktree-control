import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { createControllerServer, type ControllerServer } from "./http-server";
import { IdentityError, type IdentityService } from "./modules/identity";
import { directAdmission, type DatabaseAdmission } from "./database-admission";
import { AuthenticationRequestBudget } from "./bootstrap/authentication-request-budget";
import { buildOperationsRuntime, createControllerOperationEligibility } from "./bootstrap/operations-runtime";
import { AuthenticationService } from "./modules/authentication";
import { SqliteStateStore } from "./sqlite-store";

const controllers: ControllerServer[] = [];
const directories: string[] = [];

/** No route answers here: 401 without runtime authentication, 403 from a foreign origin, 404 once authenticated. */
const UNKNOWN = "/api/unknown";

async function fixture(options: {
  publicOrigin?: string;
  identity?: IdentityService;
  admission?: DatabaseAdmission;
  authentication?: Parameters<typeof createControllerServer>[0]["authentication"];
  operations?: Parameters<typeof createControllerServer>[0]["operations"];
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-http-"));
  directories.push(directory);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "index.html"), "<!doctype html><title>Switcher</title>");
  const controller = createControllerServer({
    webRoot: directory,
    host: "0.0.0.0",
    port: 0,
    accessToken: "test-access-token",
    publicOrigin: options.publicOrigin,
    identity: options.identity,
    admission: options.admission,
    authentication: options.authentication,
    operations: options.operations,
  });
  controllers.push(controller);
  await new Promise<void>((resolve, reject) => {
    controller.server.once("error", reject);
    controller.server.listen(0, "127.0.0.1", resolve);
  });
  const address = controller.server.address() as AddressInfo;
  return { base: `http://127.0.0.1:${address.port}` };
}

const stores: SqliteStateStore[] = [];
/** The listener with the real operations over an empty store; `session` answers who it takes the caller for. */
async function sessionFixture(mode: "legacy" | "open" | "token", publicOrigin?: string) {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-http-store-"));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  stores.push(store);
  const installationToken = new AuthenticationService(store).generateToken("test").token;
  const operations = buildOperationsRuntime({
    store, activeMode: mode, now: Date.now, logs: { controller() {} }, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    eligibility: createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined }),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    listeners: { api: () => true },
  });
  const { base } = await fixture({ publicOrigin, operations });
  const session = async (headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/api/operations/session.describe`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
    const body = await response.json() as { actor?: { kind: string }; error?: { reason: string } };
    return [response.status, body.actor?.kind ?? body.error?.reason];
  };
  return { base, installationToken, session };
}

afterEach(async () => {
  await Promise.all(controllers.splice(0).map((controller) => controller.close()));
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("controller access boundary", () => {
  it("serves the dashboard's files without admission, and nothing of the API", async () => {
    const run = vi.fn(() => Promise.reject(Object.assign(new Error("fixture fence"), { code: "security_fence_pending" })));
    const f = await fixture({ admission: { ...directAdmission, run: run as DatabaseAdmission["run"] } });
    writeFileSync(join(directories.at(-1)!, "app.js"), "void 0;");
    const page = await fetch(f.base);
    expect([page.status, page.headers.get("cache-control"), page.headers.get("x-content-type-options")]).toEqual([200, "no-cache", "nosniff"]);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    const script = await fetch(`${f.base}/app.js`);
    expect([script.status, script.headers.get("content-type"), await script.text()]).toEqual([200, "text/javascript; charset=utf-8", "void 0;"]);
    expect((await fetch(`${f.base}/missing.js`)).status).toBe(404);
    expect((await fetch(`${f.base}/%`)).status).toBe(400);
    expect((await fetch(f.base, { method: "POST" })).status).toBe(405);
    expect(run).not.toHaveBeenCalled();
    // The parsed path decides, so another spelling of an API path is still an API request behind admission.
    for (const path of [UNKNOWN, "/./api/unknown", "/x/../api/unknown"]) {
      const answer = await new Promise<unknown[]>((resolve, reject) => {
        get(f.base, { path }, response => { response.resume(); resolve([response.statusCode, response.headers["retry-after"]]); }).once("error", reject);
      });
      expect(answer, path).toEqual([503, "1"]);
    }
    expect(run).toHaveBeenCalledTimes(3);
  });

  it("allows the inline bootstrap scripts required by a static Next.js export", async () => {
    const { base } = await fixture();
    const response = await fetch(base);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self' 'unsafe-inline'");
  });

  it.each(["legacy", "open", "token"] as const)("takes the pairing token for no caller in %s mode, in either product header or both", async mode => {
    const { session } = await sessionFixture(mode);
    const expected = mode === "legacy" ? "unknown_mode" : "legacy_credential";
    for (const value of ["test-access-token", "wrong-token"]) for (const header of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
      expect(await session({ [header]: value }), `${header}: ${value}`).toEqual([401, expected]);
    }
    expect(await session({ "X-Worktree-Control-Token": "wrong-token", "X-Worktree-Switcher-Token": "test-access-token" }))
      .toEqual([401, mode === "legacy" ? "unknown_mode" : "mixed_credentials"]);
    expect(await session()).toEqual(mode === "open" ? [200, "installation"] : [401, mode === "legacy" ? "unknown_mode" : "credential_required"]);
  });

  it("answers retired identity, claim, runtime and configuration routes with a terminal 404 before authentication, admission or any service", async () => {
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
    const { base } = await fixture({ identity, admission: { ...directAdmission, run: run as DatabaseAdmission["run"] } });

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
    const retired = [
      "/api/runtime/configuration", "/api/runtime/configuration?operation=profiles",
      ...["tls", "environment", "environment-profiles", "environment-profile-selection", "test-environment-profiles",
        "test-preset-profiles", "test-preset-timeouts"].map(path => `/api/projects/id/${path}`),
      "/api/runtime/mutate", "/api/metrics", "/api/projects/id/reservation", "/api/projects/id/operation", "/api/identity", "/api/identity?principal=agent-1", "/api/runtime/read", "/api/runtime/read?operation=list-projects"];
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
    for (const path of retired) {
      expect((await fetch(`${base}${path}`, { headers: { Authorization: "Bearer scoped-token" } })).status, path).toBe(404);
    }
    expect(run).not.toHaveBeenCalled();
    expect(authenticateBearer).not.toHaveBeenCalled();
    for (const [name, spy] of Object.entries(readers)) expect(spy, name).not.toHaveBeenCalled();
    expect(createKnowledgeProject).not.toHaveBeenCalled();

    // A provider cookie keeps its fixed terminal refusal on the retired paths, before the 404.
    for (const path of retired) for (const method of ["GET", "POST"]) {
      const refused = await fetch(`${base}${path}`, { method, headers: { Cookie: "__Secure-wtc.session_token=fixture", Authorization: "Bearer scoped-token" } });
      expect(refused.status, `${method} ${path}`).toBe(401);
      expect(await refused.json(), `${method} ${path}`).toEqual({ code: "invalid_credential" });
    }
    expect(run).not.toHaveBeenCalled();
    // Contention behind the retired paths is still reported as such, never as an invalid credential.
    const contended = await fetch(`${base}${UNKNOWN}`, { headers: { "X-Worktree-Control-Token": "test-access-token" } });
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
    expect((await fetch(`${base}${UNKNOWN}`, { headers: { Authorization: "Bearer scoped-token" } })).status).toBe(401);
    expect((await fetch(`${base}${UNKNOWN}`, { headers: { "X-Worktree-Control-Token": "test-access-token" } })).status).toBe(404);
    expect(run).toHaveBeenCalled();
    expect(createKnowledgeProject).not.toHaveBeenCalled();
    for (const [name, spy] of Object.entries(readers)) expect(spy, name).not.toHaveBeenCalled();
  });

  it("keeps the fixed account-mode credential refusals ahead of the retired routes' 404, with no fallback (D3-1e, D3-3b)", async () => {
    const authenticateBearer = vi.fn(() => { throw new IdentityError("invalid_credential", "Nieprawidłowe lub nieaktywne poświadczenie."); });
    const describeIdentity = vi.fn(), authenticateInstallation = vi.fn(() => null), anonymousInstallation = vi.fn(() => null);
    const identity = { authenticateBearer, describeIdentity } as unknown as IdentityService;
    const run = vi.fn(directAdmission.run);
    const { base } = await fixture({ identity, admission: { ...directAdmission, run: run as DatabaseAdmission["run"] },
      authentication: { mode: () => "better-auth", authenticateInstallation, anonymousInstallation } });
    // Product tokens and a cookie beside an Authorization header are refused first, as on every API path.
    const refusedHeaders: Record<string, string>[] = [
      { "X-Worktree-Control-Token": "test-access-token" }, { "X-Worktree-Switcher-Token": "test-access-token" },
      { Authorization: `Bearer wsi_${"a".repeat(64)}` }, { Cookie: "__Secure-wtc.session_token=fixture", Authorization: "Bearer agent" },
      { Cookie: "__Secure-wtc.session_token=fixture" },
    ];
    // An agent token or no credential at all reaches the terminal 404, never authentication.
    const retiredHeaders: Record<string, string>[] = [{}, { Authorization: `Bearer wts_00000000-0000-4000-8000-000000000001_${"a".repeat(64)}` }];
    const paths = ["/api/runtime/configuration", "/api/projects/id/tls", "/api/identity", "/api/runtime/read", "/api/projects", "/api/projects/project-1", "/api/knowledge", "/api/identity/admin"];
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
    // Negative controls: a neighbouring unknown path and an unknown project subpath still enter legacy
    // routing and its runtime authentication.
    expect((await fetch(`${base}/api/identity/describe`, { headers: { Authorization: "Bearer agent" } })).status).toBe(401);
    expect((await fetch(`${base}/api/projects/project-1/metadata`, { method: "POST", headers: { Authorization: "Bearer agent" }, body: "{}" })).status).toBe(401);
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
    const { base } = await fixture({ identity, admission: { ...directAdmission, run: run as DatabaseAdmission["run"] } });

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
    for (const [name, spy] of Object.entries(writers)) expect(spy, name).not.toHaveBeenCalled();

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
    for (const [name, spy] of Object.entries(writers)) expect(spy, name).not.toHaveBeenCalled();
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

  it("authorizes the configured HTTPS origin without trusting Host or forwarding headers", async () => {
    const { session, installationToken } = await sessionFixture("token", "https://switcher.example.test");
    const send = (headers: Record<string, string>) => session({ "X-Worktree-Control-Token": installationToken, ...headers });
    expect(await send({
      Origin: "https://switcher.example.test",
      Host: "forged.example.test",
      "Forwarded": "host=forged.example.test;proto=https",
      "X-Forwarded-Host": "forged.example.test",
      "X-Forwarded-Proto": "https",
    })).toEqual([200, "installation"]);
    expect(await send({
      Origin: "https://attacker.invalid",
      Host: "switcher.example.test",
      "X-Forwarded-Host": "switcher.example.test",
      "X-Forwarded-Proto": "https",
    })).toEqual([403, "origin_forbidden"]);
    expect(await send({ Origin: "null" })).toEqual([403, "origin_forbidden"]);
  });

  it("localizes API errors from Accept-Language", async () => {
    const { base } = await fixture();
    const response = await fetch(`${base}${UNKNOWN}`, { headers: { "Accept-Language": "en-US" } });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "A valid access token is required." });
  });

  it("refuses retired test routes before legacy authentication or dispatch, even with a token", async () => {
    const { base } = await fixture();
    for (const path of ["/api/settings/test-queue", "/api/runtime/tests", "/api/projects/project-1/tests", "/api/test-runs/run-1",
      "/api/test-runs/run-1/cancel", "/api/projects/project-1/test-runs?limit=1", "/api/projects/project-1/test-runs/run-1",
      "/api/projects/project-1/test-metrics", "/api/projects/project-1/test-run-comparison"]) {
      for (const method of ["GET", "POST"]) {
        const response = await fetch(base + path, { method, headers: method === "GET" ? {} : { "X-Worktree-Control-Token": "test-access-token" } });
        expect(response.status, path).toBe(404);
        expect(await response.json()).toEqual({ code: "not_found" });
      }
    }
  });

  it("refuses the retired system, dashboard, event, Vault, export schedule and backup routes with a terminal 404 for every method and credential, before authentication or admission (D3-8 to D3-11)", async () => {
    const run = vi.fn(directAdmission.run);
    const f = await fixture({ admission: { ...directAdmission, run: run as DatabaseAdmission["run"] } });
    const credentials: Record<string, string>[] = [{}, { "X-Worktree-Control-Token": "test-access-token" }, { Authorization: `Bearer wsi_${"a".repeat(64)}` },
      { "X-Worktree-Control-Token": "test-access-token", Origin: "https://attacker.invalid" }];
    // Each path with a body its old handler once accepted, so only the route decides the refusal.
    const retired: Array<[string, object]> = [
      ["/api/mcp/diagnostics", {}], ["/api/directories?path=/home/test&files=certificates", {}],
      ["/api/settings/capacity", { enabled: true, limit: 2 }],
      ["/api/projects/project-1/storage/refresh", { worktreePath: "/code/web-feature" }],
      ["/api/projects/project-1/storage/cache", { worktreePath: "/code/web-feature", cache: "next" }],
      ["/api/projects/project-1/godot-web", { config: null }], ["/api/projects/project-1/godot-web/rebuild", {}],
      ["/api/dashboard", {}], ["/api/dashboard/live?project=project-1&section=runtime", {}], ["/api/events", {}],
      ["/api/projects/project-1/metadata/refresh", {}], ["/api/dev-vault", { command: { projectId: "project-1", operation: "list" } }],
      ["/api/user-backups", { action: "status", idempotencyKey: "export-status" }],
      ["/api/backups", { action: "create", idempotencyKey: "backup-create" }],
      ["/api/backups", { action: "restore", backupId: "backup-11111111-1111-4111-8111-111111111111", idempotencyKey: "backup-restore", confirmation: "replace-entire-installation" }],
    ];
    for (const [path, payload] of retired) for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) for (const headers of credentials) {
      const label = `${method} ${path} with ${Object.keys(headers).join("+")}`;
      const body = method === "GET" || method === "HEAD" ? undefined : JSON.stringify(payload);
      const response = await fetch(`${f.base}${path}`, { method, headers: { ...headers, ...(body ? { "Content-Type": "application/json" } : {}) }, body });
      expect(response.status, label).toBe(404);
      if (method !== "HEAD") expect(await response.json(), label).toEqual({ code: "not_found" });
    }
    expect(run).not.toHaveBeenCalled();
    // The public status and the static dashboard stay.
    expect(await (await fetch(`${f.base}/api/auth/status`)).json()).toEqual({ mode: "legacy", loginAvailable: false });
    expect((await fetch(`${f.base}/`)).status).toBe(200);
  });
});
