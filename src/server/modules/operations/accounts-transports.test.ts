// test-tier: heavy (network listeners, durable SQLite stores)
import { BACKUP_TOOLS } from "@/server/transports/backup-expectations-fixture";
import { CAPACITY_TOOLS, DIAGNOSTIC_TOOLS, RUNTIME_LOGS_TOOLS, STORAGE_TOOLS } from "@/server/transports/system-expectations-fixture";
import { TEST_RUN_TOOLS } from "@/server/transports/test-run-expectations-fixture";
import { USER_BACKUP_TOOLS } from "@/server/transports/user-backup-expectations-fixture";
import { VAULT_ACCOUNT_TOOLS, VAULT_TOOLS } from "@/server/transports/vault-expectations-fixture";
import { REMOTE_TOOLS, WORKER_TOOLS } from "@/server/transports/remote-expectations-fixture";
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
import { createOperationsMcp, isFullAuthorityTool, OPERATIONS_MCP_TOOLS, operationsMcpCatalogue } from "@/server/transports/operations-mcp";
import { FRESH_LOGIN_WINDOW_MS } from "@/shared/contracts/operations";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { ACCOUNT_OPERATION_IDS, isReleasedAccountResult } from "./accounts";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { checkKnowledgeExpectations, EXPECTED_KNOWLEDGE_AGENT_TOOLS, EXPECTED_KNOWLEDGE_TOOLS } from "./knowledge-expectations-fixture";

/**
 * D3-1a on every authenticated transport: `account.list`, `account.get`,
 * `account.create` and `account.disable` through the real composition
 * (registry, runner, verifiers, grants and retention) on the API listener
 * (bearer and provider cookie), the real admin socket (unix), the worker
 * listener and the request-scoped MCP adapter (`M†`). Synthetic accounts in
 * isolated temporary paths; nothing here issues a credential outside the
 * fixture's own rows.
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
const ACCOUNT_TOOLS = ["account_create", "account_disable", "account_get", "account_list"];
/** The other M† tools (D3-1d provider accounts, D3-1c token delivery, D3-1b role administration), listed in the registry's order around the account tools. */
const PROVIDER_TOOLS = ["account_enroll", "account_recover"];
const TOKEN_TOOLS = ["account_token_issue", "account_token_revoke"];
const ADMIN_ROLE_TOOLS = ["admin_role_grant", "admin_role_revoke"], ROLE_TOOLS = ["role_grant", "role_list", "role_revoke"];
/**
 * D3-2b and D3-2c: every Knowledge tool but the M† knowledge_approve_memory, the five attachment tools included, then the
 * project reads, the six project and registration mutations of D3-3b (none M†), the project wait after project_status
 * (D3-3c, not M†) and describe.
 */
const PROJECT_TOOLS = ["project_archive", "project_create", "project_list", "project_restore", "project_status", "project_wait", "project_worktrees",
  "registration_attach", "registration_detach", "registration_move"];
/** D3-5: the claim and runtime tools, every caller's (no forced release or stop on MCP), in the registry's order. */
const CLAIM_TOOLS = ["claim_acquire", "claim_release", "claim_renew"];
const RUNTIME_TOOLS = ["runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch"];
const OTHER_TOOLS = [...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_AGENT_TOOLS, ...PROFILE_TOOLS, ...PROJECT_TOOLS, ...REMOTE_TOOLS, ...RUNTIME_TOOLS, ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_ACCOUNT_TOOLS];
/** Every tool a full-authority caller sees, in the registry's order: the Knowledge tools with approval. */
const FULL_TOOLS = [ACCOUNT_TOOLS[0], ACCOUNT_TOOLS[1], PROVIDER_TOOLS[0], ACCOUNT_TOOLS[2], ACCOUNT_TOOLS[3], PROVIDER_TOOLS[1],
  ...TOKEN_TOOLS, ...ADMIN_ROLE_TOOLS, ...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_TOOLS, ...PROFILE_TOOLS, ...PROJECT_TOOLS, ...REMOTE_TOOLS, ...ROLE_TOOLS, ...RUNTIME_TOOLS, ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_TOOLS, ...WORKER_TOOLS];
type Reply = { status: number; body: Record<string, unknown>; headers: IncomingMessage["headers"] };
type Row = Record<string, unknown>;
type Listener = "api" | "unix" | "worker";
const pause = () => { let done!: () => void; const promise = new Promise<void>(resolve => { done = resolve; }); return { promise, done }; };
const error = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ error: { category, status, reason, retry, effect } });
const notEnabled = (effect: string | null) => error("unavailable", 503, "accounts_not_enabled", "none", effect);
const mutation = (id: string) => id === "account.create" || id === "account.disable";
const inputs: Record<string, Record<string, unknown>> = {
  "account.list": {}, "account.get": { accountId: "someone" }, "account.create": { kind: "agent" }, "account.disable": { accountId: "someone" },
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

async function world(mode: Mode, setup: { retention?: boolean } = {}) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants, ...setup }); fixtures.push(f);
  const composed = buildOperationsRuntime(f.runtimeOptions());
  if (!composed.supported) throw new Error("expected a supported mode");
  /** Cookie value → the provider session the controller would resolve for it. */
  const sessions = new Map<string, VerifiedProviderSession>();
  const hooks: { beforeMint?: () => Promise<void> } = {};
  const counts = { mint: 0 };
  const runtime: OperationsHttpRuntime = {
    ...composed,
    mint: async (...args: Parameters<typeof composed.mint>) => { counts.mint++; await hooks.beforeMint?.(); return composed.mint(...args); },
    // The provider's resolution of the managed cookie, controlled here; verification and revalidation stay real.
    resolveSession: headers => {
      // The adapter forwards exactly `<SESSION_COOKIE>=<value>` of the managed cookie.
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
  // The real admin socket: its unix operations mount routes every registered operation of the listener.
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
  /** One POST of an operation; `secret` a bearer, `cookie` a managed session cookie value (API only), `key` the Idempotency-Key header. */
  const post = (listener: Listener, operation: string, input: unknown, options: { secret?: string; cookie?: string; key?: string; raw?: string; headers?: string[] } = {}) => {
    const headers = options.headers ?? {
      "Content-Type": "application/json",
      ...(options.secret ? { Authorization: `Bearer ${options.secret}` } : {}),
      ...(options.cookie ? { Host: "controller.test", Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${options.cookie}` } : {}),
      ...(options.key !== undefined ? { "Idempotency-Key": options.key } : {}),
    };
    const body = options.raw ?? JSON.stringify(input);
    return listener === "unix" ? send({ socketPath }, `/api/operations/${operation}`, body, headers) : send({ port: port(listener) }, `/api/operations/${operation}`, body, headers);
  };
  const mcpHeaders = (secret?: string): Record<string, string> => ({ "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) });
  const rpc = (message: unknown, secret?: string) => send({ port: port("mcp") }, "/mcp/operations", JSON.stringify(message), mcpHeaders(secret));
  const call = (name: string, args: unknown, secret?: string, id = 7) => rpc({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }, secret);
  const client = async (secret?: string) => {
    const c = new Client({ name: "accounts", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port("mcp")}/mcp/operations`), { requestInit: { headers: secret ? { Authorization: `Bearer ${secret}` } : {} } }));
    return c;
  };
  /** A human with a fresh provider session behind cookie `c-<id>`, optionally an installation admin. */
  const person = async (id: string, options: { admin?: boolean } = {}) => {
    const h = await f.human(id);
    if (options.admin) await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW)); });
    sessions.set(`c-${id}`, h.session);
    return `c-${id}`;
  };
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  const principals = () => all("SELECT id,kind,status FROM remote_principals WHERE kind IN ('human','agent') ORDER BY id");
  const usage = () => all("SELECT id,last_used_at FROM principal_credentials ORDER BY id");
  const used = vi.spyOn(f.store, "recordCredentialUsed");
  const legacyAuthentication = vi.spyOn(IdentityService.prototype, "authenticateBearer");
  return { f, composed, runtime, hooks, counts, servers, legacy, socketPath, post, rpc, call, client, person, all, principals, usage, used, legacyAuthentication, sessions };
}
type World = Awaited<ReturnType<typeof world>>;

/** The public error of an MCP reply: a JSON-RPC error's data, or an isError tool result's payload. */
function mcpError(reply: Reply): unknown {
  const body = reply.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: { error?: unknown } } };
  if (body.error) return { error: body.error.data };
  return body.result?.isError ? body.result.structuredContent : undefined;
}

/** Nothing account-shaped was written: rows, records and credential use as they were. */
async function unchanged(w: World, before: { principals: Row[]; usage: Row[] }) {
  expect(await w.principals()).toEqual(before.principals);
  expect(await w.usage()).toEqual(before.usage);
  expect(await w.f.records()).toEqual([]);
  expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled(); expect(w.legacy).not.toHaveBeenCalled();
}

describe("account operations: routing and the MCP catalogue", () => {
  it("declares one M† descriptor per account operation, in the registry's order; the only other M† tools are the provider account, token, role, approval, Vault key recovery and worker registration tools", async () => {
    const w = await world("open");
    checkKnowledgeExpectations();
    expectCatalogueIsRegistryWithoutProtocol(w.composed.registry.idsOn("mcp"));
    expect(OPERATIONS_MCP_TOOLS.filter(isFullAuthorityTool).map(tool => tool.operation))
      .toEqual(["account.create", "account.disable", "account.enroll", "account.get", "account.list", "account.recover",
        "account.token_issue", "account.token_revoke", "admin_role.grant", "admin_role.revoke", "knowledge.approve_memory", "role.grant", "role.list", "role.revoke", "vault.recover_key", "worker.register"]);
    expect(FULL_TOOLS).toHaveLength(136);
    expect(OTHER_TOOLS).toHaveLength(120);
    expect(FULL_TOOLS.filter(name => !OTHER_TOOLS.includes(name))).toEqual([...ACCOUNT_TOOLS.slice(0, 2), PROVIDER_TOOLS[0], ...ACCOUNT_TOOLS.slice(2), PROVIDER_TOOLS[1],
      ...TOKEN_TOOLS, ...ADMIN_ROLE_TOOLS, "knowledge_approve_memory", ...ROLE_TOOLS, "vault_recover_key", ...WORKER_TOOLS]);
    expect(ACCOUNT_OPERATION_IDS.map(toolOf)).toEqual(ACCOUNT_TOOLS);
    expect(operationsMcpCatalogue(true).map(tool => tool.name)).toEqual(FULL_TOOLS);
    expect(operationsMcpCatalogue(false).map(tool => tool.name)).toEqual(OTHER_TOOLS);
    for (const id of ACCOUNT_OPERATION_IDS) {
      const tool = OPERATIONS_MCP_TOOLS.find(each => each.operation === id)!;
      // A mutation advertises the reserved key; a read does not.
      expect(Object.keys(tool.inputSchema.properties).includes("idempotencyKey"), id).toBe(mutation(id));
      expect(tool.inputSchema.additionalProperties, id).toBe(false);
    }
  });

  it("routes the four exact paths on API and unix, never on the worker listener, and refuses near-miss paths as not found", async () => {
    const w = await world("token"), before = { principals: await w.principals(), usage: await w.usage() };
    for (const id of ACCOUNT_OPERATION_IDS) {
      // Routed: the installation reaches the mode gate on API, the operator on unix.
      expect(await w.post("api", id, inputs[id], { secret: w.f.installationSecret }).reply, id).toMatchObject({ status: 503, body: notEnabled(mutation(id) ? "not_started" : null) });
      expect(await w.post("unix", id, inputs[id]).reply, id).toMatchObject({ status: 503, body: notEnabled(mutation(id) ? "not_started" : null) });
      // The worker listener serves describe only: the path is claimed and refused before mint.
      const mints = w.counts.mint;
      expect(await w.post("worker", id, inputs[id], { secret: w.f.installationSecret }).reply, id).toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
      expect(w.counts.mint, id).toBe(mints);
    }
    // `account.enroll` is a registered operation (D3-1d); `account.register` names none.
    for (const path of ["account.List", "account.list/", "account.register", "account", "accounts.list", "account.list%2f", "account..list"]) {
      for (const listener of ["api", "unix"] as const) {
        expect(await w.post(listener, path, {}, { secret: listener === "api" ? w.f.installationSecret : undefined }).reply, `${listener} ${path}`)
          .toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
      }
    }
    await unchanged(w, before);
  });
});

describe("account operations outside better-auth mode (OPEN-19)", () => {
  it.each(["open", "token"] as const)("%s: the full-authority caller sees the M† tools and every transport answers accounts_not_enabled, keyed or not, with no record", async mode => {
    const w = await world(mode), secret = mode === "token" ? w.f.installationSecret : undefined;
    const before = { principals: await w.principals(), usage: await w.usage() };
    expect((await (await w.client(secret)).listTools()).tools.map(tool => tool.name)).toEqual(FULL_TOOLS);
    for (const id of ACCOUNT_OPERATION_IDS) {
      const effect = mutation(id) ? "not_started" : null;
      for (const listener of ["api", "unix"] as const) {
        const options = { secret: listener === "api" ? secret : undefined };
        expect(await w.post(listener, id, inputs[id], options).reply, `${listener} ${id}`).toMatchObject({ status: 503, body: notEnabled(effect) });
        if (mutation(id)) expect(await w.post(listener, id, inputs[id], { ...options, key: `k-${listener}` }).reply, `${listener} ${id} keyed`).toMatchObject({ status: 503, body: notEnabled("not_started") });
      }
      expect(mcpError(await w.call(toolOf(id), inputs[id], secret).reply), `mcp ${id}`).toEqual(notEnabled(effect));
      if (mutation(id)) expect(mcpError(await w.call(toolOf(id), { ...inputs[id], idempotencyKey: "k-mcp" }, secret).reply), `mcp ${id} keyed`).toEqual(notEnabled("not_started"));
    }
    // Input and key refusals keep their precedence over the mode gate, on every transport.
    expect(await w.post("api", "account.create", { kind: "robot" }, { secret }).reply).toMatchObject({ status: 400, body: error("invalid_request", 400, "invalid_account_kind", "none", "not_started") });
    expect(await w.post("unix", "account.disable", { accountId: "a" }, { key: "not a key" }).reply).toMatchObject({ status: 400, body: error("invalid_request", 400, "invalid_idempotency_key", "none", "not_started") });
    expect(await w.post("api", "account.get", { accountId: "" }, { secret }).reply).toMatchObject({ status: 400, body: error("invalid_request", 400, "invalid_account_id", "none", null) });
    // MCP gives the same answers. A read's input refusal is staged and reproduced in a fresh phase that revalidates the
    // caller, the listener and the release policy but not the mode gate, which input refusals precede on every transport.
    expect(mcpError(await w.call("account_get", { accountId: "" }, secret).reply)).toEqual(error("invalid_request", 400, "invalid_account_id", "none", null));
    expect(mcpError(await w.call("account_list", { limit: 21 }, secret).reply)).toEqual(error("invalid_request", 400, "invalid_limit", "none", null));
    expect(mcpError(await w.call("account_create", { kind: "robot" }, secret).reply)).toEqual(error("invalid_request", 400, "invalid_account_kind", "none", "not_started"));
    expect(mcpError(await w.call("account_disable", { accountId: "a", idempotencyKey: "not a key" }, secret).reply)).toEqual(error("invalid_request", 400, "invalid_idempotency_key", "none", "not_started"));
    // Control: the same tools with valid input reach the mode gate.
    expect(mcpError(await w.call("account_get", { accountId: "a" }, secret).reply)).toEqual(notEnabled(null));
    await unchanged(w, before);
  });

  it("token: a forged installation bearer is unauthenticated before the mode gate", async () => {
    const w = await world("token");
    const before = { principals: await w.principals(), usage: await w.usage() };
    for (const id of ACCOUNT_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id], { secret: `${w.f.installationSecret.slice(0, -4)}AAAA` }).reply, id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    }
    await unchanged(w, before);
  });
});

describe("account operations in better-auth mode", () => {
  it("a fresh admin over the API cookie lists, gets, creates and disables; a keyed create replays and conflicts; nothing echoes a secret", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.agent("bot");
    const botSecret = w.f.agents.get("bot")!;
    const created = await w.post("api", "account.create", { kind: "agent" }, { cookie: ada, key: "create-1" }).reply;
    expect(created.status).toBe(200);
    expect(created.headers["cache-control"]).toBe("no-store");
    expect(isReleasedAccountResult("account.create", created.body)).toBe(true);
    const account = (created.body as { account: { accountId: string } }).account;
    expect(created.body).toEqual({ account: { accountId: account.accountId, kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false } });
    expect(await w.post("api", "account.create", { kind: "agent" }, { cookie: ada, key: "create-1" }).reply).toMatchObject({ status: 200, body: created.body });
    expect(await w.post("api", "account.create", { kind: "human" }, { cookie: ada, key: "create-1" }).reply).toMatchObject({ status: 409, body: { error: { category: "conflict" } } });
    const list = await w.post("api", "account.list", { limit: 2 }, { cookie: ada }).reply;
    expect(list.status).toBe(200); expect(isReleasedAccountResult("account.list", list.body)).toBe(true);
    const ids = ["ada", "bot", account.accountId].sort();
    expect((list.body as { items: Array<{ accountId: string }> }).items.map(item => item.accountId)).toEqual(ids.slice(0, 2));
    expect((list.body as { nextCursor: unknown }).nextCursor).toBe(ids[1]);
    const detail = await w.post("api", "account.get", { accountId: "bot" }, { cookie: ada }).reply;
    expect(detail.status).toBe(200); expect(isReleasedAccountResult("account.get", detail.body)).toBe(true);
    const disabled = await w.post("api", "account.disable", { accountId: "bot" }, { cookie: ada, key: "disable-1" }).reply;
    expect(disabled).toMatchObject({ status: 200, body: { account: { accountId: "bot", kind: "agent", status: "disabled" }, changed: true, revokedTokens: 1, reclaimedSessions: 0, sessionsRemaining: false } });
    expect(await w.post("api", "account.disable", { accountId: "bot" }, { cookie: ada, key: "disable-1" }).reply).toMatchObject({ status: 200, body: disabled.body });
    expect(await w.f.records()).toEqual(["create-1 account:ada completed", "disable-1 account:ada completed"]);
    for (const reply of [created, list, detail, disabled]) expect(JSON.stringify(reply.body)).not.toContain(botSecret.slice(4));
    expect(JSON.stringify([created.body, list.body, detail.body, disabled.body])).not.toMatch(/verifier|tokenPrefix|lastUsed|sessionId|subject/);
    // Post-disable: the agent's token is refused on every transport that accepts agents.
    expect(await w.post("api", "session.describe", {}, { secret: botSecret }).reply).toMatchObject({ status: 401, body: { error: { reason: "invalid_credential" } } });
    expect((await w.rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, botSecret).reply)).toMatchObject({ status: 401, body: { error: { reason: "invalid_credential" } } });
    expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled();
  });

  it("a stale admin may read but not create or disable; the unix operator is exempt", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    w.f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    const stale = error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started");
    expect(await w.post("api", "account.create", { kind: "agent" }, { cookie: ada }).reply).toMatchObject({ status: 403, body: stale });
    expect(await w.post("api", "account.disable", { accountId: "ada" }, { cookie: ada, key: "k" }).reply).toMatchObject({ status: 403, body: stale });
    expect((await w.post("api", "account.get", { accountId: "ada" }, { cookie: ada }).reply).status).toBe(200);
    expect(await w.f.records()).toEqual([]);
    const operator = await w.post("unix", "account.create", { kind: "human" }).reply;
    expect(operator.status).toBe(200);
    expect(operator.body).toMatchObject({ account: { kind: "human", status: "active", enrollment: "absent" } });
  });

  it("the unix operator creates and replays, and disables the last active admin; that admin's cookie loses its authority and its replay", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    const first = await w.post("unix", "account.create", { kind: "agent" }, { key: "op-1" }).reply;
    expect(first.status).toBe(200);
    expect(await w.post("unix", "account.create", { kind: "agent" }, { key: "op-1" }).reply).toMatchObject({ status: 200, body: first.body });
    // ada's own keyed create, retained before she is disabled.
    const own = await w.post("api", "account.create", { kind: "human" }, { cookie: ada, key: "ada-1" }).reply;
    expect(own.status).toBe(200);
    // Only the live operator may disable the last active admin; ada herself may not.
    expect(await w.post("api", "account.disable", { accountId: "ada" }, { cookie: ada }).reply).toMatchObject({ status: 409, body: { error: { reason: "last_admin", effect: "not_started" } } });
    expect(await w.post("unix", "account.disable", { accountId: "ada" }).reply).toMatchObject({ status: 200, body: { account: { accountId: "ada", status: "disabled" }, changed: true } });
    // Every account operation with valid input; both mutations keyed: ada-1 is her retained create, ada-2 a fresh key.
    const attempts = [["account.list", {}, undefined], ["account.get", { accountId: "ada" }, undefined],
      ["account.create", { kind: "human" }, "ada-1"], ["account.disable", { accountId: "ada" }, "ada-2"]] as const;
    // The schema stores the disabled account as `revoked`; the operator reads its public status as `disabled`.
    expect(await w.all("SELECT kind,status FROM remote_principals WHERE id='ada'")).toEqual([{ kind: "human", status: "revoked" }]);
    expect(await w.post("unix", "account.get", { accountId: "ada" }).reply).toMatchObject({ status: 200, body: { account: { accountId: "ada", kind: "human", status: "disabled" } } });
    // A retained grant is not live authority: the disable kept her admin grant row, and the phases below show it grants nothing.
    expect(await w.all("SELECT role,scope_kind,project_id FROM account_grants WHERE account_id='ada'")).toEqual([{ role: "admin", scope_kind: "installation", project_id: null }]);
    // Everything a refused request could have touched.
    const durable = async () => ({ principals: await w.principals(), usage: await w.usage(), records: await w.f.records(),
      grants: await w.all("SELECT account_id,role,scope_kind,project_id FROM account_grants ORDER BY rowid"),
      audit: await w.all("SELECT id,event_type,actor,details_json FROM controller_audit_events ORDER BY id") });
    const settled = await durable();
    expect(settled.records).toEqual(["ada-1 account:ada completed", "op-1 operator completed"]);
    // The simulated provider keeps its sessions in memory, where the disable cannot reclaim them, so it still resolves
    // her session as an active human.
    const session = w.sessions.get(ada)!;
    expect(w.f.provider.store.currentSession("better-auth", session.sessionId)).toMatchObject({ principalId: "ada", principalKind: "human" });
    // Phase 1: her cookie still mints, and the real grants reader refuses the disabled account: forbidden, with no data,
    // no replay of ada-1 and no record for ada-2.
    for (const [operation, input, key] of attempts) {
      const reply = await w.post("api", operation, input, { cookie: ada, ...(key ? { key } : {}) }).reply;
      expect(reply.status, operation).toBe(403);
      expect(reply.body, operation).toEqual(error("forbidden", 403, "permission_denied", "none", mutation(operation) ? "not_started" : null));
    }
    expect(await durable()).toEqual(settled);
    // Phase 2: the provider then revokes the session, as the store's disable does with its native rows: the mint refuses
    // it before any operation, read or replay.
    w.f.provider.store.sessions.delete(session.sessionId);
    w.f.provider.store.evidenceRows.delete(session.sessionId);
    expect(w.f.provider.store.currentSession("better-auth", session.sessionId)).toBeNull();
    const releases = { read: vi.spyOn(w.runtime.runner, "readRelease"), query: vi.spyOn(w.runtime.runner, "queryRelease"), mutation: vi.spyOn(w.runtime.runner, "mutationRelease") };
    for (const [operation, input, key] of attempts) {
      const reply = await w.post("api", operation, input, { cookie: ada, ...(key ? { key } : {}) }).reply;
      expect(reply.status, operation).toBe(401);
      expect(reply.body, operation).toEqual(error("unauthenticated", 401, "invalid_credential", "reauthenticate", null));
    }
    expect(releases.read).not.toHaveBeenCalled(); expect(releases.query).not.toHaveBeenCalled(); expect(releases.mutation).not.toHaveBeenCalled();
    expect(await durable()).toEqual(settled);
    expect(settled.principals.filter(row => row.kind === "human")).toHaveLength(2);
    // Live-operator control: the operator's own read is still answered.
    expect((await w.post("unix", "account.list", {}).reply).status).toBe(200);
  });

  it("an agent: forbidden on the API, never listed on MCP, and a direct M† call is answered like an unknown tool without reaching the operation", async () => {
    const w = await world("better-auth");
    await w.f.agent("bot");
    const bot = w.f.agents.get("bot")!;
    // Even an agent holding the admin row stays human_only on HTTP.
    await w.f.admitted(() => { w.f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('bot','admin','installation',NULL,?)").run(iso(NOW)); });
    const before = { principals: await w.principals(), usage: await w.usage() };
    for (const id of ACCOUNT_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id], { secret: bot }).reply, id).toMatchObject({ status: 403, body: { error: { category: "forbidden", reason: "human_only" } } });
    }
    expect((await (await w.client(bot)).listTools()).tools.map(tool => tool.name)).toEqual(OTHER_TOOLS);
    const releases = { read: vi.spyOn(w.runtime.runner, "readRelease"), mutation: vi.spyOn(w.runtime.runner, "mutationRelease") };
    const unknown = await w.call("no_such_tool", {}, bot).reply;
    expect(unknown.status).toBe(200);
    expect(mcpError(unknown)).toEqual(error("not_found", 404, "operation_not_found", "none", null));
    for (const id of ACCOUNT_OPERATION_IDS) {
      for (const args of [inputs[id], { ...inputs[id], idempotencyKey: "k" }, { invalid: true }]) {
        expect((await w.call(toolOf(id), args, bot).reply).body, id).toEqual(unknown.body);
      }
    }
    // Only the witness (session.describe) ran; no account operation was released, parsed or retained.
    expect(releases.mutation).not.toHaveBeenCalled();
    expect(releases.read.mock.calls.every(([operation]) => operation.id === "session.describe")).toBe(true);
    await unchanged(w, before);
  });

  it("refuses invalid input, unknown fields, malformed and duplicate keys on API, unix and MCP before any effect", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    const before = { principals: await w.principals(), usage: await w.usage() };
    const invalid = (reason: string, effect: string | null = "not_started") => ({ status: 400, body: error("invalid_request", 400, reason, "none", effect) });
    for (const target of [{ listener: "api" as const, cookie: ada }, { listener: "unix" as const }]) {
      const options = "cookie" in target ? { cookie: target.cookie } : {};
      expect(await w.post(target.listener, "account.create", { kind: "robot" }, options).reply).toMatchObject(invalid("invalid_account_kind"));
      expect(await w.post(target.listener, "account.create", { kind: "agent", owner: true }, options).reply).toMatchObject(invalid("unexpected_input"));
      expect(await w.post(target.listener, "account.disable", { accountId: "../x" }, options).reply).toMatchObject(invalid("invalid_account_id"));
      expect(await w.post(target.listener, "account.list", { limit: 21 }, options).reply).toMatchObject(invalid("invalid_limit", null));
      expect(await w.post(target.listener, "account.get", { accountId: "ada", extra: 1 }, options).reply).toMatchObject(invalid("unexpected_input", null));
      expect(await w.post(target.listener, "account.create", { kind: "agent" }, { ...options, key: "bad key" }).reply).toMatchObject(invalid("invalid_idempotency_key"));
      // A key on a read is refused: reads retain nothing.
      expect((await w.post(target.listener, "account.list", {}, { ...options, key: "k" }).reply).status).toBe(400);
    }
    // Duplicate singleton key header on unix (no cookie needed there).
    // Raw headers: Node adds no Host to an array, and its server refuses a request without one.
    const duplicate = await w.post("unix", "account.create", { kind: "agent" },
      { headers: ["Host", "localhost", "Content-Type", "application/json", "Idempotency-Key", "a", "Idempotency-Key", "b"] }).reply;
    expect(duplicate).toMatchObject({ status: 400, body: error("invalid_request", 400, "invalid_request", "none", null) });
    expect(await w.principals()).toEqual(before.principals);
    expect(await w.f.records()).toEqual([]);
  });

  it("a cancelled request is refused at admission before any effect, on API and unix", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    const before = await w.principals();
    for (const target of [{ listener: "api" as const, options: { cookie: ada, key: "cancel-api" } }, { listener: "unix" as const, options: { key: "cancel-unix" } }]) {
      const entered = pause(), release = pause();
      w.hooks.beforeMint = async () => { entered.done(); await release.promise; };
      const pending = w.post(target.listener, "account.create", { kind: "agent" }, target.options);
      await entered.promise;
      pending.call.destroy();
      await expect(pending.reply).rejects.toThrow();
      // Let the adapter observe the departure before admission resumes.
      await new Promise(resolve => setTimeout(resolve, 50));
      release.done();
      w.hooks.beforeMint = undefined;
      // The adapter finishes its request; nothing was created or reserved.
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    expect(await w.principals()).toEqual(before);
    expect(await w.f.records()).toEqual([]);
  });

  it("the worker listener never serves an account operation, even for an agent it accepts", async () => {
    const w = await world("better-auth");
    await w.f.agent("bot");
    const bot = w.f.agents.get("bot")!;
    expect((await w.post("worker", "session.describe", {}, { secret: bot }).reply).status).toBe(200);
    for (const id of ACCOUNT_OPERATION_IDS) {
      expect(await w.post("worker", id, inputs[id], { secret: bot, ...(mutation(id) ? { key: "k" } : {}) }).reply, id).toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
    }
    expect(await w.f.records()).toEqual([]);
  });
});
