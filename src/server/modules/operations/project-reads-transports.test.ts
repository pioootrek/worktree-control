// test-tier: heavy (git repositories, network listeners)
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { SqliteStateStore } from "@/server/sqlite-store";
import { SystemGitWorktreeReader } from "@/server/git-worktrees";
import type { WorktreeGit } from "./adapters/worktree-discovery";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { SecurityFenceError } from "@/server/infrastructure/sqlite/security-fence";
import { resolveAppPaths } from "@/server/paths";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { createOperationsHttp } from "@/server/transports/operations-http";
import { hash, iso, NOW, token } from "./adapters/credential-verifier-fixture";
import { MAX_PROJECT_REGISTRATIONS } from "./project-reads";
import { addRegistration, storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D2a transport parity: the three project reads through the production
 * composition (real store, verifiers, grants, resolver, catalog and coalesced
 * discovery) on the API, unix and worker HTTP adapters and the MCP adapter.
 * Every transport releases the same DTO for the same authority, the worker
 * listener does not serve them, and authority is decided again after discovery.
 */
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.restoreAllMocks(); });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
let ports = 0;
const tree = (path: string) => ({ path, branch: "main", head: "b".repeat(40), shortHead: "bbbbbbbb", detached: false, locked: false, prunable: false, dirty: false, statusError: "private" });

/**
 * `repository` maps a registration name to its repository path; `git` replaces the fixture listing with a real reader;
 * `extraProjects` adds that many Knowledge projects without registrations; `extraRegistrations` adds that many registrations to `project-a`.
 */
async function fixture(mode: "open" | "token" | "better-auth" | "legacy",
  setup: { repository?: (name: string) => string; git?: WorktreeGit; extraProjects?: number; extraRegistrations?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "project-reads-transports-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict" });
  cleanups.push(() => store.close());
  const admission = store.admission;
  vi.spyOn(store, "admission", "get").mockReturnValue(admission);
  const db = ownedFixtureDatabase(store), installation = token("wsi"), agent = token("wts");
  const ids = await admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: mode === "legacy" ? "token" : mode, token: { id: installation.slice(4, 40), prefix: installation.slice(0, 40), verifierHash: hash(installation), createdAt: iso(NOW) } }, "fixture", "fixture");
    store.savePrincipal({ id: "agent", kind: "agent", status: "active" }, "fixture");
    storedCredentials(store).saveCredential({ id: agent.slice(4, 40), principalId: "agent", kind: "agent_token", label: "fixture", tokenPrefix: agent.slice(0, 40), verifierHash: hash(agent), status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    for (const id of ["project-a", "project-b"]) store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
    for (let index = 0; index < (setup.extraProjects ?? 0); index++) {
      const id = `extra-${String(index).padStart(4, "0")}`;
      store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
    }
    const register = (name: string, parent: string | null) => {
      const id = addRegistration(store, { name, repositoryPath: setup.repository?.(name) ?? `/repo/${name}`, port: 7300 + ports++, executable: "node", args: ["server.js"] }).id;
      db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
      db.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
      return id;
    };
    const named = { a: register("alpha", "project-a"), b: register("beta-repo", "project-b"), loose: register("loose", null) };
    return { ...named, bulk: Array.from({ length: setup.extraRegistrations ?? 0 }, (_, index) => register(`bulk-${index}`, "project-a")) };
  });
  const gates = new Map<string, ReturnType<typeof deferred<unknown[]>>>();
  const git = {
    listTrees: vi.fn((path: string, options: { signal: AbortSignal }): Promise<readonly unknown[]> =>
      setup.git ? setup.git.listTrees(path, options) : gates.get(path)?.promise ?? Promise.resolve([tree(path)])),
    worktreeDirty: vi.fn(async (path: string, options: { signal: AbortSignal }) => setup.git ? setup.git.worktreeDirty(path, options) : false),
    branchFacts: vi.fn(async (path: string, options: { signal: AbortSignal }) => await setup.git?.branchFacts?.(path, options) ?? new Map<string, unknown>()),
  };
  // Called inside every admitted read phase of project.list and project.status; a test may write the store there.
  const placement = { hook: undefined as (() => void) | undefined, statusSummary: vi.fn(() => { placement.hook?.(); return { phase: "stopped", worktreePath: null, startedAt: null }; }) };
  const eligibility = createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined });
  const built = buildOperationsRuntime({ store, activeMode: mode, now: Date.now, logs: { controller() {} }, provider: null, eligibility,
    projectReads: { placement, git },
    requestBudget: new AuthenticationRequestBudget(16, 4), listeners: { api: () => true, unix: () => true, worker: () => true, mcp: () => true } });
  if (!built.supported && mode !== "legacy") throw new Error("unsupported");
  const serve = async (handler: Parameters<typeof createServer>[1], stop: () => Promise<void>) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { await stop(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    return server;
  };
  const servers: Record<"api" | "unix" | "worker" | "mcp", HttpServer> = {} as never;
  for (const listener of ["api", "unix", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime: built, listener });
    servers[listener] = await serve((request, response) => { void adapter.handle(request, response); }, async () => { adapter.stop(); await adapter.drain(); });
  }
  const mcp = createOperationsMcp({ runtime: built });
  servers.mcp = await serve((request, response) => { void mcp.handle(request, response); }, async () => { mcp.stop(); await mcp.drain(); });
  const secret = mode === "token" ? installation : mode === "better-auth" ? agent : undefined;
  const exchange = (server: HttpServer, path: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal) =>
    new Promise<{ status: number; text: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
      const call = httpRequest({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path, method: "POST", signal, headers: { "Content-Type": "application/json", ...headers } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => resolve({ status: response.statusCode!, text: Buffer.concat(chunks).toString("utf8"), headers: response.headers }));
      });
      call.on("error", reject); call.end(JSON.stringify(body));
    });
  /** One operation request with its raw answer; `post` is its status and parsed body alone. */
  const send = (listener: "api" | "unix" | "worker", operation: string, body: unknown, options: { secret?: string; signal?: AbortSignal; headers?: Record<string, string> } = {}) => {
    const credential = listener === "unix" ? undefined : options.secret ?? secret;
    return exchange(servers[listener], `/api/operations/${operation}`, body, { ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...options.headers }, options.signal);
  };
  const post = async (...request: Parameters<typeof send>): Promise<{ status: number; body: unknown }> => {
    const { status, text } = await send(...request);
    return { status, body: JSON.parse(text) };
  };
  /** One raw JSON-RPC POST to the MCP adapter, with a valid envelope unless `headers` replaces part of it; `rpc` leaves out the answer's headers. */
  const sendRpc = (body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) => exchange(servers.mcp, "/mcp/operations", body,
    { Accept: "application/json, text/event-stream", ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...headers }, signal);
  const rpc = async (...request: Parameters<typeof sendRpc>): Promise<{ status: number; text: string }> => {
    const { status, text } = await sendRpc(...request);
    return { status, text };
  };
  const client = async () => {
    const c = new Client({ name: "project-reads", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(servers.mcp.address() as AddressInfo).port}/mcp/operations`),
      { requestInit: { headers: secret ? { Authorization: `Bearer ${secret}` } : {} } }));
    return c;
  };
  const grantNow = (role: string, projectId: string) => db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('agent',?,'project',?,?)").run(role, projectId, iso(NOW));
  const revokeNow = () => db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run();
  const grant = (role: string, projectId: string) => admission.run(() => grantNow(role, projectId));
  const revoke = () => admission.run(revokeNow);
  const reparent = (id: string, parent: string) => admission.run(() => {
    db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
    db.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
  });
  const mappingVersion = (id: string) => admission.run(() => (db.prepare("SELECT mapping_version AS version FROM projects WHERE id=?").get(id) as { version: number }).version);
  return { built, ids, git, gates, placement, admission, send, post, sendRpc, rpc, mcp, client, grant, revoke, grantNow, revokeNow, reparent, mappingVersion };
}
const refusal = (category: string, status: number, reason: string, retry = "none") => ({ error: { category, status, reason, retry, effect: null } });
const inputs = { "project.list": {}, "project.status": { projectId: "project-a" }, "project.worktrees": { projectId: "project-b" } } as const;
const tools = { "project.list": "project_list", "project.status": "project_status", "project.worktrees": "project_worktrees" } as const;

describe("project reads over every transport (D2a)", () => {
  it("token: while the security fence waits, every listener answers unavailable, and the same credential goes on afterwards", async () => {
    const f = await fixture("token"), c = await f.client();
    const fenced = new SecurityFenceError("security_fence_pending");
    const run = vi.spyOn(f.admission, "run").mockRejectedValue(fenced), tryRun = vi.spyOn(f.admission, "tryRun").mockImplementation(() => { throw fenced; });
    const unavailable = refusal("unavailable", 503, "database_unavailable", "retry");
    for (const listener of ["api", "unix", "worker"] as const) expect(await f.post(listener, "session.describe", {}), listener).toEqual({ status: 503, body: unavailable });
    const answer = await f.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(answer.status).toBe(503);
    expect(answer.text).toContain("database_unavailable");
    await expect(c.callTool({ name: "project_list", arguments: {} })).rejects.toThrow();
    run.mockRestore(); tryRun.mockRestore();
    expect((await f.post("api", "project.list", {})).status).toBe(200);
    expect((await c.callTool({ name: "project_list", arguments: {} })).isError).toBeFalsy();
  });

  it.each(["open", "token"] as const)("%s: API, unix and MCP release the same DTO; the worker listener does not serve project reads", async mode => {
    const f = await fixture(mode), c = await f.client();
    for (const [operation, input] of Object.entries(inputs) as [keyof typeof inputs, Record<string, unknown>][]) {
      const api = await f.post("api", operation, input), unix = await f.post("unix", operation, input);
      expect(api.status, operation).toBe(200);
      expect(unix).toEqual(api);
      const viaMcp = await c.callTool({ name: tools[operation], arguments: input });
      expect(viaMcp.isError, operation).toBeFalsy();
      expect(viaMcp.structuredContent).toEqual(api.body);
      expect(await f.post("worker", operation, input)).toEqual({ status: 404, body: refusal("not_found", 404, "operation_not_found") });
    }
    // D1c-2: the coordination lifecycle is routed on API but never on the worker listener, and MCP lists no tool for it.
    for (const id of ["coordination.close", "coordination.open", "coordination.renew"]) {
      expect(f.built.supported && f.built.registry.availableOn(id, "api"), id).toBe(true);
      expect(f.built.supported && f.built.registry.availableOn(id, "worker"), id).toBe(false);
      expect(await f.post("worker", id, {}), id).toEqual({ status: 404, body: refusal("not_found", 404, "operation_not_found") });
    }
    expect((await f.post("api", "coordination.open", {})).status).not.toBe(404);
    const listedTools = (await c.listTools()).tools.map(tool => tool.name);
    expect(listedTools.filter(name => name.startsWith("coordination"))).toEqual([]);
    // D3-3c: the project family as the SDK lists it, with its wait right after project_status. D3-7 adds the wait of a test run; no legacy wait.
    expect(listedTools.filter(name => name.startsWith("project_"))).toEqual(["project_archive", "project_create", "project_list", "project_restore",
      "project_status", "project_wait", "project_worktrees"]);
    expect(listedTools.filter(name => /wait/.test(name))).toEqual(["project_wait", "test_run_wait"]);
    // Full authority sees the parentless registration as its own item.
    const listed = (await f.post("api", "project.list", {})).body as { items: { projectId: string | null; registrations: { registrationId: string }[] }[] };
    expect(listed.items.map(item => [item.projectId, item.registrations.map(r => r.registrationId)])).toEqual([["project-a", [f.ids.a]], ["project-b", [f.ids.b]], [null, [f.ids.loose]]]);
    expect(JSON.stringify(listed)).not.toContain("private");
  });

  it("better-auth: a zero-role agent gets an empty list and cannot tell a hidden project from a missing one, on API and MCP alike", async () => {
    const f = await fixture("better-auth"), c = await f.client();
    expect(await f.post("api", "project.list", {})).toEqual({ status: 200, body: { items: [], nextCursor: null } });
    const hidden = await f.post("api", "project.status", { projectId: "project-a" }), missing = await f.post("api", "project.status", { projectId: "nope" });
    expect(hidden).toEqual(missing); expect(hidden).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") });
    expect((await c.callTool({ name: "project_list", arguments: {} })).structuredContent).toEqual({ items: [], nextCursor: null });
    const viaMcp = await c.callTool({ name: "project_worktrees", arguments: { projectId: "project-b" } });
    expect(viaMcp.isError).toBe(true); expect(viaMcp.structuredContent).toEqual(refusal("not_found", 404, "resource_not_found"));
    expect(f.git.listTrees).not.toHaveBeenCalled();
    await f.grant("reader", "project-a");
    const reader = (await f.post("api", "project.status", { projectId: "project-a" })).body as Record<string, unknown>;
    expect(reader).toMatchObject({ projectId: "project-a", writable: false, revision: 1 });
    expect((await c.callTool({ name: "project_status", arguments: { projectId: "project-a" } })).structuredContent).toEqual(reader);
    expect((await c.callTool({ name: "project_status", arguments: { projectId: "project-a", extra: 1 } })).structuredContent).toEqual(refusal("invalid_request", 400, "unexpected_input"));
  });

  it("better-auth: revocation while discovery waits releases nothing over HTTP or MCP", async () => {
    const f = await fixture("better-auth"), c = await f.client();
    await f.grant("reader", "project-b");
    const gate = deferred<unknown[]>(); f.gates.set("/repo/beta-repo", gate);
    const http = f.post("api", "project.worktrees", { projectId: "project-b" });
    const viaMcp = c.callTool({ name: "project_worktrees", arguments: { projectId: "project-b" } }).then(result => ({ result }), (error: Error) => ({ error }));
    await vi.waitFor(() => expect(f.git.listTrees).toHaveBeenCalledTimes(1));
    await f.revoke();
    gate.resolve([tree("/repo/beta-repo")]);
    expect(await http).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") });
    // The tool's refusal is released by the tool's own fresh decision, as on HTTP, never replaced by the describe witness.
    const mcpResult = await viaMcp;
    expect(mcpResult).toEqual({ result: expect.objectContaining({ isError: true, structuredContent: refusal("not_found", 404, "resource_not_found") }) });
    // Both callers shared one discovery of the repository.
    expect(f.git.listTrees).toHaveBeenCalledTimes(1);
  });

  it("open: a cancelled caller leaves a shared discovery to the other, and a registration moved during discovery is a conflict", async () => {
    const f = await fixture("open");
    const calls = (path: string) => f.git.listTrees.mock.calls.filter(([each]) => each === path).length;
    const shared = deferred<unknown[]>(); f.gates.set("/repo/alpha", shared);
    const abort = new AbortController();
    const cancelled = f.post("api", "project.worktrees", { projectId: "project-a" }, { signal: abort.signal }).catch(error => error as Error);
    const kept = f.post("unix", "project.worktrees", { projectId: "project-a" });
    await vi.waitFor(() => expect(calls("/repo/alpha")).toBe(1));
    // Let the second caller reach the same in-flight discovery before the first leaves.
    await new Promise(resolve => setTimeout(resolve, 200));
    abort.abort();
    expect(await cancelled).toBeInstanceOf(Error);
    shared.resolve([tree("/repo/alpha")]);
    expect(await kept).toMatchObject({ status: 200, body: { projectId: "project-a", registrations: [expect.objectContaining({ discovery: "complete" })] } });
    expect(calls("/repo/alpha")).toBe(1);
    const moved = deferred<unknown[]>(); f.gates.set("/repo/beta-repo", moved);
    const pending = f.post("api", "project.worktrees", { projectId: "project-b" });
    await vi.waitFor(() => expect(calls("/repo/beta-repo")).toBe(1));
    await f.reparent(f.ids.b, "project-a");
    moved.resolve([tree("/repo/beta-repo")]);
    expect(await pending).toEqual({ status: 409, body: refusal("conflict", 409, "resource_changed") });
  });

  it("better-auth: a project refusal stays the tool's own answer when unrelated authority changes before it is written", async () => {
    const f = await fixture("better-auth"), c = await f.client();
    // The refusal envelope is built outside admission; a grant on another project lands then and changes session.describe.
    const idle = f.admission.idle.bind(f.admission);
    let granted = 0;
    vi.spyOn(f.admission, "idle").mockImplementation(async operation => {
      if (granted++ === 0) await f.grant("reader", "project-b");
      return idle(operation);
    });
    const hidden = await c.callTool({ name: "project_status", arguments: { projectId: "project-a" } });
    expect(granted).toBeGreaterThan(0);
    expect(hidden).toMatchObject({ isError: true, structuredContent: refusal("not_found", 404, "resource_not_found") });
    expect(await f.post("api", "project.status", { projectId: "project-a" })).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") });
    // The neighbour granted meanwhile is readable on both transports.
    expect((await c.callTool({ name: "project_status", arguments: { projectId: "project-b" } })).structuredContent).toEqual((await f.post("api", "project.status", { projectId: "project-b" })).body);
  });

  it("better-auth: a read revoked between its buffered value and the write is refused by the tool's fresh decision", async () => {
    const f = await fixture("better-auth"), c = await f.client();
    await f.grant("reader", "project-a");
    // Revoke inside the first admitted read phase, after its decision: the final read of the same tool decides again.
    let calls = 0;
    f.placement.hook = () => { if (calls++ === 0) f.revokeNow(); };
    const outcome = await c.callTool({ name: "project_status", arguments: { projectId: "project-a" } }).then(result => ({ result }), (error: Error & { data?: unknown }) => ({ error }));
    expect(calls).toBe(1);
    expect(outcome).not.toHaveProperty("result");
    const error = (outcome as { error: Error & { data?: unknown } }).error;
    expect(error.message).toMatch(/resource_not_found/);
    expect(error.data).toEqual(refusal("not_found", 404, "resource_not_found").error);
    f.placement.hook = undefined;
    expect(await f.post("api", "project.status", { projectId: "project-a" })).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") });
  });

  it("better-auth: HTTP and MCP decide alike for granted, hidden, missing, secrets-only and malformed requests", async () => {
    const f = await fixture("better-auth"), c = await f.client();
    await f.grant("reader", "project-a"); await f.grant("secrets", "project-b");
    const cases: [string, Record<string, unknown>][] = [
      ["project.list", {}], ["project.status", { projectId: "project-a" }], ["project.worktrees", { projectId: "project-a" }],
      ["project.status", { projectId: "project-b" }], ["project.worktrees", { projectId: "project-b" }],
      ["project.status", { projectId: "nope" }], ["project.status", { projectId: "a b" }], ["project.list", { limit: 0 }],
    ];
    for (const [operation, input] of cases) {
      const api = await f.post("api", operation, input);
      const viaMcp = await c.callTool({ name: tools[operation as keyof typeof tools], arguments: input });
      expect(viaMcp.structuredContent, `${operation} ${JSON.stringify(input)}`).toEqual(api.body);
      expect(Boolean(viaMcp.isError), operation).toBe(api.status !== 200);
    }
    const list = (await f.post("api", "project.list", {})).body as { items: { projectId: string }[] };
    expect(list.items.map(item => item.projectId)).toEqual(["project-a"]);
    expect((await f.post("api", "project.status", { projectId: "project-b" })).body).toEqual(refusal("forbidden", 403, "permission_denied"));
    // The secrets-only project's repository was never discovered.
    expect(f.git.listTrees.mock.calls.map(([path]) => path)).toEqual(["/repo/alpha", "/repo/alpha"]);
  });

  it("better-auth: pages project.status past 16 registrations by afterRegistrationId alike on API and MCP, with each mapping version", async () => {
    const f = await fixture("better-auth", { extraRegistrations: MAX_PROJECT_REGISTRATIONS + 1 }), c = await f.client();
    await f.grant("reader", "project-a");
    const all = [f.ids.a, ...f.ids.bulk].sort();
    type Page = { registrations: { registrationId: string; mappingVersion: number | null; launch?: unknown }[]; registrationsTruncated: boolean };
    /** The API answer, checked equal to the MCP tool's. */
    const status = async (input: Record<string, unknown>) => {
      const api = await f.post("api", "project.status", input);
      const viaMcp = await c.callTool({ name: "project_status", arguments: input });
      expect(viaMcp.structuredContent, JSON.stringify(input)).toEqual(api.body);
      expect(Boolean(viaMcp.isError)).toBe(api.status !== 200);
      return api;
    };
    for (const compact of [true, false]) {
      const first = await status({ projectId: "project-a", compact });
      expect(first.status).toBe(200);
      const page1 = first.body as Page;
      expect([page1.registrations.map(r => r.registrationId), page1.registrationsTruncated]).toEqual([all.slice(0, MAX_PROJECT_REGISTRATIONS), true]);
      const second = await status({ projectId: "project-a", compact, afterRegistrationId: page1.registrations.at(-1)!.registrationId });
      const page2 = second.body as Page;
      expect([second.status, page2.registrations.map(r => r.registrationId), page2.registrationsTruncated]).toEqual([200, all.slice(MAX_PROJECT_REGISTRATIONS), false]);
      for (const entry of [...page1.registrations, ...page2.registrations]) {
        expect(entry.mappingVersion).toBe(await f.mappingVersion(entry.registrationId));
        expect("launch" in entry).toBe(!compact);
      }
    }
    // The list's first page of the project carries the same versions; the reader sees no parentless item, full authority does.
    const listed = (await f.post("api", "project.list", {})).body as { items: ({ projectId: string | null } & Page)[] };
    expect(listed.items.map(item => [item.projectId, item.registrationsTruncated])).toEqual([["project-a", true]]);
    for (const entry of listed.items[0].registrations) expect(entry.mappingVersion).toBe(await f.mappingVersion(entry.registrationId));
    const full = (await f.post("unix", "project.list", {})).body as { items: ({ projectId: string | null } & Page)[] };
    expect(full.items.find(item => item.projectId === null)?.registrations).toEqual([expect.objectContaining({ registrationId: f.ids.loose, mappingVersion: await f.mappingVersion(f.ids.loose) })]);
    // Full authority pages the same registrations over unix.
    const unixPage = (await f.post("unix", "project.status", { projectId: "project-a", compact: true, afterRegistrationId: all[MAX_PROJECT_REGISTRATIONS - 1] })).body as Page;
    expect(unixPage.registrations.map(r => r.registrationId)).toEqual(all.slice(MAX_PROJECT_REGISTRATIONS));
    // A malformed anchor, and a hidden project whatever the anchor, answer alike on both transports.
    for (const bad of ["a b", "", 7]) expect(await status({ projectId: "project-a", afterRegistrationId: bad })).toEqual({ status: 400, body: refusal("invalid_request", 400, "invalid_cursor") });
    for (const anchor of [f.ids.b, all[0]]) {
      const hidden = await status({ projectId: "project-b", afterRegistrationId: anchor }), missing = await status({ projectId: "nope", afterRegistrationId: anchor });
      expect(hidden).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") }); expect(missing).toEqual(hidden);
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });

  it("legacy: no registry exists, so every listener refuses the project reads without running them", async () => {
    const f = await fixture("legacy");
    for (const listener of ["api", "unix"] as const) {
      // Only the reserved describe path is claimed, and it answers the mode refusal.
      expect(await f.post(listener, "session.describe", {})).toEqual({ status: 401, body: refusal("unauthenticated", 401, "unknown_mode", "reauthenticate") });
      for (const operation of Object.keys(inputs) as (keyof typeof inputs)[]) {
        expect(await f.post(listener, operation, inputs[operation]), `${listener} ${operation}`).toEqual({ status: 404, body: refusal("not_found", 404, "operation_not_found") });
      }
    }
    expect(f.git.listTrees).not.toHaveBeenCalled(); expect(f.placement.statusSummary).not.toHaveBeenCalled();
  });

  it("better-auth: a reader sees its project's real Git worktrees over API and MCP, a hidden neighbour is indistinguishable from a missing project, and full-authority unix reads the same", async () => {
    const base = mkdtempSync(join(tmpdir(), "project-reads-git-"));
    cleanups.push(() => rmSync(base, { recursive: true, force: true }));
    const repository = (name: string) => {
      const directory = join(base, name);
      execFileSync("git", ["init", "-q", "-b", "main", directory]);
      for (const [key, value] of [["user.email", "test@example.invalid"], ["user.name", "Test"]]) execFileSync("git", ["-C", directory, "config", key, value]);
      writeFileSync(join(directory, "tracked.txt"), "one\n");
      execFileSync("git", ["-C", directory, "add", "tracked.txt"]); execFileSync("git", ["-C", directory, "commit", "-qm", "fixture"]);
      return realpathSync(directory);
    };
    const alpha = repository("alpha"), beta = repository("beta");
    execFileSync("git", ["-C", alpha, "worktree", "add", "-q", "-b", "feature", join(base, "alpha-feature")]);
    const feature = realpathSync(join(base, "alpha-feature"));
    writeFileSync(join(feature, "tracked.txt"), "changed\n");
    const head = execFileSync("git", ["-C", alpha, "rev-parse", "HEAD"]).toString().trim();
    const reader = new SystemGitWorktreeReader(); cleanups.push(() => reader.close());
    const f = await fixture("better-auth", { repository: name => name === "alpha" ? alpha : name === "beta-repo" ? beta : `/repo/${name}`, git: reader }), c = await f.client();
    await f.grant("reader", "project-a");

    const expected = { projectId: "project-a", registrationsTruncated: false, registrations: [{ registrationId: f.ids.a, discovery: "complete", worktreesTruncated: false, worktrees: [
      { path: alpha, branch: "main", head, shortHead: head.slice(0, 8), detached: false, locked: false, prunable: false, dirty: false },
      { path: feature, branch: "feature", head, shortHead: head.slice(0, 8), detached: false, locked: false, prunable: false, dirty: true },
    ] }] };
    const viaApi = await f.post("api", "project.worktrees", { projectId: "project-a" });
    expect(viaApi).toEqual({ status: 200, body: expected });
    // Unix is the local operator: full authority, the same real discovery.
    expect(await f.post("unix", "project.worktrees", { projectId: "project-a" })).toEqual(viaApi);
    const viaMcp = await c.callTool({ name: "project_worktrees", arguments: { projectId: "project-a" } });
    expect(viaMcp.isError).toBeFalsy(); expect(viaMcp.structuredContent).toEqual(expected);

    const listed = await f.post("api", "project.list", {});
    expect(listed).toEqual({ status: 200, body: { nextCursor: null, items: [{ projectId: "project-a", name: "project-a", status: "active", registrationsTruncated: false,
      registrations: [{ registrationId: f.ids.a, name: "alpha", port: expect.any(Number), phase: "stopped", worktreePath: null, claim: "none", mappingVersion: await f.mappingVersion(f.ids.a) }] }] } });
    expect((await c.callTool({ name: "project_list", arguments: {} })).structuredContent).toEqual(listed.body);
    const status = await f.post("api", "project.status", { projectId: "project-a" });
    expect(status).toMatchObject({ status: 200, body: { projectId: "project-a", writable: false, registrations: [{ registrationId: f.ids.a, launch: { executable: "node", args: ["server.js"] } }] } });
    expect((await c.callTool({ name: "project_status", arguments: { projectId: "project-a" } })).structuredContent).toEqual(status.body);

    // The neighbour has a real repository too; it is refused exactly like a missing project, and never discovered.
    for (const operation of ["project.status", "project.worktrees"] as const) {
      const hidden = await f.post("api", operation, { projectId: "project-b" }), missing = await f.post("api", operation, { projectId: "missing-project" });
      expect(hidden).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") }); expect(missing).toEqual(hidden);
      for (const projectId of ["project-b", "missing-project"]) {
        const viaTool = await c.callTool({ name: tools[operation], arguments: { projectId } });
        expect(viaTool, `${operation} ${projectId}`).toMatchObject({ isError: true, structuredContent: hidden.body });
      }
    }
    expect(f.git.listTrees.mock.calls.map(([path]) => path)).toEqual([alpha, alpha, alpha]);

    // By registration, with the facts of each branch; a merged branch and the default one tell apart.
    const byRegistration = { registrationId: f.ids.a, insights: true };
    const lastCommitAt = new Date(execFileSync("git", ["-C", alpha, "log", "-1", "--format=%cI"]).toString().trim()).toISOString();
    const [mainTree, featureTree] = expected.registrations[0].worktrees;
    const withInsights = { ...expected, registrations: [{ ...expected.registrations[0], worktrees: [
      { ...mainTree, insights: { lastCommitAt: expect.any(String), merged: false, mergedInto: "main", isDefaultBranch: true, lastLaunchedAt: null } },
      { ...featureTree, insights: { lastCommitAt: expect.any(String), merged: true, mergedInto: "main", isDefaultBranch: false, lastLaunchedAt: null } },
    ] }] };
    const insightsApi = await f.post("api", "project.worktrees", byRegistration);
    expect(insightsApi).toEqual({ status: 200, body: withInsights });
    const released = (insightsApi.body as { registrations: Array<{ worktrees: Array<{ insights: { lastCommitAt: string } }> }> }).registrations[0].worktrees;
    expect(released.map(({ insights }) => new Date(insights.lastCommitAt).toISOString())).toEqual([lastCommitAt, lastCommitAt]);
    expect(await f.post("unix", "project.worktrees", byRegistration)).toEqual(insightsApi);
    expect((await c.callTool({ name: "project_worktrees", arguments: byRegistration })).structuredContent).toEqual(insightsApi.body);
    // The rest of the listing after its first tree, and a tree Git does not list.
    expect((await f.post("api", "project.worktrees", { registrationId: f.ids.a, afterWorktreePath: alpha })).body)
      .toEqual({ ...expected, registrations: [{ ...expected.registrations[0], worktrees: [featureTree] }] });
    expect(await f.post("api", "project.worktrees", { registrationId: f.ids.a, afterWorktreePath: beta }))
      .toMatchObject({ status: 409, body: { error: { category: "conflict", reason: "resource_changed" } } });
    // Another project's registration, a parentless one and a missing one are the same refusal.
    for (const registrationId of [f.ids.b, f.ids.loose, "missing-registration"]) {
      const hidden = await f.post("api", "project.worktrees", { registrationId });
      expect(hidden, registrationId).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") });
      expect(await c.callTool({ name: "project_worktrees", arguments: { registrationId } })).toMatchObject({ isError: true, structuredContent: hidden.body });
    }
    // Neither or both IDs reach the operation, whose parse refuses them.
    for (const both of [{}, { projectId: "project-a", registrationId: f.ids.a }]) {
      const refused = await f.post("api", "project.worktrees", both);
      expect(refused.status).toBe(400);
      expect(await c.callTool({ name: "project_worktrees", arguments: both })).toMatchObject({ isError: true, structuredContent: refused.body });
    }
  });

  it.each(["open", "better-auth"] as const)("%s: targeted MCP reads and refusals need neither the global project list nor session.describe", async mode => {
    // One project above the resolver's bound: session.describe and project.list fail on every transport.
    const f = await fixture(mode, { extraProjects: 999 });
    // Raw unbound calls: a targeted read needs neither initialize (which opens a coordination session since D1c-2) nor a binding.
    const tool = async (name: string, args: unknown) => {
      const reply = await f.rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
      expect(reply.status, name).toBe(200);
      return (JSON.parse(reply.text) as { result: { isError?: boolean; structuredContent: unknown } }).result;
    };
    const describedApi = await f.post("api", "session.describe", {});
    expect(describedApi.status).not.toBe(200);
    expect((await f.post("api", "project.list", {})).status).not.toBe(200);
    const describedMcp = await f.rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "session_describe", arguments: {} } });
    expect({ status: describedMcp.status, body: JSON.parse(describedMcp.text) }).toEqual(describedApi);
    if (mode === "better-auth") {
      // Hidden and missing stay the tool's own indistinguishable refusal, decided without the list.
      for (const projectId of ["project-a", "nope"]) {
        const api = await f.post("api", "project.status", { projectId });
        expect(api).toEqual({ status: 404, body: refusal("not_found", 404, "resource_not_found") });
        for (const name of ["project_status", "project_worktrees"]) {
          expect(await tool(name, { projectId }), `${name} ${projectId}`).toEqual({ isError: true, structuredContent: api.body, content: expect.any(Array) });
        }
      }
      expect(f.git.listTrees).not.toHaveBeenCalled();
      await f.grant("reader", "project-a");
    }
    for (const [operation, name] of [["project.status", "project_status"], ["project.worktrees", "project_worktrees"]] as const) {
      const api = await f.post("api", operation, { projectId: "project-a" });
      expect(api.status, operation).toBe(200);
      const viaMcp = await tool(name, { projectId: "project-a" });
      expect(viaMcp.isError, operation).toBeFalsy(); expect(viaMcp.structuredContent).toEqual(api.body);
    }
    // A project-tool body the SDK refuses never reaches the tool: it answers under the describe witness, which fails here.
    const rejected = await f.rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "project_status", arguments: { projectId: "project-a" } } }, { Accept: "application/json" });
    expect({ status: rejected.status, body: JSON.parse(rejected.text) }).toEqual(describedApi);
  }, 30_000);

  it("open: a project-tool body the SDK refuses or does not dispatch schedules no project work", async () => {
    const f = await fixture("open");
    if (!f.built.supported) throw new Error("unsupported");
    const readRelease = vi.spyOn(f.built.runner, "readRelease"), queryRelease = vi.spyOn(f.built.runner, "queryRelease");
    const projectWork = () => [...readRelease.mock.calls, ...queryRelease.mock.calls].map(([operation]) => operation.id).filter(id => id !== "session.describe");
    // `id: null` builds a notification: no ID member at all.
    const call = (name: string, args: unknown, id: number | null = 3) => ({ jsonrpc: "2.0", ...(id === null ? {} : { id }), method: "tools/call", params: { name, arguments: args } });
    for (const name of ["project_status", "project_worktrees"]) {
      const valid = { projectId: "project-a" };
      // Negotiation: the SDK's own status and JSON-RPC error.
      const accept = await f.rpc(call(name, valid), { Accept: "application/json" });
      expect(accept.status, name).toBe(406); expect(JSON.parse(accept.text)).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
      const version = await f.rpc(call(name, valid), { "Mcp-Protocol-Version": "1900-01-01" });
      expect(version.status, name).toBe(400); expect(JSON.parse(version.text)).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
      // Parameters the SDK's CallTool schema refuses before any handler runs.
      const params = await f.rpc(call(name, "not-an-object"));
      expect(params.status, name).toBe(200); expect(JSON.parse(params.text)).toMatchObject({ jsonrpc: "2.0", id: 3, error: { code: expect.any(Number) } });
      expect(JSON.parse(params.text)).not.toHaveProperty("result");
      // A notification is not a call: accepted, never dispatched to a tool.
      expect(await f.rpc(call(name, valid, null))).toEqual({ status: 202, text: "" });
    }
    expect(projectWork()).toEqual([]);
    expect(f.git.listTrees).not.toHaveBeenCalled(); expect(f.placement.statusSummary).not.toHaveBeenCalled();
    // Each refusal above still passed the describe witness: an initial capture and a final reproduction.
    expect(readRelease.mock.calls.filter(([operation]) => operation.id === "session.describe")).toHaveLength(2 * 4 * 2);
    // Positive control: the same bodies with a valid envelope run the tool, without the describe witness.
    readRelease.mockClear();
    for (const name of ["project_status", "project_worktrees"]) {
      const reply = await f.rpc(call(name, { projectId: "project-a" }));
      expect(reply.status, name).toBe(200); expect(JSON.parse(reply.text).result.isError, name).toBeFalsy();
    }
    expect(projectWork()).toEqual(["project.status", "project.status", "project.worktrees"]);
    expect(readRelease.mock.calls.filter(([operation]) => operation.id === "session.describe")).toEqual([]);
    // Only the query discovers; status reads the catalog and placement.
    expect(f.git.listTrees).toHaveBeenCalledTimes(1);
  });

  it("open: an MCP caller that leaves during discovery opens one SDK pair, settles its waiting tool handler and drains", async () => {
    const f = await fixture("open");
    const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
    cleanups.push(() => { process.off("unhandledRejection", unhandled); });
    const connect = vi.spyOn(Server.prototype, "connect"), close = vi.spyOn(Server.prototype, "close");
    const gate = deferred<unknown[]>(); f.gates.set("/repo/alpha", gate);
    const call = { jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "project_worktrees", arguments: { projectId: "project-a" } } };
    const abort = new AbortController();
    const left = f.rpc(call, {}, abort.signal).catch((error: Error) => error);
    await vi.waitFor(() => expect(f.git.listTrees).toHaveBeenCalledTimes(1));
    // The SDK dispatched the call before discovery started, through this request's one pair.
    expect(connect).toHaveBeenCalledTimes(1);
    abort.abort();
    expect(await left).toBeInstanceOf(Error);
    // Discovery is still pending, yet the request's work, SDK disposal included, has settled.
    await f.mcp.drain();
    expect(close).toHaveBeenCalledTimes(1);
    gate.resolve([tree("/repo/alpha")]);
    f.gates.delete("/repo/alpha");
    const again = await f.rpc(call);
    expect(again.status).toBe(200); expect(JSON.parse(again.text).result.structuredContent).toMatchObject({ projectId: "project-a" });
    await f.mcp.drain();
    expect(connect).toHaveBeenCalledTimes(2); expect(close).toHaveBeenCalledTimes(2);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(unhandled).not.toHaveBeenCalled();
  });
});

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Transport = "api" | "unix" | "mcp";
type Answer = { status: number; text: string; headers: IncomingHttpHeaders };

/** Hands the next COMMIT to `fault`, once. Every statement runs through better-sqlite3's one prototype. Answers whether it was reached. */
function faultCommit(fault: (commit: () => unknown) => unknown): () => boolean {
  const probe = unmanagedFixtureDatabase();
  const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1")) as { run(...parameters: unknown[]): unknown };
  probe.close();
  const run = prototype.run;
  let armed = true;
  vi.spyOn(prototype, "run").mockImplementation(function (this: { source: string }, ...parameters: unknown[]) {
    const call = () => run.apply(this, parameters);
    if (!armed || this.source !== "COMMIT") return call();
    armed = false;
    return fault(call);
  } as never);
  return () => !armed;
}
/** SQLite committed and only its answer was lost, so the fence cannot prove the outcome. */
const loseCommitAnswer = () => faultCommit(commit => { commit(); throw new Error("private commit failure"); });
/** What admitted work of the store rejected with, as the operations runtime receives it. */
function admissionFailures(f: Fixture): unknown[] {
  const failures: unknown[] = [], run = f.admission.run.bind(f.admission);
  vi.spyOn(f.admission, "run").mockImplementation((operation, options) => run(operation, options).catch((error: unknown) => { failures.push(error); throw error; }));
  return failures;
}
const openSession = (f: Fixture, transport: Transport): Promise<Answer> => transport === "mcp"
  ? f.sendRpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "project-reads", version: "1" } } })
  : f.send(transport, "coordination.open", {});
/** `project.status` presented with a coordination session of `transport`. */
async function boundStatus(f: Fixture, transport: Transport): Promise<() => Promise<Answer>> {
  const opened = await openSession(f, transport), input = { projectId: "project-a" };
  expect(opened.status, opened.text).toBe(200);
  if (transport === "mcp") {
    const handle = opened.headers["mcp-session-id"];
    if (typeof handle !== "string") throw new Error("initialize returned no handle");
    return () => f.sendRpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "project_status", arguments: input } }, { "Mcp-Session-Id": handle });
  }
  const operator = opened.headers["coordination-operator"];
  const headers = { "Coordination-Session": (JSON.parse(opened.text) as { secret: string }).secret, ...(typeof operator === "string" ? { "Coordination-Operator": operator } : {}) };
  return () => f.send(transport, "project.status", input, { headers });
}
const view = (answer: Answer) => ({ status: answer.status, body: JSON.parse(answer.text) as unknown, retryAfter: answer.headers["retry-after"] });
/** The refusal of a dispatched request: MCP answers it for the call's ID, inside HTTP 200. */
const dispatched = (transport: Transport, retry: "retry" | "none", retryAfter: string | undefined) => {
  const body = refusal("unavailable", 503, "database_unavailable", retry);
  return transport === "mcp" ? { status: 200, body: { jsonrpc: "2.0", id: 7, error: { code: -32000, message: "database_unavailable", data: body.error } }, retryAfter }
    : { status: 503, body, retryAfter };
};

/**
 * G5 over the real store and its real fence. A project read commits nothing;
 * the write that can lose its COMMIT is the request's own record of its
 * coordination session's use, which precedes the read and is covered by the
 * fence. The worker listener takes no coordination session, and its mint only
 * reads, so no request in this fixture reaches this state there.
 */
describe("a write of the request itself that may have committed (G5)", () => {
  it.each(["api", "unix", "mcp"] as const)("%s: the use of a session whose COMMIT has no known outcome is not offered for a retry; the next request is an ordinary refused admission", async transport => {
    const f = await fixture("token"), read = await boundStatus(f, transport), failures = admissionFailures(f);
    const reached = loseCommitAnswer();
    const first = view(await read());
    expect(reached()).toBe(true);
    expect(failures).toEqual([expect.objectContaining({ name: "SecurityFenceError", code: "security_fence_pending", committed: false,
      diagnostic: { phase: "commit", reason: "commit_unknown", commit: "unknown" } })]);
    expect.soft(first).toEqual(dispatched(transport, "none", undefined));
    // The latched fence refuses the next request before anything of it runs: its own failure carries no uncertainty.
    const second = view(await read());
    expect(failures).toHaveLength(2);
    expect(failures[1]).toMatchObject({ name: "SecurityFenceError", code: "security_fence_pending", committed: false });
    expect((failures[1] as SecurityFenceError).diagnostic).toBeUndefined();
    expect(second).toEqual({ status: 503, body: refusal("unavailable", 503, "database_unavailable", "retry"), retryAfter: "1" });
    expect(f.placement.statusSummary).not.toHaveBeenCalled();
  });

  it.each(["api", "unix", "mcp"] as const)("%s: a use whose rollback is proved is offered for a retry, and the retry succeeds", async transport => {
    const f = await fixture("token"), read = await boundStatus(f, transport), failures = admissionFailures(f);
    // Refused before it ran: the transaction is still open, so its owner rolls it back and the fence stays usable.
    const reached = faultCommit(() => { throw Object.assign(new Error("private storage detail"), { code: "SQLITE_FULL" }); });
    const first = view(await read());
    expect(reached()).toBe(true);
    expect(failures).toEqual([expect.objectContaining({ code: "SQLITE_FULL" })]);
    expect(first).toEqual(dispatched(transport, "retry", "1"));
    expect(f.placement.statusSummary).not.toHaveBeenCalled();
    const second = await read();
    expect(second.status, second.text).toBe(200);
    expect(JSON.parse(second.text)).not.toHaveProperty("error");
    expect(f.placement.statusSummary).toHaveBeenCalled();
  });

  it.each(["api", "unix", "mcp"] as const)("%s: a mutation whose effect began is an unknown outcome to inspect, never a retry", async transport => {
    const f = await fixture("token"), reached = loseCommitAnswer();
    const answer = await openSession(f, transport);
    expect(reached()).toBe(true);
    const { error } = JSON.parse(answer.text) as { error: { data?: unknown } };
    expect(error.data ?? error).toMatchObject({ category: "outcome_unknown", status: 409, retry: "inspect_first", effect: "unknown" });
    expect(answer.headers["retry-after"]).toBeUndefined();
    expect(answer.headers["mcp-session-id"]).toBeUndefined();
    expect(answer.text).not.toMatch(/private|commit_unknown|wcs_/);
  });
});
