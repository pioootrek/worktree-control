// test-tier: heavy (network listeners, durable SQLite stores)
import { BACKUP_TOOLS } from "@/server/transports/backup-expectations-fixture";
import { CAPACITY_TOOLS, DIAGNOSTIC_TOOLS, RUNTIME_LOGS_TOOLS, STORAGE_TOOLS } from "@/server/transports/system-expectations-fixture";
import { TEST_RUN_TOOLS } from "@/server/transports/test-run-expectations-fixture";
import { USER_BACKUP_TOOLS } from "@/server/transports/user-backup-expectations-fixture";
import { VAULT_ACCOUNT_TOOLS } from "@/server/transports/vault-expectations-fixture";
import { REMOTE_TOOLS } from "@/server/transports/remote-expectations-fixture";
import { CONFIG_TOOLS, PROFILE_TOOLS, TEST_CONFIG_TOOLS } from "./configuration-expectations-fixture";
import { existsSync, readFileSync } from "node:fs";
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
import { FRESH_LOGIN_WINDOW_MS } from "@/shared/contracts/operations";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { isReleasedTokenResult, TOKEN_OPERATION_IDS } from "./index";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { EXPECTED_KNOWLEDGE_AGENT_TOOLS } from "./knowledge-expectations-fixture";

/**
 * D3-1c on every authenticated transport: `account.token_issue` and
 * `account.token_revoke` through the real composition (registry, runner,
 * verifiers, grants and retention) on the API listener (bearer and provider
 * cookie), the real admin socket (unix), the worker listener and the
 * request-scoped MCP adapter (`M†`). Synthetic accounts in isolated temporary
 * paths. Every token under test is issued by the operation itself; the
 * fixture's own agent token only proves that an issue replaces it.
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
const TOKEN_TOOLS = ["account_token_issue", "account_token_revoke"];
/**
 * D3-2b and D3-2c: every Knowledge tool but the M† knowledge_approve_memory, the five attachment tools included
 * (independent fixture), the project reads with the six project and registration mutations of D3-3b (none M†), the
 * project wait after project_status (D3-3c, not M†), and describe.
 */
const ORDINARY_TOOLS = [...BACKUP_TOOLS, ...CAPACITY_TOOLS, "claim_acquire", "claim_release", "claim_renew", ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_AGENT_TOOLS, ...PROFILE_TOOLS, "project_archive", "project_create", "project_list",
  "project_restore", "project_status", "project_wait", "project_worktrees", "registration_attach", "registration_detach", "registration_move", ...REMOTE_TOOLS,
  // D3-5: the five runtime tools; no runtime_force_stop on MCP.
  "runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch", ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_ACCOUNT_TOOLS];
const TOKEN = /^wts_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** A valid token ID that carries hexadecimal letters, so its uppercase form is a different, invalid ID. */
const SOME_TOKEN_ID = "a0000000-0000-4000-8000-00000000000a";
type Reply = { status: number; body: Record<string, unknown>; headers: IncomingMessage["headers"] };
type Row = Record<string, unknown>;
type Listener = "api" | "unix" | "worker";
type Issued = { accountId: string; tokenId: string; expiresAt: string | null; token?: string };
const error = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ error: { category, status, reason, retry, effect } });
const notEnabled = (effect: string | null) => error("unavailable", 503, "accounts_not_enabled", "none", effect);
const invalid = (reason: string) => error("invalid_request", 400, reason, "none", "not_started");
const inputs: Record<string, Record<string, unknown>> = {
  "account.token_issue": { accountId: "someone" },
  "account.token_revoke": { accountId: "someone", tokenId: SOME_TOKEN_ID },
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

  const send = (target: { port: number } | { socketPath: string }, path: string, body: string, headers: Record<string, string>) => new Promise<Reply>((resolve, reject) => {
    const call = httpRequest({ ...("socketPath" in target ? { socketPath: target.socketPath } : { host: "127.0.0.1", port: target.port }), path, method: "POST", headers }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }); } catch (cause) { reject(cause); }
      });
    });
    call.on("error", reject); call.end(body);
  });
  const port = (name: Listener | "mcp") => (servers[name].address() as AddressInfo).port;
  const post = (listener: Listener, operation: string, input: unknown, options: { secret?: string; cookie?: string; key?: string } = {}) => {
    const headers = {
      "Content-Type": "application/json",
      ...(options.secret ? { Authorization: `Bearer ${options.secret}` } : {}),
      ...(options.cookie ? { Host: "controller.test", Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${options.cookie}` } : {}),
      ...(options.key !== undefined ? { "Idempotency-Key": options.key } : {}),
    };
    const body = JSON.stringify(input);
    return listener === "unix" ? send({ socketPath }, `/api/operations/${operation}`, body, headers) : send({ port: port(listener) }, `/api/operations/${operation}`, body, headers);
  };
  const mcpHeaders = (secret?: string): Record<string, string> => ({ "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) });
  const call = (name: string, args: unknown, secret?: string, id = 7) =>
    send({ port: port("mcp") }, "/mcp/operations", JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }), mcpHeaders(secret));
  const client = async (secret?: string) => {
    const c = new Client({ name: "tokens", version: "1" }); cleanups.push(() => c.close());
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
  /** Everything a token operation could write: credentials, retention records and audit events. */
  const durable = async () => ({
    credentials: await all("SELECT * FROM principal_credentials ORDER BY id"),
    records: await f.records(),
    audit: await all("SELECT id,event_type FROM controller_audit_events ORDER BY id"),
  });
  const used = vi.spyOn(f.store, "recordCredentialUsed");
  const legacyAuthentication = vi.spyOn(IdentityService.prototype, "authenticateBearer");
  /** The caller a bearer authenticates as on the API, or its refusal. */
  const describeAs = (secret: string) => post("api", "session.describe", {}, { secret });
  return { f, composed, runtime, counts, legacy, post, call, client, person, all, durable, used, legacyAuthentication, describeAs, sessions };
}
type World = Awaited<ReturnType<typeof world>>;

function mcpError(reply: Reply): unknown {
  const body = reply.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: { error?: unknown } } };
  if (body.error) return { error: body.error.data };
  return body.result?.isError ? body.result.structuredContent : undefined;
}

/** No token-shaped write, no credential use and no legacy path. */
async function unchanged(w: World, before: Awaited<ReturnType<World["durable"]>>) {
  expect(await w.durable()).toEqual(before);
  expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled(); expect(w.legacy).not.toHaveBeenCalled();
}

/** Every byte the database holds on disk, main file and write-ahead log. */
function databaseBytes(f: KnowledgeFixture): string {
  return ["", "-wal", "-journal"].map(suffix => `${f.paths.databasePath}${suffix}`).filter(existsSync).map(path => readFileSync(path).toString("latin1")).join("\n");
}

describe("token operations: routing and the MCP catalogue", () => {
  it("declares one M† descriptor per token operation, in the registry's order, each with the reserved key and exactly the operation's fields", async () => {
    const w = await world("open");
    expectCatalogueIsRegistryWithoutProtocol(w.composed.registry.idsOn("mcp"));
    expect([...TOKEN_OPERATION_IDS]).toEqual(["account.token_issue", "account.token_revoke"]);
    expect(TOKEN_OPERATION_IDS.map(toolOf)).toEqual(TOKEN_TOOLS);
    const fields: Record<string, string[]> = { "account.token_issue": ["accountId", "expiresAt", "label"], "account.token_revoke": ["accountId", "tokenId"] };
    for (const id of TOKEN_OPERATION_IDS) {
      const tool = OPERATIONS_MCP_TOOLS.find(each => each.operation === id)!;
      expect(isFullAuthorityTool(tool), id).toBe(true);
      expect(tool.inputSchema.additionalProperties, id).toBe(false);
      expect(Object.keys(tool.inputSchema.properties).includes("idempotencyKey"), id).toBe(true);
      expect(Object.keys(tool.inputSchema.properties).filter(key => key !== "idempotencyKey").sort(), id).toEqual(fields[id]);
      expect(() => w.composed.registry.get(id)!.parse(inputs[id]), id).not.toThrow();
      // The reserved argument never reaches the operation's parse as input.
      expect(() => w.composed.registry.get(id)!.parse({ ...inputs[id], idempotencyKey: "k" }), id).toThrow();
    }
    expect(() => w.composed.registry.get("account.token_issue")!.parse({ accountId: "a", label: "  Build bot  ", expiresAt: null })).not.toThrow();
    // The issue tool tells its caller the token is delivered once and a replay is the receipt alone.
    expect(OPERATIONS_MCP_TOOLS.find(each => each.name === "account_token_issue")!.description).toMatch(/in this answer only.*receipt .*without the token/);
  });

  it("routes the two exact paths on API and unix, never on the worker listener, and refuses near-miss paths as not found", async () => {
    const w = await world("token"), before = await w.durable();
    for (const id of TOKEN_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id], { secret: w.f.installationSecret }), id).toMatchObject({ status: 503, body: notEnabled("not_started") });
      expect(await w.post("unix", id, inputs[id]), id).toMatchObject({ status: 503, body: notEnabled("not_started") });
      const mints = w.counts.mint;
      expect(await w.post("worker", id, inputs[id], { secret: w.f.installationSecret }), id).toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
      expect(w.counts.mint, id).toBe(mints);
    }
    for (const path of ["account.token_Issue", "account.token_issue/", "account.token", "account.token-issue", "account.tokens_issue", "account.token_issue%2f",
      "account..token_revoke", "account.token_rotate", "account.issue_token"]) {
      for (const listener of ["api", "unix"] as const) {
        expect(await w.post(listener, path, {}, { secret: listener === "api" ? w.f.installationSecret : undefined }), `${listener} ${path}`)
          .toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
      }
    }
    await unchanged(w, before);
  });
});

describe("token operations outside better-auth mode (OPEN-19)", () => {
  it.each(["open", "token"] as const)("%s: the full-authority caller sees the M† tools and every transport answers accounts_not_enabled; input and key refusals come first", async mode => {
    const w = await world(mode), secret = mode === "token" ? w.f.installationSecret : undefined;
    const before = await w.durable();
    const tools = (await (await w.client(secret)).listTools()).tools.map(tool => tool.name);
    for (const name of TOKEN_TOOLS) expect(tools).toContain(name);
    for (const id of TOKEN_OPERATION_IDS) {
      for (const listener of ["api", "unix"] as const) {
        const options = { secret: listener === "api" ? secret : undefined };
        expect(await w.post(listener, id, inputs[id], options), `${listener} ${id}`).toMatchObject({ status: 503, body: notEnabled("not_started") });
        expect(await w.post(listener, id, inputs[id], { ...options, key: `k-${listener}` }), `${listener} ${id} keyed`).toMatchObject({ status: 503, body: notEnabled("not_started") });
      }
      expect(mcpError(await w.call(toolOf(id), inputs[id], secret)), `mcp ${id}`).toEqual(notEnabled("not_started"));
      expect(mcpError(await w.call(toolOf(id), { ...inputs[id], idempotencyKey: "k-mcp" }, secret)), `mcp ${id} keyed`).toEqual(notEnabled("not_started"));
    }
    // Invalid input keeps its precedence over the mode gate, on every transport, with its exact reason.
    const bad: Array<[string, Record<string, unknown>, string]> = [
      ["account.token_issue", { accountId: "someone", label: "" }, "invalid_token_label"],
      ["account.token_issue", { accountId: "someone", label: "   " }, "invalid_token_label"],
      ["account.token_issue", { accountId: "someone", label: "x".repeat(121) }, "invalid_token_label"],
      ["account.token_issue", { accountId: "someone", label: "line\nbreak" }, "invalid_token_label"],
      ["account.token_issue", { accountId: "someone", expiresAt: "2030-01-01T00:00:00Z" }, "invalid_token_expiry"],
      ["account.token_issue", { accountId: "someone", expiresAt: "2030-02-30T00:00:00.000Z" }, "invalid_token_expiry"],
      ["account.token_issue", { accountId: "someone", expiresAt: 1 }, "invalid_token_expiry"],
      ["account.token_issue", { accountId: "../x" }, "invalid_account_id"],
      ["account.token_issue", { accountId: "someone", token: "wts_x" }, "unexpected_input"],
      ["account.token_revoke", { accountId: "someone", tokenId: SOME_TOKEN_ID.toUpperCase() }, "invalid_token_id"],
      ["account.token_revoke", { accountId: "someone" }, "invalid_token_id"],
      ["account.token_revoke", { accountId: "someone", tokenId: SOME_TOKEN_ID, label: "x" }, "unexpected_input"],
    ];
    for (const [id, input, reason] of bad) {
      const label = `${id} ${JSON.stringify(input)}`;
      expect(await w.post("api", id, input, { secret }), `api ${label}`).toMatchObject({ status: 400, body: invalid(reason) });
      expect(await w.post("unix", id, input), `unix ${label}`).toMatchObject({ status: 400, body: invalid(reason) });
      expect(mcpError(await w.call(toolOf(id), input, secret)), `mcp ${label}`).toEqual(invalid(reason));
    }
    expect(await w.post("unix", "account.token_issue", inputs["account.token_issue"], { key: "not a key" })).toMatchObject({ status: 400, body: invalid("invalid_idempotency_key") });
    expect(mcpError(await w.call("account_token_revoke", { ...inputs["account.token_revoke"], idempotencyKey: "not a key" }, secret))).toEqual(invalid("invalid_idempotency_key"));
    await unchanged(w, before);
  });

  it("token: a forged installation bearer is unauthenticated before the mode gate, on the API and MCP", async () => {
    const w = await world("token"), before = await w.durable();
    const forged = `${w.f.installationSecret.slice(0, -4)}AAAA`;
    for (const id of TOKEN_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id], { secret: forged }), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(await w.call(toolOf(id), inputs[id], forged), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    }
    await unchanged(w, before);
  });
});

describe("token operations in better-auth mode", () => {
  it("a fresh admin issues a token once: it authenticates the agent, a keyed replay is the receipt alone, and a second issue replaces it", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.agent("bot");
    const fixtureToken = w.f.agents.get("bot")!;
    expect((await w.describeAs(fixtureToken)).status).toBe(200);
    const request = { accountId: "bot", label: "  Build bot  " };
    const first = await w.post("api", "account.token_issue", request, { cookie: ada, key: "i-1" });
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(isReleasedTokenResult("account.token_issue", first.body)).toBe(true);
    const issued = first.body as Issued;
    expect(Object.keys(issued).sort()).toEqual(["accountId", "expiresAt", "token", "tokenId"]);
    expect(issued).toMatchObject({ accountId: "bot", expiresAt: null, tokenId: expect.stringMatching(UUID) });
    expect(TOKEN.exec(issued.token!)?.[1]).toBe(issued.tokenId);
    // The new token is the agent's authority; the token it held before was revoked by the issue.
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 200, body: { actor: { kind: "agent", accountId: "bot" } } });
    expect(await w.describeAs(fixtureToken)).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    // The keyed replay is the receipt alone: no token key, never the secret again.
    const replay = await w.post("api", "account.token_issue", request, { cookie: ada, key: "i-1" });
    expect(replay.status).toBe(200); expect(replay.headers["cache-control"]).toBe("no-store");
    expect(replay.body).toEqual({ accountId: "bot", tokenId: issued.tokenId, expiresAt: null });
    expect(isReleasedTokenResult("account.token_issue", replay.body)).toBe(true);
    // The same key for another request conflicts before any effect.
    expect(await w.post("api", "account.token_issue", { ...request, label: "Other" }, { cookie: ada, key: "i-1" }))
      .toMatchObject({ status: 409, body: error("conflict", 409, "idempotency_conflict", "none", "not_started") });
    // The stored label is trimmed; the metadata read never releases the token.
    const detail = await w.post("api", "account.get", { accountId: "bot" }, { cookie: ada });
    expect(detail.status).toBe(200);
    const tokens = (detail.body as { account: { tokens: Row[] } }).account.tokens;
    expect(tokens.find(each => each.tokenId === issued.tokenId)).toMatchObject({ label: "Build bot", status: "active", expiresAt: null, revokedAt: null });
    expect(tokens.filter(each => each.status === "active")).toHaveLength(1);
    // A lost answer is repaired by issuing again, which replaces the token; the old receipt's replay never revives it.
    const second = await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: ada, key: "i-2" });
    expect(second.status).toBe(200);
    const next = second.body as Issued;
    expect(next.tokenId).not.toBe(issued.tokenId);
    expect(await w.describeAs(next.token!)).toMatchObject({ status: 200, body: { actor: { kind: "agent", accountId: "bot" } } });
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    expect(await w.post("api", "account.token_issue", request, { cookie: ada, key: "i-1" })).toMatchObject({ status: 200, body: { accountId: "bot", tokenId: issued.tokenId, expiresAt: null } });
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 401 });
    expect(await w.f.records()).toEqual(["i-1 account:ada completed", "i-2 account:ada completed"]);
    expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled();
  });

  it("secret safety: neither the database files, the retained records, the audit nor the logs hold an issued token or its secret", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.agent("bot");
    const keyed = (await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: ada, key: "s-1" })).body as Issued;
    const operator = (await w.post("unix", "account.token_issue", { accountId: "bot", label: "Operator" }, { key: "s-2" })).body as Issued;
    const unkeyed = (await w.post("unix", "account.token_issue", { accountId: "bot" })).body as Issued;
    const issued = [keyed, operator, unkeyed];
    for (const each of issued) expect(each.token).toMatch(TOKEN);
    const stored = JSON.stringify(await w.durable());
    const retained = JSON.stringify(await w.all("SELECT * FROM operation_idempotency"));
    const logged = JSON.stringify(w.f.logs.lines);
    const bytes = databaseBytes(w.f);
    for (const each of issued) {
      const secret = each.token!.slice(41);
      for (const [where, text] of [["rows", stored], ["records", retained], ["logs", logged], ["database files", bytes]] as const) {
        expect(text.includes(secret), `${where} ${each.tokenId}`).toBe(false);
        expect(text.includes(each.token!), `${where} ${each.tokenId}`).toBe(false);
      }
    }
    // The verifier is what the credential row holds.
    expect(stored).not.toMatch(/"token":/);
  });

  it("revoke: binds the account and the token ID, ends the token's authority at once, repeats as unchanged and refuses an unknown or foreign token", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.agent("bot"); await w.f.agent("other");
    const issued = (await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: ada })).body as Issued;
    const foreign = (await w.post("unix", "account.token_issue", { accountId: "other" })).body as Issued;
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 200 });
    let before = await w.durable();
    // Another account's token ID under this account, and an unknown ID: refused before any write.
    for (const input of [{ accountId: "bot", tokenId: foreign.tokenId }, { accountId: "bot", tokenId: SOME_TOKEN_ID }, { accountId: "ada", tokenId: issued.tokenId }]) {
      expect(await w.post("api", "account.token_revoke", input, { cookie: ada }), JSON.stringify(input)).toMatchObject({ status: 404, body: error("not_found", 404, "token_not_found", "none", "not_started") });
    }
    await unchanged(w, before);
    expect(await w.describeAs(foreign.token!)).toMatchObject({ status: 200 });
    const revoked = await w.post("api", "account.token_revoke", { accountId: "bot", tokenId: issued.tokenId }, { cookie: ada, key: "r-1" });
    expect(revoked).toMatchObject({ status: 200, body: { accountId: "bot", tokenId: issued.tokenId, changed: true } });
    expect(revoked.headers["cache-control"]).toBe("no-store");
    expect(isReleasedTokenResult("account.token_revoke", revoked.body)).toBe(true);
    expect(Object.keys(revoked.body).sort()).toEqual(["accountId", "changed", "tokenId"]);
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    // The keyed replay is the same answer; an unkeyed repeat changes nothing.
    expect(await w.post("api", "account.token_revoke", { accountId: "bot", tokenId: issued.tokenId }, { cookie: ada, key: "r-1" })).toMatchObject({ status: 200, body: revoked.body });
    before = await w.durable();
    expect(await w.post("unix", "account.token_revoke", { accountId: "bot", tokenId: issued.tokenId })).toMatchObject({ status: 200, body: { accountId: "bot", tokenId: issued.tokenId, changed: false } });
    expect((await w.durable()).credentials).toEqual(before.credentials);
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 401 });
    expect(await w.describeAs(foreign.token!)).toMatchObject({ status: 200 });
  });

  it("refuses a human recipient, an unknown or disabled account and a past expiry before any write; an accepted expiry ends the token", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("eve"); await w.f.agent("bot"); await w.f.agent("gone");
    expect(await w.post("unix", "account.disable", { accountId: "gone" })).toMatchObject({ status: 200 });
    const before = await w.durable();
    expect(await w.post("api", "account.token_issue", { accountId: "eve" }, { cookie: ada })).toMatchObject({ status: 400, body: invalid("invalid_token_recipient") });
    expect(await w.post("api", "account.token_issue", { accountId: "nobody" }, { cookie: ada })).toMatchObject({ status: 404, body: error("not_found", 404, "account_not_found", "none", "not_started") });
    expect(await w.post("api", "account.token_issue", { accountId: "gone" }, { cookie: ada, key: "d-1" })).toMatchObject({ status: 409, body: error("conflict", 409, "account_disabled", "none", "not_started") });
    for (const expiresAt of [iso(NOW), iso(NOW - 1)]) {
      expect(await w.post("api", "account.token_issue", { accountId: "bot", expiresAt }, { cookie: ada }), expiresAt).toMatchObject({ status: 400, body: invalid("invalid_token_expiry") });
    }
    // Refused before the commit point: no credential, no audit event and no retained record, also for the keyed refusal.
    await unchanged(w, before);
    const expiresAt = iso(NOW + 60_000);
    const issued = await w.post("api", "account.token_issue", { accountId: "bot", expiresAt }, { cookie: ada });
    expect(issued).toMatchObject({ status: 200, body: { accountId: "bot", expiresAt } });
    const token = (issued.body as Issued).token!;
    expect(await w.describeAs(token)).toMatchObject({ status: 200 });
    w.f.clock.now = NOW + 60_001;
    expect(await w.describeAs(token)).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
  });

  it("a stale admin is refused both mutations before any write; the unix operator is exempt", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.agent("bot");
    const issued = (await w.post("unix", "account.token_issue", { accountId: "bot" })).body as Issued;
    w.f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    const stale = error("login_stale", 403, "fresh_login_required", "reauthenticate", "not_started");
    const before = await w.durable();
    expect(await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: ada })).toMatchObject({ status: 403, body: stale });
    expect(await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: ada, key: "k" })).toMatchObject({ status: 403, body: stale });
    expect(await w.post("api", "account.token_revoke", { accountId: "bot", tokenId: issued.tokenId }, { cookie: ada })).toMatchObject({ status: 403, body: stale });
    await unchanged(w, before);
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 200 });
    // Reads need no fresh login.
    expect((await w.post("api", "account.get", { accountId: "bot" }, { cookie: ada })).status).toBe(200);
    expect(await w.post("unix", "account.token_revoke", { accountId: "bot", tokenId: issued.tokenId })).toMatchObject({ status: 200, body: { changed: true } });
  });

  it("revoked authority: an admin whose role was revoked, or whose session was removed, issues and revokes nothing", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true }), eve = await w.person("eve", { admin: true });
    await w.f.agent("bot");
    const issued = (await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: eve })).body as Issued;
    const revision = ((await w.post("unix", "account.get", { accountId: "ada" })).body as { account: { adminRevision: string } }).account.adminRevision;
    expect(await w.post("api", "admin_role.revoke", { accountId: "ada", expectedRevision: revision }, { cookie: eve })).toMatchObject({ status: 200, body: { granted: false, changed: true } });
    const before = await w.durable();
    const forbidden = error("forbidden", 403, "permission_denied", "none", "not_started");
    expect(await w.post("api", "account.token_issue", { accountId: "bot" }, { cookie: ada, key: "after" })).toMatchObject({ status: 403, body: forbidden });
    expect(await w.post("api", "account.token_revoke", { accountId: "bot", tokenId: issued.tokenId }, { cookie: ada })).toMatchObject({ status: 403, body: forbidden });
    const session = w.sessions.get(eve)!;
    w.f.provider.store.sessions.delete(session.sessionId);
    w.f.provider.store.evidenceRows.delete(session.sessionId);
    for (const id of TOKEN_OPERATION_IDS) {
      expect(await w.post("api", id, { accountId: "bot", ...(id === "account.token_revoke" ? { tokenId: issued.tokenId } : {}) }, { cookie: eve, key: "k" }), id)
        .toMatchObject({ status: 401, body: error("unauthenticated", 401, "invalid_credential", "reauthenticate", null) });
      expect(await w.post("api", id, inputs[id]), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(await w.call(toolOf(id), inputs[id]), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    }
    await unchanged(w, before);
    expect(await w.describeAs(issued.token!)).toMatchObject({ status: 200 });
  });

  it("an agent is refused as human_only on the API, never sees the M† tools on MCP, and a direct call is answered like an unknown tool", async () => {
    const w = await world("better-auth");
    await w.f.agent("bot");
    const bot = w.f.agents.get("bot")!;
    const own = await w.post("unix", "account.get", { accountId: "bot" });
    const tokenId = ((own.body as { account: { tokens: Row[] } }).account.tokens[0]!.tokenId) as string;
    const before = await w.durable();
    const humanOnly = error("forbidden", 403, "human_only", "none", "not_started");
    // Its own account and its own token are no exception.
    expect(await w.post("api", "account.token_issue", { accountId: "bot" }, { secret: bot, key: "a-1" })).toMatchObject({ status: 403, body: humanOnly });
    expect(await w.post("api", "account.token_revoke", { accountId: "bot", tokenId }, { secret: bot })).toMatchObject({ status: 403, body: humanOnly });
    const releases = { read: vi.spyOn(w.runtime.runner, "readRelease"), mutation: vi.spyOn(w.runtime.runner, "mutationRelease") };
    // D1c-2: connecting is the SDK's initialize, which opens exactly one coordination session, protocol only and never a
    // tool. From here no mutation release may run at all.
    const connected = await w.client(bot);
    expect(releases.mutation.mock.calls.map(([operation]) => operation.id)).toEqual(["coordination.open"]);
    await expect(releases.mutation.mock.results[0]!.value).resolves.toEqual({ status: "committed" });
    releases.mutation.mockClear();
    expect((await connected.listTools()).tools.map(tool => tool.name)).toEqual(ORDINARY_TOOLS);
    const unknown = await w.call("no_such_tool", {}, bot);
    expect(mcpError(unknown)).toEqual(error("not_found", 404, "operation_not_found", "none", null));
    for (const id of TOKEN_OPERATION_IDS) {
      for (const args of [{ accountId: "bot", ...(id === "account.token_revoke" ? { tokenId } : {}) }, { ...inputs[id], idempotencyKey: "k" }, { invalid: true }]) {
        expect((await w.call(toolOf(id), args, bot)).body, id).toEqual(unknown.body);
      }
    }
    expect(releases.mutation).not.toHaveBeenCalled();
    expect(releases.read.mock.calls.every(([operation]) => operation.id === "session.describe")).toBe(true);
    await unchanged(w, before);
    expect(await w.describeAs(bot)).toMatchObject({ status: 200 });
  });

  it("the worker listener never serves a token operation, even for an agent it accepts", async () => {
    const w = await world("better-auth");
    await w.f.agent("bot");
    const bot = w.f.agents.get("bot")!;
    expect((await w.post("worker", "session.describe", {}, { secret: bot })).status).toBe(200);
    const before = await w.durable();
    for (const id of TOKEN_OPERATION_IDS) {
      expect(await w.post("worker", id, inputs[id], { secret: bot, key: "k" }), id).toMatchObject({ status: 404, body: error("not_found", 404, "operation_not_found", "none", null) });
    }
    expect(await w.durable()).toEqual(before);
  });
});
