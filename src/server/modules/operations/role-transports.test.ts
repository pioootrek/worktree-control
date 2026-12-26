// test-tier: heavy (network listeners, durable SQLite stores)
import { BACKUP_TOOLS } from "@/server/transports/backup-expectations-fixture";
import { CAPACITY_TOOLS, DIAGNOSTIC_TOOLS, RUNTIME_LOGS_TOOLS, STORAGE_TOOLS } from "@/server/transports/system-expectations-fixture";
import { TEST_RUN_TOOLS } from "@/server/transports/test-run-expectations-fixture";
import { USER_BACKUP_TOOLS } from "@/server/transports/user-backup-expectations-fixture";
import { VAULT_ACCOUNT_TOOLS } from "@/server/transports/vault-expectations-fixture";
import { REMOTE_TOOLS } from "@/server/transports/remote-expectations-fixture";
import { CONFIG_TOOLS, PROFILE_TOOLS, TEST_CONFIG_TOOLS } from "./configuration-expectations-fixture";
import { createServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { listenAdminSocket } from "@/server/admin-socket";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { IdentityService } from "@/server/modules/identity";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { createOperationsHttp, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { createOperationsMcp, isFullAuthorityTool, OPERATIONS_MCP_TOOLS } from "@/server/transports/operations-mcp";
import { FRESH_LOGIN_WINDOW_MS, ROLE_LIST_LIMIT } from "@/shared/contracts/operations";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { isReleasedRoleResult, ROLE_OPERATION_IDS } from "./index";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { EXPECTED_KNOWLEDGE_AGENT_TOOLS } from "./knowledge-expectations-fixture";

/**
 * D3-1b on every authenticated transport: `role.list`, `role.grant`,
 * `role.revoke`, `admin_role.grant` and `admin_role.revoke` through the real
 * composition (registry, runner, verifiers, grants and retention) on the API
 * listener (bearer and provider cookie), the real admin socket (unix), the
 * worker listener and the request-scoped MCP adapter (`M†`). Synthetic
 * accounts in isolated temporary paths. Grant rows written here only seed the
 * authority of the caller under test; every grant under test is written by
 * the operation itself.
 */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.restoreAllMocks();
});

const ORIGIN = "https://controller.test";
const ROLE_TOOLS = ["admin_role_grant", "admin_role_revoke", "role_grant", "role_list", "role_revoke"];
/**
 * D3-2b and D3-2c: every Knowledge tool but the M† knowledge_approve_memory, the five attachment tools included
 * (independent fixture), the project reads with the six project and registration mutations of D3-3b (none M†), the
 * project wait after project_status (D3-3c, not M†), and describe.
 */
const ORDINARY_TOOLS = [...BACKUP_TOOLS, ...CAPACITY_TOOLS, "claim_acquire", "claim_release", "claim_renew", ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_AGENT_TOOLS, ...PROFILE_TOOLS, "project_archive", "project_create", "project_list",
  "project_restore", "project_status", "project_wait", "project_worktrees", "registration_attach", "registration_detach", "registration_move", ...REMOTE_TOOLS,
  // D3-5: the five runtime tools; no claim_force_release or runtime_force_stop on MCP.
  "runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch", ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_ACCOUNT_TOOLS];
const REVISION = /^(?:0|[0-9a-f]{32})$/;
type Reply = { status: number; body: Record<string, unknown>; headers: IncomingMessage["headers"] };
type Row = Record<string, unknown>;
type Listener = "api" | "unix" | "worker";
const error = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ error: { category, status, reason, retry, effect } });
const notEnabled = (effect: string | null) => error("unavailable", 503, "accounts_not_enabled", "none", effect);
const mutation = (id: string) => id !== "role.list";
const inputs: Record<string, Record<string, unknown>> = {
  "role.list": { projectId: "project-a" },
  "role.grant": { projectId: "project-a", accountId: "someone", role: "reader", expectedRevision: "0" },
  "role.revoke": { projectId: "project-a", accountId: "someone", role: "reader", expectedRevision: "0" },
  "admin_role.grant": { accountId: "someone", expectedRevision: "0" },
  "admin_role.revoke": { accountId: "someone", expectedRevision: "0" },
};
const toolOf = (id: string) => OPERATIONS_MCP_TOOLS.find(tool => tool.operation === id)!.name;

/**
 * D1c-2: the coordination lifecycle is MCP protocol only (initialize opens, DELETE closes, an empty request renews) and
 * never a tool. These exact three IDs, each present on `mcp`, are the only registry entries without a descriptor; no
 * descriptor names a `coordination.*` operation or a `coordination` tool.
 */
const PROTOCOL_ONLY_ON_MCP = Object.freeze(["coordination.close", "coordination.open", "coordination.renew"]);
function expectCatalogueIsRegistryWithoutProtocol(onMcp: readonly string[]): void {
  for (const id of PROTOCOL_ONLY_ON_MCP) expect(onMcp, id).toContain(id);
  expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("coordination.") || tool.name.startsWith("coordination"))).toEqual([]);
  expect(OPERATIONS_MCP_TOOLS.map(tool => tool.operation)).toEqual(onMcp.filter(id => !PROTOCOL_ONLY_ON_MCP.includes(id)));
  expect(onMcp).toHaveLength(OPERATIONS_MCP_TOOLS.length + PROTOCOL_ONLY_ON_MCP.length);
}

async function world(mode: Mode) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  const composed = buildOperationsRuntime(f.runtimeOptions());
  if (!composed.supported) throw new Error("expected a supported mode");
  const sessions = new Map<string, VerifiedProviderSession>();
  const counts = { mint: 0 };
  const runtime: OperationsHttpRuntime = {
    ...composed,
    mint: async (...args: Parameters<typeof composed.mint>) => { counts.mint++; return composed.mint(...args); },
    resolveSession: headers => {
      const cookie = headers.get("cookie") ?? "", prefix = `${SESSION_COOKIE}=`;
      const session = cookie.startsWith(prefix) ? sessions.get(cookie.slice(prefix.length)) : undefined;
      return { result: Promise.resolve(session ? { session } : null), settled: Promise.resolve() } as unknown as ReturnType<typeof composed.resolveSession>;
    },
  };
  const servers = {} as Record<Listener | "mcp", HttpServer>;
  const listen = async (name: Listener | "mcp", handler: (request: IncomingMessage, response: ServerResponse) => void) => {
    const server = createServer(handler);
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    servers[name] = server;
  };
  for (const listener of ["api", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime, listener, ...(listener === "api" ? { cookieBoundary: { origin: ORIGIN, cookieBytes: 8192 } } : {}) });
    await listen(listener, (request, response) => { void adapter.handle(request, response); });
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); });
  }
  const mcp = createOperationsMcp({ runtime });
  await listen("mcp", (request, response) => { void mcp.handle(request, response); });
  cleanups.push(async () => { mcp.stop(); await mcp.drain(); });
  const socketPath = join(f.root, "admin.sock"), legacy = vi.fn();
  const admin = await listenAdminSocket(socketPath, legacy, runtime);
  cleanups.push(() => admin.close());

  const send = (target: { port: number } | { socketPath: string }, path: string, body: string, headers: Record<string, string> | string[]) => {
    let call!: ReturnType<typeof httpRequest>;
    const reply = new Promise<Reply>((resolve, reject) => {
      call = httpRequest({ ...("socketPath" in target ? { socketPath: target.socketPath } : { host: "127.0.0.1", port: target.port }), path, method: "POST", headers }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try { resolve({ status: response.statusCode!, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }); } catch (cause) { reject(cause); }
        });
      });
      call.on("error", reject); call.end(body);
    });
    void reply.catch(() => undefined);
    return { call, reply };
  };
  const port = (name: Listener | "mcp") => (servers[name].address() as AddressInfo).port;
  const post = (listener: Listener, operation: string, input: unknown, options: { secret?: string; cookie?: string; key?: string } = {}) => {
    const headers = {
      "Content-Type": "application/json",
      ...(options.secret ? { Authorization: `Bearer ${options.secret}` } : {}),
      ...(options.cookie ? { Host: "controller.test", Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${options.cookie}` } : {}),
      ...(options.key !== undefined ? { "Idempotency-Key": options.key } : {}),
    };
    const body = JSON.stringify(input);
    return (listener === "unix" ? send({ socketPath }, `/api/operations/${operation}`, body, headers) : send({ port: port(listener) }, `/api/operations/${operation}`, body, headers)).reply;
  };
  const mcpHeaders = (secret?: string): Record<string, string> => ({ "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) });
  const call = (name: string, args: unknown, secret?: string, id = 7) =>
    send({ port: port("mcp") }, "/mcp/operations", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }), mcpHeaders(secret)).reply;
  const client = async (secret?: string) => {
    const c = new Client({ name: "roles", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port("mcp")}/mcp/operations`), { requestInit: { headers: secret ? { Authorization: `Bearer ${secret}` } : {} } }));
    return c;
  };
  /** A human with a fresh provider session behind cookie `c-<id>`: an installation admin, or holding the given project roles. */
  const person = async (id: string, options: { admin?: boolean; roles?: ReadonlyArray<[role: string, projectId: string]> } = {}) => {
    const h = await f.human(id, options.roles ?? []);
    if (options.admin) await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW)); });
    sessions.set(`c-${id}`, h.session);
    return `c-${id}`;
  };
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  /** Everything a role operation could write: grants, retention records and audit events. */
  const durable = async () => ({
    grants: await all("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY account_id,role,project_id"),
    records: await f.records(),
    audit: await all("SELECT id,event_type FROM controller_audit_events ORDER BY id"),
    usage: await all("SELECT id,last_used_at FROM principal_credentials ORDER BY id"),
  });
  const used = vi.spyOn(f.store, "recordCredentialUsed");
  const legacyAuthentication = vi.spyOn(IdentityService.prototype, "authenticateBearer");
  /** The project's current revision, as `role.list` releases it to the unix operator. */
  const revision = async (projectId = "project-a") => {
    const listed = await post("unix", "role.list", { projectId });
    expect(listed.status).toBe(200);
    return (listed.body as { revision: string }).revision;
  };
  const adminRevision = async (accountId: string) => {
    const detail = await post("unix", "account.get", { accountId });
    expect(detail.status).toBe(200);
    return (detail.body as { account: { adminRevision: string } }).account.adminRevision;
  };
  return { f, composed, runtime, counts, legacy, post, call, client, person, all, durable, used, legacyAuthentication, revision, adminRevision, sessions };
}
type World = Awaited<ReturnType<typeof world>>;

function mcpError(reply: Reply): unknown {
  const body = reply.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: { error?: unknown } } };
  if (body.error) return { error: body.error.data };
  return body.result?.isError ? body.result.structuredContent : undefined;
}

/** No role-shaped write, no credential use and no legacy path. */
async function unchanged(w: World, before: Awaited<ReturnType<World["durable"]>>) {
  expect(await w.durable()).toEqual(before);
  expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled(); expect(w.legacy).not.toHaveBeenCalled();
}

describe("role operations: routing and the MCP catalogue", () => {
  it("declares one M† descriptor per role operation, in the registry's order, mutations with the reserved key", async () => {
    const w = await world("open");
    expectCatalogueIsRegistryWithoutProtocol(w.composed.registry.idsOn("mcp"));
    expect(ROLE_OPERATION_IDS.map(toolOf)).toEqual(ROLE_TOOLS);
    for (const id of ROLE_OPERATION_IDS) {
      const tool = OPERATIONS_MCP_TOOLS.find(each => each.operation === id)!;
      expect(isFullAuthorityTool(tool), id).toBe(true);
      expect(Object.keys(tool.inputSchema.properties).includes("idempotencyKey"), id).toBe(mutation(id));
      expect(tool.inputSchema.additionalProperties, id).toBe(false);
      // Every advertised input the operation's own parse accepts: the descriptor names exactly its fields.
      expect(Object.keys(tool.inputSchema.properties).filter(key => key !== "idempotencyKey").sort(), id)
        .toEqual(id === "role.list" ? ["cursor", "limit", "projectId"] : Object.keys(inputs[id]).sort());
      expect(() => w.composed.registry.get(id)!.parse(inputs[id]), id).not.toThrow();
    }
    const list = OPERATIONS_MCP_TOOLS.find(each => each.operation === "role.list")!.inputSchema.properties as Record<string, { maximum?: number }>;
    expect(ROLE_LIST_LIMIT).toBe(20);
    expect(list.limit?.maximum).toBe(ROLE_LIST_LIMIT);
  });

  it("routes the five exact paths on API and unix, never on the worker listener, and refuses near-miss paths as not found", async () => {
    const w = await world("token"), before = await w.durable();
    for (const id of ROLE_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id], { secret: w.f.installationSecret }), id).toMatchObject({ status: 503, body: notEnabled(mutation(id) ? "not_started" : null) });
      expect(await w.post("unix", id, inputs[id]), id).toMatchObject({ status: 503, body: notEnabled(mutation(id) ? "not_started" : null) });
      const mints = w.counts.mint;
      expect(await w.post("worker", id, inputs[id], { secret: w.f.installationSecret }), id).toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
      expect(w.counts.mint, id).toBe(mints);
    }
    for (const path of ["role.List", "role.list/", "roles.list", "role", "admin-role.grant", "admin_role", "adminrole.grant", "role.grant%2f", "admin_role..revoke", "role.set"]) {
      for (const listener of ["api", "unix"] as const) {
        expect(await w.post(listener, path, {}, { secret: listener === "api" ? w.f.installationSecret : undefined }), `${listener} ${path}`)
          .toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
      }
    }
    await unchanged(w, before);
  });
});

describe("role operations outside better-auth mode (OPEN-19)", () => {
  it.each(["open", "token"] as const)("%s: the full-authority caller sees the M† tools and every transport answers accounts_not_enabled; input and key refusals come first", async mode => {
    const w = await world(mode), secret = mode === "token" ? w.f.installationSecret : undefined;
    const before = await w.durable();
    const tools = (await (await w.client(secret)).listTools()).tools.map(tool => tool.name);
    for (const name of ROLE_TOOLS) expect(tools).toContain(name);
    for (const id of ROLE_OPERATION_IDS) {
      const effect = mutation(id) ? "not_started" : null;
      for (const listener of ["api", "unix"] as const) {
        const options = { secret: listener === "api" ? secret : undefined };
        expect(await w.post(listener, id, inputs[id], options), `${listener} ${id}`).toMatchObject({ status: 503, body: notEnabled(effect) });
        if (mutation(id)) expect(await w.post(listener, id, inputs[id], { ...options, key: `k-${listener}` }), `${listener} ${id} keyed`).toMatchObject({ status: 503, body: notEnabled("not_started") });
      }
      expect(mcpError(await w.call(toolOf(id), inputs[id], secret)), `mcp ${id}`).toEqual(notEnabled(effect));
      if (mutation(id)) expect(mcpError(await w.call(toolOf(id), { ...inputs[id], idempotencyKey: "k-mcp" }, secret)), `mcp ${id} keyed`).toEqual(notEnabled("not_started"));
    }
    // Invalid input and a malformed key keep their precedence over the mode gate, on every transport.
    const invalid = (effect: string | null) => ({ status: 400, body: { error: { category: "invalid_request", status: 400, effect } } });
    const bad: Array<[string, Record<string, unknown>]> = [
      ["role.grant", { ...inputs["role.grant"], role: "admin" }], ["role.grant", { ...inputs["role.grant"], expectedRevision: "ABC" }],
      ["role.revoke", { ...inputs["role.revoke"], extra: 1 }], ["admin_role.grant", { accountId: "someone" }], ["admin_role.revoke", { accountId: "../x", expectedRevision: "0" }],
      ["role.list", { projectId: "project-a", limit: ROLE_LIST_LIMIT + 1 }], ["role.list", { projectId: "project-a", cursor: "" }], ["role.list", {}],
    ];
    for (const [id, input] of bad) {
      const effect = mutation(id) ? "not_started" : null;
      expect(await w.post("api", id, input, { secret }), `api ${id} ${JSON.stringify(input)}`).toMatchObject(invalid(effect));
      expect(await w.post("unix", id, input), `unix ${id} ${JSON.stringify(input)}`).toMatchObject(invalid(effect));
      expect(mcpError(await w.call(toolOf(id), input, secret)), `mcp ${id} ${JSON.stringify(input)}`).toMatchObject({ error: { category: "invalid_request", status: 400, effect } });
    }
    expect(await w.post("unix", "role.grant", inputs["role.grant"], { key: "not a key" })).toMatchObject({ status: 400, body: error("invalid_request", 400, "invalid_idempotency_key", "none", "not_started") });
    expect(mcpError(await w.call("admin_role_grant", { ...inputs["admin_role.grant"], idempotencyKey: "not a key" }, secret)))
      .toEqual(error("invalid_request", 400, "invalid_idempotency_key", "none", "not_started"));
    // A key on the read is refused: reads retain nothing.
    expect((await w.post("unix", "role.list", inputs["role.list"], { key: "k" })).status).toBe(400);
    await unchanged(w, before);
  });

  it("token: a forged installation bearer is unauthenticated before the mode gate, on the API and MCP", async () => {
    const w = await world("token"), before = await w.durable();
    const forged = `${w.f.installationSecret.slice(0, -4)}AAAA`;
    for (const id of ROLE_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id], { secret: forged }), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(await w.call(toolOf(id), inputs[id], forged), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    }
    await unchanged(w, before);
  });
});

describe("role operations in better-auth mode", () => {
  it("a fresh admin grants a project role to an agent, which then writes through knowledge.create_thread; the revoke denies it again", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.agent("bot");
    const bot = w.f.agents.get("bot")!;
    const thread = { projectId: "project-a", title: "From the agent", body: "Written after the grant." };
    // Before the grant the agent holds nothing on the project, which is invisible to it.
    const invisible = error("not_found", 404, "resource_not_found", "none", "not_started");
    expect(await w.post("api", "knowledge.create_thread", thread, { secret: bot, key: "t-0" })).toMatchObject({ status: 404, body: invisible });
    const listed = await w.post("api", "role.list", { projectId: "project-a" }, { cookie: ada });
    expect(listed.status).toBe(200); expect(listed.headers["cache-control"]).toBe("no-store");
    expect(isReleasedRoleResult("role.list", listed.body)).toBe(true);
    const start = (listed.body as { revision: string }).revision;
    expect(start).toMatch(REVISION);
    expect(listed.body).toMatchObject({ projectId: "project-a", nextCursor: null });
    const granted = await w.post("api", "role.grant", { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: start }, { cookie: ada, key: "g-1" });
    expect(granted.status).toBe(200); expect(isReleasedRoleResult("role.grant", granted.body)).toBe(true);
    expect(granted.body).toEqual({ projectId: "project-a", accountId: "bot", role: "operator", granted: true, changed: true, revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
    const next = (granted.body as { revision: string }).revision;
    expect(next).not.toBe(start);
    // The retained answer replays; the same key for another request conflicts.
    expect(await w.post("api", "role.grant", { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: start }, { cookie: ada, key: "g-1" })).toMatchObject({ status: 200, body: granted.body });
    expect(await w.post("api", "role.grant", { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: start }, { cookie: ada, key: "g-1" }))
      .toMatchObject({ status: 409, body: { error: { category: "conflict", reason: "idempotency_conflict", effect: "not_started" } } });
    // Unkeyed, the old revision is stale: a conflict before any write.
    const before = await w.durable();
    expect(await w.post("api", "role.grant", { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: start }, { cookie: ada }))
      .toMatchObject({ status: 409, body: { error: { category: "conflict", reason: "role_revision_conflict", effect: "not_started" } } });
    expect(await w.durable()).toEqual(before);
    const item = ((await w.post("api", "role.list", { projectId: "project-a" }, { cookie: ada })).body as { items: Row[] }).items.find(each => each.accountId === "bot");
    expect(item).toEqual({ accountId: "bot", kind: "agent", status: "active", roles: ["operator"] });
    // The granted role is live authority for the agent's own write.
    const written = await w.post("api", "knowledge.create_thread", thread, { secret: bot, key: "t-1" });
    expect(written.status).toBe(200);
    expect(written.body).toMatchObject({ thread: { projectId: "project-a", title: "From the agent", createdBy: "bot" } });
    const revoked = await w.post("api", "role.revoke", { projectId: "project-a", accountId: "bot", role: "operator", expectedRevision: next }, { cookie: ada, key: "r-1" });
    expect(revoked.status).toBe(200); expect(isReleasedRoleResult("role.revoke", revoked.body)).toBe(true);
    expect(revoked.body).toMatchObject({ projectId: "project-a", accountId: "bot", role: "operator", granted: false, changed: true });
    // After the revoke a new write is denied as before the grant.
    expect(await w.post("api", "knowledge.create_thread", { ...thread, title: "After the revoke" }, { secret: bot, key: "t-2" })).toMatchObject({ status: 404, body: invisible });
    expect((await w.f.threads()).map(row => row.title)).toEqual(["From the agent"]);
    expect(await w.all("SELECT role FROM account_grants WHERE account_id='bot'")).toEqual([]);
    expect(JSON.stringify([listed.body, granted.body, revoked.body])).not.toContain(bot.slice(4));
    expect(JSON.stringify([listed.body, granted.body, revoked.body])).not.toMatch(/verifier|tokenPrefix|lastUsed|sessionId|subject|grantedAt|granted_at/);
    expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled();
  });

  it("the admin role: granted to a human at account.get's revision, refused for an agent, and the last admin is protected except for the operator", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("eve");
    await w.f.agent("bot");
    const eveRevision = await w.adminRevision("eve");
    expect(eveRevision).toMatch(REVISION);
    const granted = await w.post("api", "admin_role.grant", { accountId: "eve", expectedRevision: eveRevision }, { cookie: ada, key: "a-1" });
    expect(granted.status).toBe(200); expect(isReleasedRoleResult("admin_role.grant", granted.body)).toBe(true);
    expect(granted.body).toEqual({ projectId: null, accountId: "eve", role: "admin", granted: true, changed: true, revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(await w.adminRevision("eve")).toBe((granted.body as { revision: string }).revision);
    // The stale revision conflicts; the recipient must be a human.
    expect(await w.post("api", "admin_role.grant", { accountId: "eve", expectedRevision: eveRevision }, { cookie: ada }))
      .toMatchObject({ status: 409, body: { error: { reason: "role_revision_conflict", effect: "not_started" } } });
    expect(await w.post("api", "admin_role.grant", { accountId: "bot", expectedRevision: await w.adminRevision("bot") }, { cookie: ada }))
      .toMatchObject({ status: 400, body: error("invalid_request", 400, "invalid_role_recipient", "none", "not_started") });
    expect(await w.all("SELECT account_id FROM account_grants WHERE role='admin' ORDER BY account_id")).toEqual([{ account_id: "ada" }, { account_id: "eve" }]);
    // Two admins: ada revokes eve's admin role.
    const revoked = await w.post("api", "admin_role.revoke", { accountId: "eve", expectedRevision: await w.adminRevision("eve") }, { cookie: ada });
    expect(revoked).toMatchObject({ status: 200, body: { projectId: null, accountId: "eve", role: "admin", granted: false, changed: true } });
    // Now ada is the last admin: she may not revoke herself; the live operator may.
    expect(await w.post("api", "admin_role.revoke", { accountId: "ada", expectedRevision: await w.adminRevision("ada") }, { cookie: ada }))
      .toMatchObject({ status: 409, body: { error: { category: "conflict", reason: "last_admin", effect: "not_started" } } });
    const operator = await w.post("unix", "admin_role.revoke", { accountId: "ada", expectedRevision: await w.adminRevision("ada") }, { key: "op-1" });
    expect(operator).toMatchObject({ status: 200, body: { projectId: null, accountId: "ada", role: "admin", granted: false, changed: true } });
    expect(await w.all("SELECT account_id FROM account_grants WHERE role='admin'")).toEqual([]);
    // With the role gone, ada's cookie lost the authority for every role operation: the project is invisible to her,
    // and the installation operations are forbidden. Nothing is reserved for her keys.
    for (const id of ROLE_OPERATION_IDS) {
      const input = id === "role.list" ? inputs[id] : { ...inputs[id], accountId: "eve" };
      const effect = mutation(id) ? "not_started" : null;
      expect(await w.post("api", id, input, { cookie: ada, ...(mutation(id) ? { key: `after-${id}` } : {}) }), id).toMatchObject(id.startsWith("admin_role.")
        ? { status: 403, body: error("forbidden", 403, "permission_denied", "none", effect) }
        : { status: 404, body: error("not_found", 404, "resource_not_found", "none", effect) });
    }
    expect(await w.f.records()).toEqual(["a-1 account:ada completed", "op-1 operator completed"]);
  });

  it("concurrent last-admin revocations: exactly one of two admins revoking each other succeeds", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true }), eve = await w.person("eve", { admin: true });
    const [adaRevision, eveRevision] = [await w.adminRevision("ada"), await w.adminRevision("eve")];
    const replies = await Promise.all([
      w.post("api", "admin_role.revoke", { accountId: "eve", expectedRevision: eveRevision }, { cookie: ada }),
      w.post("api", "admin_role.revoke", { accountId: "ada", expectedRevision: adaRevision }, { cookie: eve }),
    ]);
    const succeeded = replies.filter(reply => reply.status === 200), refused = replies.filter(reply => reply.status !== 200);
    expect(succeeded).toHaveLength(1); expect(refused).toHaveLength(1);
    // The loser is refused before its write: the last admin, a moved revision, or a revoked caller.
    expect(refused[0]!.body).toMatchObject({ error: { effect: "not_started" } });
    expect(["last_admin", "role_revision_conflict", "permission_denied"]).toContain((refused[0]!.body as { error: { reason: string } }).error.reason);
    expect(await w.all("SELECT account_id FROM account_grants WHERE role='admin'")).toHaveLength(1);
  });

  it("a project maintainer manages its own project's roles only; it never reaches another project or the admin role", async () => {
    const w = await world("better-auth");
    const max = await w.person("max", { roles: [["maintainer", "project-a"]] });
    await w.f.agent("bot");
    const start = await w.revision("project-a");
    const granted = await w.post("api", "role.grant", { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: start }, { cookie: max });
    expect(granted).toMatchObject({ status: 200, body: { projectId: "project-a", accountId: "bot", role: "reader", granted: true, changed: true } });
    const before = await w.durable();
    // Another project: no data, no write.
    for (const [id, input] of [["role.list", { projectId: "project-b" }], ["role.grant", { projectId: "project-b", accountId: "bot", role: "reader", expectedRevision: await w.revision("project-b") }]] as const) {
      const reply = await w.post("api", id, input, { cookie: max });
      expect(reply, id).toMatchObject({ status: 404, body: error("not_found", 404, "resource_not_found", "none", mutation(id) ? "not_started" : null) });
      expect(Object.keys(reply.body), id).toEqual(["error"]);
    }
    // The installation admin role is never authorized by a project roles:manage.
    expect(await w.post("api", "admin_role.grant", { accountId: "max", expectedRevision: await w.adminRevision("max") }, { cookie: max }))
      .toMatchObject({ status: 403, body: error("forbidden", 403, "permission_denied", "none", "not_started") });
    expect(await w.durable()).toEqual(before);
  });

  it("a stale admin may list but not grant or revoke; the unix operator is exempt", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.agent("bot");
    const start = await w.revision();
    w.f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    const stale = error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started");
    const before = await w.durable();
    expect(await w.post("api", "role.grant", { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: start }, { cookie: ada })).toMatchObject({ status: 403, body: stale });
    expect(await w.post("api", "role.revoke", { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: start }, { cookie: ada, key: "k" })).toMatchObject({ status: 403, body: stale });
    expect(await w.post("api", "admin_role.grant", { accountId: "ada", expectedRevision: await w.adminRevision("ada") }, { cookie: ada })).toMatchObject({ status: 403, body: stale });
    expect(await w.durable()).toEqual(before);
    expect((await w.post("api", "role.list", { projectId: "project-a" }, { cookie: ada })).status).toBe(200);
    expect(await w.post("unix", "role.grant", { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: start })).toMatchObject({ status: 200, body: { granted: true } });
  });

  it("an agent: masked while its stored grants are invalid, human_only once a valid grant makes the project visible; never listed on MCP, and a direct M† call is answered like an unknown tool without reaching the operation", async () => {
    const w = await world("better-auth");
    // Two stored grants an agent may not hold: maintainer and admin are human-only roles, so
    // effectivePermissions ignores both rows. They stay stored through both phases.
    await w.f.agent("bot", [["maintainer", "project-a"]]);
    const bot = w.f.agents.get("bot")!;
    await w.f.admitted(() => { w.f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('bot','admin','installation',NULL,?)").run(iso(NOW)); });
    const botGrants = () => w.all("SELECT account_id,role,scope_kind,project_id FROM account_grants WHERE account_id='bot' ORDER BY role,project_id");
    const invalid = [
      { account_id: "bot", role: "admin", scope_kind: "installation", project_id: null },
      { account_id: "bot", role: "maintainer", scope_kind: "project", project_id: "project-a" },
    ];
    expect(await botGrants()).toEqual(invalid);
    const humanOnly = (effect: string | null) => ({ status: 403, body: error("forbidden", 403, "human_only", "none", effect) });
    /** Every role operation on the API with the agent's bearer: exactly the expected refusal, keyed mutations included. */
    const refusedOnApi = async (phase: string, expected: (id: string, effect: string | null) => { status: number; body: unknown }) => {
      for (const id of ROLE_OPERATION_IDS) {
        const reply = await w.post("api", id, inputs[id], { secret: bot, ...(mutation(id) ? { key: `${phase}-${id}` } : {}) });
        expect({ status: reply.status, body: reply.body }, `${phase} ${id}`).toEqual(expected(id, mutation(id) ? "not_started" : null));
      }
    };
    const releases = { read: vi.spyOn(w.runtime.runner, "readRelease"), mutation: vi.spyOn(w.runtime.runner, "mutationRelease") };
    /** The MCP view of the agent: ordinary tools only, and every direct M† call answered like an unknown tool, reaching no role operation. */
    const refusedOnMcp = async (phase: string) => {
      releases.read.mockClear(); releases.mutation.mockClear();
      // D1c-2: connecting is the SDK's initialize, which opens exactly one new coordination session in each phase,
      // protocol only and never a tool. From here no mutation release may run at all.
      const connected = await w.client(bot);
      expect(releases.mutation.mock.calls.map(([operation]) => operation.id), phase).toEqual(["coordination.open"]);
      await expect(releases.mutation.mock.results[0]!.value, phase).resolves.toEqual({ status: "committed" });
      releases.mutation.mockClear();
      expect((await connected.listTools()).tools.map(tool => tool.name), phase).toEqual(ORDINARY_TOOLS);
      const unknown = await w.call("no_such_tool", {}, bot);
      expect(unknown.status, phase).toBe(200);
      expect(mcpError(unknown), phase).toEqual(error("not_found", 404, "operation_not_found", "none", null));
      for (const id of ROLE_OPERATION_IDS) {
        for (const args of [inputs[id], { ...inputs[id], idempotencyKey: "k" }, { invalid: true }]) {
          expect((await w.call(toolOf(id), args, bot)).body, `${phase} ${id}`).toEqual(unknown.body);
        }
      }
      expect(releases.mutation, phase).not.toHaveBeenCalled();
      expect(releases.read.mock.calls.every(([operation]) => operation.id === "session.describe"), phase).toBe(true);
    };

    // Phase 1: the agent holds nothing valid, so project-a is invisible to it. Masking precedes the
    // human-only flag: the three project operations are resource_not_found; the two installation
    // operations name no project and are human_only.
    const before = await w.durable();
    await refusedOnApi("invisible", (id, effect) => id.startsWith("admin_role.")
      ? humanOnly(effect)
      : { status: 404, body: error("not_found", 404, "resource_not_found", "none", effect) });
    await refusedOnMcp("invisible");
    await unchanged(w, before);

    // The live unix operator grants the agent a valid project role at the project's current revision.
    const start = await w.revision("project-a");
    expect(start).toMatch(REVISION);
    const granted = await w.post("unix", "role.grant", { projectId: "project-a", accountId: "bot", role: "reader", expectedRevision: start }, { key: "op-reader" });
    expect(granted.status).toBe(200); expect(isReleasedRoleResult("role.grant", granted.body)).toBe(true);
    expect(granted.body).toEqual({ projectId: "project-a", accountId: "bot", role: "reader", granted: true, changed: true, revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect((granted.body as { revision: string }).revision).not.toBe(start);
    expect(await botGrants()).toEqual([...invalid, { account_id: "bot", role: "reader", scope_kind: "project", project_id: "project-a" }]);
    expect((await w.durable()).records).toEqual([...before.records, "op-reader operator completed"]);

    // Phase 2: project-a is now visible to the agent, so every role operation reaches the human-only flag.
    const visible = await w.durable();
    await refusedOnApi("visible", (_id, effect) => humanOnly(effect));
    await refusedOnMcp("visible");
    await unchanged(w, visible);
    expect(await botGrants()).toEqual([...invalid, { account_id: "bot", role: "reader", scope_kind: "project", project_id: "project-a" }]);
  });

  it("unauthenticated and revoked sessions: no role data and no write, on the API and MCP", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    const before = await w.durable();
    for (const id of ROLE_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id]), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(await w.call(toolOf(id), inputs[id]), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    }
    const session = w.sessions.get(ada)!;
    w.f.provider.store.sessions.delete(session.sessionId);
    w.f.provider.store.evidenceRows.delete(session.sessionId);
    for (const id of ROLE_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id], { cookie: ada, ...(mutation(id) ? { key: "k" } : {}) }), id)
        .toMatchObject({ status: 401, body: error("unauthenticated", 401, "invalid_credential", "reauthenticate", null) });
    }
    await unchanged(w, before);
  });

  it("the worker listener never serves a role operation, even for an agent it accepts", async () => {
    const w = await world("better-auth");
    await w.f.agent("bot", [["maintainer", "project-a"]]);
    const bot = w.f.agents.get("bot")!;
    expect((await w.post("worker", "session.describe", {}, { secret: bot })).status).toBe(200);
    const before = await w.durable();
    for (const id of ROLE_OPERATION_IDS) {
      expect(await w.post("worker", id, inputs[id], { secret: bot, ...(mutation(id) ? { key: "k" } : {}) }), id)
        .toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
    }
    expect(await w.durable()).toEqual(before);
  });
});
