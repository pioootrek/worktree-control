// test-tier: heavy (network listeners, durable SQLite stores)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { SqliteStateStore } from "@/server/sqlite-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { resolveAppPaths } from "@/server/paths";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { createOperationsHttp } from "@/server/transports/operations-http";
import { OPERATIONS_MCP_RESOURCE_TEMPLATES, PROJECT_RESOURCE_LIST_LIMIT, PROJECTS_RESOURCE_URI } from "@/server/transports/operations-mcp-resources";
import { MAX_PROJECT_WORKTREES, PROJECT_LIST_DEFAULT_LIMIT } from "./project-reads";
import type { Reply } from "./http-boundary-driver";
import { hash, iso, NOW, token } from "./adapters/credential-verifier-fixture";
import { addRegistration, storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D3-1e (dispositions row 1.R): the three project resources on the real
 * `/mcp/operations` adapter over the production composition (real store,
 * verifiers, grants, resolver, catalogue and coalesced discovery). A resource
 * is a view of `project.list`, `project.status` or `project.worktrees`: the
 * same authorization, the same DTO text, the final decision after SDK staging,
 * and no project work for a request the protocol or authentication refuses.
 * Grants are seeded in the fixture as in project-reads-transports.test.ts; a
 * human admin's role is proven by the installed suite.
 */
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.restoreAllMocks(); });
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes; }); return { promise, resolve }; };
let ports = 0;
const tree = (path: string) => ({ path, branch: "main", head: "b".repeat(40), shortHead: "bbbbbbbb", detached: false, locked: false, prunable: false, dirty: false, statusError: "private" });

const ROOT = PROJECTS_RESOURCE_URI;
const JSON_TYPE = "application/json";
const KINDS = ["status", "worktrees"] as const;
type Kind = typeof KINDS[number];
const OPERATIONS = { status: "project.status", worktrees: "project.worktrees" } as const;
const TOOLS = { status: "project_status", worktrees: "project_worktrees" } as const;
const view = (projectId: string, kind: Kind) => `${ROOT}/${projectId}/${kind}`;
const read = (uri: string, id: string | number = 7) => ({ jsonrpc: "2.0", id, method: "resources/read", params: { uri } });
const listing = (cursor?: string, id: string | number = 7) => ({ jsonrpc: "2.0", id, method: "resources/list", ...(cursor === undefined ? {} : { params: { cursor } }) });
const templates = { jsonrpc: "2.0", id: 7, method: "resources/templates/list" };
const toolCall = (name: string, args: unknown, id: string | number = 7) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const answer = (category: string, status: number, reason: string, retry = "none") => ({ category, status, reason, retry, effect: null });
const MISSING = answer("not_found", 404, "resource_not_found");
const CHANGED = answer("conflict", 409, "release_payload_changed");
const rpcError = (id: string | number, error: { reason: string }) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: error.reason, data: error } });
const queueEntry = { uri: "worktree-switcher://tests/queue", name: "test-queue", mimeType: JSON_TYPE, description: expect.any(String) };
const capacityEntry = { uri: "worktree-switcher://capacity", name: "server-capacity", mimeType: JSON_TYPE, description: expect.any(String) };
const rootEntry = { uri: ROOT, name: "projects", mimeType: JSON_TYPE, description: expect.any(String) };
type Item = { projectId: string | null; name: string; status: string | null };
type Page = { items: Item[]; nextCursor: string | null };
/** The two view entries of every item with a project ID, in page order; a parentless item has none. */
const entries = (items: readonly Pick<Item, "projectId" | "name">[]) => items.filter(item => item.projectId !== null)
  .flatMap(item => KINDS.map(kind => ({ uri: view(item.projectId!, kind), name: `${item.name} ${kind}`, mimeType: JSON_TYPE })));

interface Setup {
  /** Knowledge projects without registrations, beyond project-a and project-b. */
  extraProjects?: number;
  /** project-b is archived. */
  archived?: boolean;
  /** Trees one repository listing answers (the first is the repository itself). */
  trees?: number;
  limits?: Parameters<typeof createOperationsMcp>[0]["limits"];
}

async function fixture(mode: "open" | "better-auth", setup: Setup = {}) {
  const root = mkdtempSync(join(tmpdir(), "project-resources-transports-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict" });
  cleanups.push(() => store.close());
  const admission = store.admission;
  vi.spyOn(store, "admission", "get").mockReturnValue(admission);
  const db = ownedFixtureDatabase(store), installation = token("wsi"), agent = token("wts");
  const ids = await admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode, token: { id: installation.slice(4, 40), prefix: installation.slice(0, 40), verifierHash: hash(installation), createdAt: iso(NOW) } }, "fixture", "fixture");
    store.savePrincipal({ id: "agent", kind: "agent", status: "active" }, "fixture");
    storedCredentials(store).saveCredential({ id: agent.slice(4, 40), principalId: "agent", kind: "agent_token", label: "fixture", tokenPrefix: agent.slice(0, 40), verifierHash: hash(agent), status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    for (const id of ["project-a", "project-b"]) {
      store.saveKnowledgeProject({ id, name: id, status: setup.archived && id === "project-b" ? "archived" : "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
    }
    for (let index = 0; index < (setup.extraProjects ?? 0); index++) {
      const id = `extra-${String(index).padStart(4, "0")}`;
      store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
    }
    const register = (name: string, parent: string | null) => {
      const id = addRegistration(store, { name, repositoryPath: `/repo/${name}`, port: 7600 + ports++, executable: "node", args: ["server.js"] }).id;
      db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
      db.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
      return id;
    };
    return { a: register("alpha", "project-a"), b: register("beta-repo", "project-b"), loose: register("loose", null) };
  });
  const gates = new Map<string, ReturnType<typeof deferred<unknown[]>>>();
  const trees = (path: string) => Array.from({ length: setup.trees ?? 1 }, (_, index) => tree(index === 0 ? path : `${path}-wt-${String(index).padStart(3, "0")}`));
  const git = {
    listTrees: vi.fn((path: string): Promise<readonly unknown[]> => gates.get(path)?.promise ?? Promise.resolve(trees(path))),
    worktreeDirty: vi.fn(async () => false),
  };
  const placement = { statusSummary: vi.fn(() => ({ phase: "stopped", worktreePath: null, startedAt: null })) };
  // Maintenance and the MCP listener are switchable; every other listener stays open.
  const state = { maintenance: false, mcpOpen: true };
  const eligibility = createControllerOperationEligibility({ maintenance: () => state.maintenance, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined });
  const built = buildOperationsRuntime({ store, activeMode: mode, now: Date.now, logs: { controller() {} }, provider: null, eligibility,
    projectReads: { placement, git },
    requestBudget: new AuthenticationRequestBudget(16, 4), listeners: { api: () => true, unix: () => true, worker: () => true, mcp: () => state.mcpOpen } });
  if (!built.supported) throw new Error("unsupported");
  const serve = async (handler: Parameters<typeof createServer>[1], stop: () => Promise<void>) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { await stop(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    return server;
  };
  const http = createOperationsHttp({ runtime: built, listener: "api" });
  const apiServer: HttpServer = await serve((request, response) => { void http.handle(request, response); }, async () => { http.stop(); await http.drain(); });
  const mcp = createOperationsMcp({ runtime: built, ...(setup.limits ? { limits: setup.limits } : {}) });
  const mcpServer: HttpServer = await serve((request, response) => { void mcp.handle(request, response); }, async () => { mcp.stop(); await mcp.drain(); });
  const secret = mode === "better-auth" ? agent : undefined;
  const api = (operation: string, body: unknown) => new Promise<{ status: number; body: Reply["body"] }>((resolve, reject) => {
    const call = httpRequest({ host: "127.0.0.1", port: (apiServer.address() as AddressInfo).port, path: `/api/operations/${operation}`, method: "POST",
      headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) } }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
    });
    call.on("error", reject); call.end(JSON.stringify(body));
  });
  /** One raw JSON-RPC POST to the MCP adapter; `secret: null` sends no credential. */
  const rpc = (body: unknown, options: { headers?: Record<string, string>; secret?: string | null } = {}) =>
    new Promise<{ status: number; text: string; body: Reply["body"] }>((resolve, reject) => {
      const credential = options.secret === undefined ? secret : options.secret;
      const call = httpRequest({ host: "127.0.0.1", port: (mcpServer.address() as AddressInfo).port, path: "/mcp/operations", method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(credential ? { Authorization: `Bearer ${credential}` } : {}), ...options.headers } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk));
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: response.statusCode!, text, body: text ? JSON.parse(text) : {} });
        });
      });
      call.on("error", reject); call.end(JSON.stringify(body));
    });
  /** A stateless tool call; its JSON-RPC result. */
  const tool = async (name: string, args: unknown) => {
    const reply = await rpc(toolCall(name, args));
    expect(reply.status, name).toBe(200);
    return reply.body.result as { isError?: boolean; content: { type: string; text: string }[]; structuredContent: unknown };
  };
  /** The tool's own JSON text of a successful call. */
  const toolText = async (name: string, args: unknown) => {
    const result = await tool(name, args);
    expect(result.isError, name).toBeFalsy();
    return result.content[0].text;
  };
  /** Reads `uri` and asserts its one content item is the matching tool's exact JSON text; returns that text. */
  const exact = async (uri: string, name: string, args: unknown) => {
    const reply = await rpc(read(uri, "exact"));
    expect(reply.status, uri).toBe(200);
    const text = await toolText(name, args);
    expect(reply.body, uri).toEqual({ jsonrpc: "2.0", id: "exact", result: { contents: [{ uri, mimeType: JSON_TYPE, text }] } });
    return text;
  };
  const client = async () => {
    const c = new Client({ name: "project-resources", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(mcpServer.address() as AddressInfo).port}/mcp/operations`),
      { requestInit: { headers: secret ? { Authorization: `Bearer ${secret}` } : {} } }));
    return c;
  };
  const grantNow = (role: string, projectId: string) => db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('agent',?,'project',?,?)").run(role, projectId, iso(NOW));
  const revokeNow = () => db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run();
  const reparentNow = (id: string, parent: string) => {
    db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
    db.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
  };
  const grant = (role: string, projectId: string) => admission.run(() => grantNow(role, projectId));
  const revoke = () => admission.run(revokeNow);
  const reparent = (id: string, parent: string) => admission.run(() => reparentNow(id, parent));
  /** The operations other than the describe witness that the runner was asked to release. */
  const reads = vi.spyOn(built.runner, "readRelease"), queries = vi.spyOn(built.runner, "queryRelease");
  const released = () => [...reads.mock.calls, ...queries.mock.calls].map(([operation]) => operation.id);
  const clearReleases = () => { reads.mockClear(); queries.mockClear(); };
  return { built, ids, git, gates, placement, admission, state, api, rpc, tool, toolText, exact, client, mcp,
    grant, revoke, reparent, grantNow, revokeNow, reparentNow, released, clearReleases };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

/**
 * Runs `hook` once, when the SDK sends the first answer that carries a `result`:
 * the moment its envelope is staged, outside admission and before any network
 * write. Returns every message the SDK sent.
 */
function onStaged(hook: () => Promise<void>) {
  const sent: Record<string, unknown>[] = [];
  let armed = true;
  const real = WebStandardStreamableHTTPServerTransport.prototype.send;
  vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send").mockImplementation(async function (this: WebStandardStreamableHTTPServerTransport, ...args) {
    const message = args[0] as unknown as Record<string, unknown>;
    sent.push(message);
    if (armed && "result" in message) { armed = false; await hook(); }
    return real.apply(this, args);
  });
  return sent;
}

describe("project resources on /mcp/operations (D3-1e, row 1.R)", () => {
  it("open: resources/list is one project.list page of 50 with the client's cursor; the root leads the first page only, parentless items give no URI, nextCursor is omitted at the end", async () => {
    const f = await fixture("open", { extraProjects: 60, archived: true });
    expect(PROJECT_RESOURCE_LIST_LIMIT).toBe(PROJECT_LIST_DEFAULT_LIMIT);
    const firstText = await f.toolText("project_list", {});
    const first = JSON.parse(firstText) as Page;
    expect(first.items).toHaveLength(50);
    expect(typeof first.nextCursor).toBe("string");
    const second = JSON.parse(await f.toolText("project_list", { limit: PROJECT_RESOURCE_LIST_LIMIT, cursor: first.nextCursor })) as Page;
    expect(second.nextCursor).toBeNull();
    // 62 Knowledge projects and the parentless registration's own item; the archived one is listed like the rest.
    expect(first.items.length + second.items.length).toBe(63);
    expect([...first.items, ...second.items].filter(item => item.projectId === null)).toEqual([expect.objectContaining({ name: "loose", status: null })]);
    expect([...first.items, ...second.items].find(item => item.projectId === "project-b")).toMatchObject({ status: "archived" });

    const page1 = await f.rpc(listing());
    expect(page1.status).toBe(200);
    expect(page1.body).toEqual({ jsonrpc: "2.0", id: 7, result: { resources: [rootEntry, queueEntry, capacityEntry, ...entries(first.items)], nextCursor: first.nextCursor } });
    // An empty params object is the same first page.
    expect((await f.rpc({ jsonrpc: "2.0", id: 7, method: "resources/list", params: {} })).body).toEqual(page1.body);
    const page2 = await f.rpc(listing(first.nextCursor!));
    expect(page2.body).toEqual({ jsonrpc: "2.0", id: 7, result: { resources: entries(second.items) } });
    expect(page2.body.result).not.toHaveProperty("nextCursor");
    expect(page2.text).not.toContain("nextCursor");
    const uris = [...page1.body.result.resources, ...page2.body.result.resources].map((resource: { uri: string }) => resource.uri);
    // The root, the queue and the capacity once, then two URIs for each of the 62 projects; no registration ID is ever an address.
    expect(uris).toHaveLength(3 + 2 * 62);
    expect(new Set(uris).size).toBe(uris.length);
    expect(uris.filter(uri => uri === ROOT)).toHaveLength(1);
    for (const id of Object.values(f.ids)) expect(uris.join("\n")).not.toContain(id);
    expect([page1.text, page2.text].join("")).not.toContain(f.ids.loose);

    // A real SDK client follows the same pages.
    const c = await f.client();
    expect(await c.listResources()).toEqual(page1.body.result);
    expect(await c.listResources({ cursor: first.nextCursor! })).toEqual(page2.body.result);
    // The root is project_list's default first page, as its own JSON text, never a cursor's.
    expect((await f.rpc(read(ROOT))).body).toEqual({ jsonrpc: "2.0", id: 7, result: { contents: [{ uri: ROOT, mimeType: JSON_TYPE, text: firstText }] } });
    expect((await c.readResource({ uri: ROOT })).contents).toEqual([{ uri: ROOT, mimeType: JSON_TYPE, text: firstText }]);
    // Listing reads the catalogue only: nothing is discovered.
    expect(f.git.listTrees).not.toHaveBeenCalled();
  });

  it("better-auth: one agent's grants decide listing and reads; hidden equals missing; a secrets-only project is forbidden when named and never listed", async () => {
    const f = await fixture("better-auth");
    const tpl = await f.rpc(templates);
    expect(tpl.body).toEqual({ jsonrpc: "2.0", id: 7, result: { resourceTemplates: OPERATIONS_MCP_RESOURCE_TEMPLATES.map(template => ({ ...template })) } });
    expect(tpl.text).not.toContain("project-a");
    // Zero roles: the static entries alone, the empty first page, and every view refused like a missing project.
    expect((await f.rpc(listing())).body).toEqual({ jsonrpc: "2.0", id: 7, result: { resources: [rootEntry, queueEntry, capacityEntry] } });
    expect((await f.rpc(read(ROOT))).body.result).toEqual({ contents: [{ uri: ROOT, mimeType: JSON_TYPE, text: JSON.stringify({ items: [], nextCursor: null }) }] });
    for (const kind of KINDS) {
      for (const projectId of ["project-a", "project-b", "missing-project"]) {
        expect((await f.rpc(read(view(projectId, kind), "r"))).body, `${kind} ${projectId}`).toEqual(rpcError("r", MISSING));
        expect(await f.api(OPERATIONS[kind], { projectId })).toEqual({ status: 404, body: { error: MISSING } });
      }
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();

    await f.grant("reader", "project-a"); await f.grant("secrets", "project-b");
    expect((await f.rpc(listing())).body.result).toEqual({ resources: [rootEntry, queueEntry, capacityEntry, ...entries([{ projectId: "project-a", name: "project-a" }])] });
    const page = JSON.parse(await f.exact(ROOT, "project_list", {})) as Page;
    expect(page.items.map(item => item.projectId)).toEqual(["project-a"]);
    for (const kind of KINDS) await f.exact(view("project-a", kind), TOOLS[kind], { projectId: "project-a" });
    // Visible through the secrets role, so named it is forbidden, on HTTP and MCP alike; it is never enumerated or discovered.
    const forbidden = answer("forbidden", 403, "permission_denied");
    for (const kind of KINDS) {
      expect(await f.api(OPERATIONS[kind], { projectId: "project-b" })).toEqual({ status: 403, body: { error: forbidden } });
      expect((await f.rpc(read(view("project-b", kind)))).body, kind).toEqual(rpcError(7, forbidden));
    }
    expect((await f.rpc(templates)).body).toEqual(tpl.body);
    expect(f.git.listTrees.mock.calls.map(([path]) => path)).toEqual(["/repo/alpha", "/repo/alpha"]);

    // The same agent loses its roles: a URI it read a moment ago is now a missing project, and the listing is the static entries alone.
    await f.revoke();
    for (const kind of KINDS) {
      const hidden = await f.rpc(read(view("project-a", kind), "h")), missing = await f.rpc(read(view("missing-project", kind), "h"));
      expect(hidden.body, kind).toEqual(rpcError("h", MISSING)); expect(hidden.text).toBe(missing.text);
      expect((await f.rpc(read(view("project-b", kind), "h"))).text).toBe(missing.text);
    }
    expect((await f.rpc(listing())).body.result).toEqual({ resources: [rootEntry, queueEntry, capacityEntry] });
    expect(f.git.listTrees).toHaveBeenCalledTimes(2);
    // Granted again, it reads again.
    await f.grant("reader", "project-a");
    await f.exact(view("project-a", "status"), "project_status", { projectId: "project-a" });
    expect((await f.rpc(listing())).body.result.resources).toHaveLength(5);
  });

  it("better-auth: an archived project is listed and read like an active one; a registration ID or name is never resolved as a project", async () => {
    const f = await fixture("better-auth", { archived: true });
    await f.grant("reader", "project-b");
    const page = JSON.parse(await f.exact(ROOT, "project_list", {})) as Page;
    expect(page.items.map(item => [item.projectId, item.status])).toEqual([["project-b", "archived"]]);
    expect((await f.rpc(listing())).body.result).toEqual({ resources: [rootEntry, queueEntry, capacityEntry, ...entries(page.items)] });
    const status = JSON.parse(await f.exact(view("project-b", "status"), "project_status", { projectId: "project-b" }));
    expect(status).toMatchObject({ projectId: "project-b", status: "archived", compact: false, registrations: [{ registrationId: f.ids.b, launch: { executable: "node", args: ["server.js"] } }] });
    const worktrees = JSON.parse(await f.exact(view("project-b", "worktrees"), "project_worktrees", { projectId: "project-b" }));
    expect(worktrees).toMatchObject({ projectId: "project-b", registrations: [{ registrationId: f.ids.b, discovery: "complete" }] });
    // Valid project ID grammar, but no Knowledge project: the parent of a registration is never substituted.
    for (const segment of [f.ids.b, f.ids.loose, "beta-repo", "loose"]) {
      for (const kind of KINDS) {
        expect((await f.rpc(read(view(segment, kind)))).body, `${kind} ${segment}`).toEqual(rpcError(7, MISSING));
        expect(await f.api(OPERATIONS[kind], { projectId: segment })).toEqual({ status: 404, body: { error: MISSING } });
      }
    }
    expect(f.git.listTrees.mock.calls.map(([path]) => path)).toEqual(["/repo/beta-repo", "/repo/beta-repo"]);
  });

  it("open: only the exact URI reads; nothing is decoded, normalized, aliased, queried or resolved from a registration", async () => {
    const f = await fixture("open");
    // No view matches: answered under the describe witness as an unknown resource, and no view operation runs.
    const unknown = [`${ROOT}/`, `${ROOT}?cursor=abc`, `${ROOT}?limit=1`, `${ROOT}#top`, `${ROOT}/project-a`, `${ROOT}/project-a/`, `${ROOT}/project-a/status/`,
      `${ROOT}/project-a/status?compact=true`, `${ROOT}/project-a/worktrees#top`, `${ROOT}/./project-a/status`, `${ROOT}/project-a/../project-a/status`,
      `${ROOT}/project-a/Status`, `${ROOT}/project-a/WORKTREES`, `${ROOT}/project-a/status%2F`, `${ROOT}/project-a/compact`, `${ROOT}/project-a/storage`,
      "WORKTREE-SWITCHER://projects/project-a/status", "worktree-switcher://Projects/project-a/status", "worktree-switcher:///projects/project-a/status",
      "worktree-control://projects/project-a/status", "worktree-switcher://project", `${ROOT} `, ` ${ROOT}`, ` ${ROOT}/project-a/status`, `${ROOT}/project-a/status `,
      "worktree-switcher://capacity/", "worktree-switcher://tests/queue/", ""];
    // One raw segment between the prefix and the view reaches the operation's parse, which is its one validation.
    const invalid = [`${ROOT}/project%2Da/status`, `${ROOT}/%70roject-a/worktrees`, `${ROOT}//status`, `${ROOT}//worktrees`, `${ROOT}/-a/status`,
      `${ROOT}/project a/worktrees`, `${ROOT}/project-a%20/status`, `${ROOT}/project-a%2Fstatus/worktrees`, `${ROOT}/${"p".repeat(161)}/status`];
    // Conforming but absent, compared exactly: no case folding, no registration ID or name.
    const absent = [view("Project-A", "status"), view("PROJECT-A", "worktrees"), view(f.ids.a, "status"), view(f.ids.a, "worktrees"),
      view(f.ids.loose, "status"), view("alpha", "worktrees"), view("project-a.", "status")];
    for (const uri of unknown) {
      f.clearReleases();
      const reply = await f.rpc(read(uri, "u"));
      expect(reply.status, uri).toBe(200);
      expect(reply.body, uri).toEqual(rpcError("u", MISSING));
      expect(f.released(), uri).toEqual(["session.describe", "session.describe"]);
    }
    const segmentOf = (uri: string) => uri.slice(ROOT.length + 1, uri.lastIndexOf("/"));
    for (const uri of [...invalid, ...absent]) {
      const kind: Kind = uri.endsWith("/status") ? "status" : "worktrees";
      const http = await f.api(OPERATIONS[kind], { projectId: segmentOf(uri) });
      expect(http.status, uri).toBe(invalid.includes(uri) ? 400 : 404);
      if (invalid.includes(uri)) expect(http.body.error, uri).toMatchObject({ category: "invalid_request", reason: "invalid_project_id" });
      else expect(http.body.error, uri).toEqual(MISSING);
      f.clearReleases();
      const reply = await f.rpc(read(uri, "t"));
      expect(reply.status, uri).toBe(200);
      expect(reply.body, uri).toEqual(rpcError("t", http.body.error));
      // The view's own operation decided it, once, without the describe witness.
      expect(f.released(), uri).toEqual([OPERATIONS[kind]]);
    }
    expect(f.git.listTrees).not.toHaveBeenCalled();
    expect(f.placement.statusSummary).not.toHaveBeenCalled();
    // Positive control: the exact URIs read, without the describe witness.
    f.clearReleases();
    await f.exact(view("project-a", "status"), "project_status", { projectId: "project-a" });
    await f.exact(view("project-a", "worktrees"), "project_worktrees", { projectId: "project-a" });
    expect(f.released()).not.toContain("session.describe");
    expect(f.git.listTrees).toHaveBeenCalledTimes(2);
  });

  it("better-auth: a resource request that authentication, the origin check or the protocol refuses runs no project work and discovers nothing", async () => {
    const f = await fixture("better-auth");
    await f.grant("reader", "project-a");
    const connect = vi.spyOn(Server.prototype, "connect");
    f.clearReleases();
    for (const uri of [view("project-a", "worktrees"), view("project-a", "status"), ROOT]) {
      // Refused before any SDK pair or describe witness.
      const pairs = connect.mock.calls.length, releases = f.released().length;
      for (const [label, options] of [["no credential", { secret: null }], ["an unknown token", { secret: token("wts") }]] as const) {
        const reply = await f.rpc(read(uri), options);
        expect(reply, `${label} ${uri}`).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
        expect(reply.body).not.toHaveProperty("result");
      }
      const origin = await f.rpc(read(uri), { headers: { Origin: "http://evil.invalid" } });
      expect(origin, uri).toMatchObject({ status: 403, body: { error: { category: "forbidden", reason: "origin_forbidden" } } });
      expect(connect.mock.calls.length, uri).toBe(pairs);
      expect(f.released().length, uri).toBe(releases);
      // The SDK's own negotiation and protocol refusals: answered under the describe witness, never by a view.
      const accept = await f.rpc(read(uri), { headers: { Accept: "application/json" } });
      expect(accept.status, uri).toBe(406); expect(accept.body).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
      const version = await f.rpc(read(uri), { headers: { "Mcp-Protocol-Version": "1900-01-01" } });
      expect(version.status, uri).toBe(400); expect(version.body).toMatchObject({ jsonrpc: "2.0", error: { code: -32000 } });
      for (const body of [{ ...read(uri), jsonrpc: "1.0" }, { ...read(uri), params: { uri, _meta: 5 } }]) {
        const reply = await f.rpc(body);
        expect(reply.body, JSON.stringify(body)).not.toHaveProperty("result");
        expect(typeof reply.body.error?.code, JSON.stringify(body)).toBe("number");
        expect(reply.body.error.data?.category, JSON.stringify(body)).toBeUndefined();
      }
      // A notification is not a read: accepted and never dispatched.
      expect(await f.rpc({ jsonrpc: "2.0", method: "resources/read", params: { uri } })).toMatchObject({ status: 202, text: "" });
    }
    expect(f.released().filter(id => id !== "session.describe")).toEqual([]);
    expect(f.git.listTrees).not.toHaveBeenCalled();
    expect(f.placement.statusSummary).not.toHaveBeenCalled();
    // Positive control with the same envelope.
    await f.exact(view("project-a", "worktrees"), "project_worktrees", { projectId: "project-a" });
    expect(f.git.listTrees).toHaveBeenCalledTimes(2);
  });

  it.each(["open", "better-auth"] as const)("%s: targeted resource reads need neither session.describe nor the global project list", async mode => {
    // One project above the resolver's bound: session.describe and project.list fail on every transport.
    const f = await fixture(mode, { extraProjects: 999 });
    const described = await f.api("session.describe", {}), listed = await f.api("project.list", {});
    expect(described.status).not.toBe(200); expect(listed.status).not.toBe(200);
    // Templates answer under the describe witness: its refusal, before any JSON-RPC exchange.
    const tpl = await f.rpc(templates);
    expect({ status: tpl.status, body: tpl.body }).toEqual(described);
    // The listing and the root are project.list's own releases: its refusal as a JSON-RPC error, not the witness's.
    expect((await f.rpc(listing())).body).toEqual(rpcError(7, listed.body.error));
    expect((await f.rpc(read(ROOT))).body).toEqual(rpcError(7, listed.body.error));
    if (mode === "better-auth") {
      for (const kind of KINDS) {
        for (const projectId of ["project-a", "missing-project"]) expect((await f.rpc(read(view(projectId, kind)))).body, `${kind} ${projectId}`).toEqual(rpcError(7, MISSING));
      }
      expect(f.git.listTrees).not.toHaveBeenCalled();
      await f.grant("reader", "project-a");
    }
    f.clearReleases();
    for (const kind of KINDS) {
      const http = await f.api(OPERATIONS[kind], { projectId: "project-a" });
      expect(http.status, kind).toBe(200);
      const text = await f.exact(view("project-a", kind), TOOLS[kind], { projectId: "project-a" });
      expect(JSON.parse(text)).toEqual(http.body);
    }
    expect(f.released()).not.toContain("session.describe");
    expect(f.released()).not.toContain("project.list");
  }, 30_000);

  it("better-auth: a revocation or a registration remap while discovery waits releases no stale worktrees, and discovery runs once per read", async () => {
    const f = await fixture("better-auth");
    await f.grant("reader", "project-b");
    const connect = vi.spyOn(Server.prototype, "connect");
    const gate = deferred<unknown[]>(); f.gates.set("/repo/beta-repo", gate);
    const pending = f.rpc(read(view("project-b", "worktrees"), "w-1"));
    await vi.waitFor(() => expect(f.git.listTrees).toHaveBeenCalledTimes(1));
    await f.revoke();
    gate.resolve([tree("/repo/beta-repo")]);
    const revoked = await pending;
    expect(revoked.status).toBe(200);
    expect(revoked.body).toEqual(rpcError("w-1", MISSING));
    expect(revoked.text).not.toContain("/repo/beta-repo"); expect(revoked.text).not.toContain(f.ids.b);
    expect(f.git.listTrees).toHaveBeenCalledTimes(1); expect(connect).toHaveBeenCalledTimes(1);

    await f.grant("reader", "project-b");
    const moved = deferred<unknown[]>(); f.gates.set("/repo/beta-repo", moved);
    const remapping = f.rpc(read(view("project-b", "worktrees"), "w-2"));
    await vi.waitFor(() => expect(f.git.listTrees).toHaveBeenCalledTimes(2));
    await f.reparent(f.ids.b, "project-a");
    moved.resolve([tree("/repo/beta-repo")]);
    const remapped = await remapping;
    expect(remapped.body).toEqual(rpcError("w-2", answer("conflict", 409, "resource_changed")));
    expect(remapped.text).not.toContain("/repo/beta-repo"); expect(remapped.text).not.toContain(f.ids.b);
    expect(f.git.listTrees).toHaveBeenCalledTimes(2); expect(connect).toHaveBeenCalledTimes(2);
    f.gates.delete("/repo/beta-repo");
    // The registration now belongs to a project this agent cannot read; project-b has none left.
    expect(JSON.parse(await f.exact(view("project-b", "worktrees"), "project_worktrees", { projectId: "project-b" })))
      .toEqual({ projectId: "project-b", registrations: [], registrationsTruncated: false });
    expect((await f.rpc(read(view("project-a", "worktrees")))).body).toEqual(rpcError(7, MISSING));
    expect(f.git.listTrees.mock.calls.map(([path]) => path).filter(path => path === "/repo/beta-repo")).toHaveLength(2);
  });

  it.each(["maintenance", "the MCP listener closing alone"] as const)("better-auth: %s while a worktrees resource read discovers answers only listener_closed after one discovery, then the read recovers", async closure => {
    const f = await fixture("better-auth");
    await f.grant("reader", "project-a");
    f.clearReleases();
    // The read's one discovery signals its start and waits; nothing polls for it.
    const discovering = deferred<void>(), gate = deferred<unknown[]>();
    f.git.listTrees.mockImplementationOnce(() => { discovering.resolve(); return gate.promise; });
    const pending = f.rpc(read(view("project-a", "worktrees"), "closed"));
    await discovering.promise;
    // Maintenance closes every listener boundary and the release policy with it; the listener alone leaves the policy eligible.
    if (closure === "maintenance") f.state.maintenance = true; else f.state.mcpOpen = false;
    gate.resolve([tree("/repo/alpha")]);
    const reply = await pending;
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(rpcError("closed", answer("unauthenticated", 401, "listener_closed", "reauthenticate")));
    // The refusal alone: no contents, no discovered tree, no registration.
    expect(reply.body).not.toHaveProperty("result");
    for (const stale of ["\"result\"", "contents", "/repo/alpha", f.ids.a]) expect(reply.text).not.toContain(stale);
    expect(f.git.listTrees.mock.calls.map(([path]) => path)).toEqual(["/repo/alpha"]);
    expect(f.released()).toEqual(["project.worktrees"]);
    // Reopened, the same read answers the current worktrees, discovering once more for the read and once for the tool.
    if (closure === "maintenance") f.state.maintenance = false; else f.state.mcpOpen = true;
    const text = await f.exact(view("project-a", "worktrees"), "project_worktrees", { projectId: "project-a" });
    expect(JSON.parse(text)).toMatchObject({ projectId: "project-a", registrations: [{ registrationId: f.ids.a, discovery: "complete" }] });
    expect(f.git.listTrees).toHaveBeenCalledTimes(3);
  });

  type Staged = "status" | "worktrees" | "root" | "listing";
  const bodyOf = (kind: Staged) => kind === "listing" ? listing() : read(kind === "root" ? ROOT : view("project-a", kind));
  const staged: readonly (readonly [string, Staged, (f: Fixture) => void, { reason: string }])[] = [
    ["a status read, revoked", "status", f => { f.revokeNow(); }, MISSING],
    ["a status read, raised to operator", "status", f => { f.revokeNow(); f.grantNow("operator", "project-a"); }, CHANGED],
    ["a status read, its registration remapped", "status", f => { f.reparentNow(f.ids.a, "project-b"); }, CHANGED],
    ["a worktrees read, revoked", "worktrees", f => { f.revokeNow(); }, MISSING],
    ["a worktrees read, its registration remapped", "worktrees", f => { f.reparentNow(f.ids.a, "project-b"); }, answer("conflict", 409, "resource_changed")],
    ["the root read, a project granted", "root", f => { f.grantNow("reader", "project-b"); }, CHANGED],
    ["the listing, a project granted", "listing", f => { f.grantNow("reader", "project-b"); }, CHANGED],
    ["the listing, revoked", "listing", f => { f.revokeNow(); }, CHANGED],
  ];
  it.each(staged)("better-auth: %s after the SDK staged its answer writes only the final decision, never the staged content", async (_label, kind, change, expected) => {
    const f = await fixture("better-auth");
    await f.grant("reader", "project-a");
    const connect = vi.spyOn(Server.prototype, "connect");
    const sent = onStaged(async () => { await f.admission.run(() => change(f)); });
    const reply = await f.rpc(bodyOf(kind));
    // The SDK built and buffered a complete answer of the old authority...
    const answers = sent.filter(message => "result" in message);
    expect(answers).toHaveLength(1);
    const stagedResult = JSON.stringify(answers[0].result);
    // A listing names the project's URIs; a read's text carries its registration.
    const marker = kind === "listing" ? view("project-a", "status") : f.ids.a;
    expect(stagedResult).toContain(kind === "listing" ? "\"resources\"" : "\"contents\"");
    expect(stagedResult).toContain(marker);
    // ...but only the fresh decision's refusal reaches the caller, with none of it.
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(rpcError(7, expected));
    expect(reply.text).not.toContain(marker); expect(reply.text).not.toContain("\"result\"");
    expect(connect).toHaveBeenCalledTimes(1);
    expect(f.git.listTrees).toHaveBeenCalledTimes(kind === "worktrees" ? 1 : 0);
    // A new request answers the current authority.
    const fresh = await f.rpc(bodyOf(kind));
    if (expected.reason === "resource_not_found") expect(fresh.body).toEqual(rpcError(7, MISSING));
    else {
      expect(fresh.body).not.toHaveProperty("error");
      expect(JSON.stringify(fresh.body.result)).not.toBe(stagedResult);
    }
  });

  it("open: a worktrees resource releases at most its bound, an oversized DTO is a JSON-RPC refusal without contents, and no read discovers twice", async () => {
    const f = await fixture("open", { trees: 70 });
    const text = await f.exact(view("project-a", "worktrees"), "project_worktrees", { projectId: "project-a" });
    const dto = JSON.parse(text) as { registrations: { registrationId: string; discovery: string; worktrees: unknown[]; worktreesTruncated: boolean }[] };
    expect(dto.registrations).toEqual([expect.objectContaining({ registrationId: f.ids.a, discovery: "complete", worktreesTruncated: true })]);
    expect(dto.registrations[0].worktrees).toHaveLength(MAX_PROJECT_WORKTREES);
    // Only the allowlisted tree fields are released.
    expect(text).not.toContain("private");
    expect(f.git.listTrees).toHaveBeenCalledTimes(2);
    expect(f.git.worktreeDirty.mock.calls.length).toBeLessThanOrEqual(2 * MAX_PROJECT_WORKTREES);

    const g = await fixture("open", { trees: 70, limits: { responseBytes: 4096 } });
    const big = await g.rpc(read(view("project-a", "worktrees"), "big"));
    expect(big.status).toBe(200);
    expect(big.body).toMatchObject({ jsonrpc: "2.0", id: "big", error: { code: -32000, message: "response_too_large", data: { category: "payload_too_large", reason: "response_too_large" } } });
    expect(big.body).not.toHaveProperty("result");
    expect(big.text).not.toContain("/repo/alpha");
    expect(g.git.listTrees).toHaveBeenCalledTimes(1);
    // The tool answers the same public error as its own result.
    expect(await g.tool("project_worktrees", { projectId: "project-a" })).toMatchObject({ isError: true, structuredContent: { error: big.body.error.data } });
    expect(g.git.listTrees).toHaveBeenCalledTimes(2);
    // A view within the bound still reads.
    await g.exact(view("project-a", "status"), "project_status", { projectId: "project-a" });
    expect(g.git.listTrees).toHaveBeenCalledTimes(2);
  });
});
