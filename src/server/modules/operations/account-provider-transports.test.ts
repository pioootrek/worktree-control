// test-tier: heavy (network listeners, durable SQLite stores)
import { BACKUP_TOOLS } from "@/server/transports/backup-expectations-fixture";
import { CAPACITY_TOOLS, DIAGNOSTIC_TOOLS, RUNTIME_LOGS_TOOLS, STORAGE_TOOLS } from "@/server/transports/system-expectations-fixture";
import { TEST_RUN_TOOLS } from "@/server/transports/test-run-expectations-fixture";
import { USER_BACKUP_TOOLS } from "@/server/transports/user-backup-expectations-fixture";
import { VAULT_ACCOUNT_TOOLS, VAULT_TOOLS } from "@/server/transports/vault-expectations-fixture";
import { REMOTE_TOOLS, WORKER_TOOLS } from "@/server/transports/remote-expectations-fixture";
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
import { createOperationsMcp, isFullAuthorityTool, OPERATIONS_MCP_TOOLS, operationsMcpCatalogue } from "@/server/transports/operations-mcp";
import { FRESH_LOGIN_WINDOW_MS, type AccountEnrollInput, type AccountRecoverInput } from "@/shared/contracts/operations";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { ACCOUNT_PROVIDER_OPERATION_IDS, isReleasedAccountProviderResult, type AccountProviderHooks, type AccountProviderPort } from "./index";
import { OperationError } from "./errors";
import { knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";
import { EXPECTED_KNOWLEDGE_AGENT_TOOLS, EXPECTED_KNOWLEDGE_TOOLS } from "./knowledge-expectations-fixture";

/**
 * D3-1d on every authenticated transport: `account.enroll` and
 * `account.recover` through the real composition (registry, runner and its
 * provider decision seam, verifiers, grants and retention) on the API
 * listener (bearer and provider cookie), the real admin socket (unix), the
 * worker listener and the request-scoped MCP adapter (`M†`). Synthetic
 * accounts in isolated temporary paths.
 *
 * The provider is a controlled port given to the composition as
 * `accountProvider`: it takes the store's actual provider borrow, calls
 * `commit` outside a transaction and `recheck` inside one, exactly as the
 * real provider must, and records what it would have written. The real
 * provider, its hashing, mapping and audit are covered by its own suites.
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
const PROVIDER_TOOLS = ["account_enroll", "account_recover"];
/**
 * D3-2b and D3-2c: the Knowledge tools, the five attachment tools included, come from the independent fixture;
 * knowledge_approve_memory is M† like the account and role tools. D3-3b: the project reads with the six project and
 * registration mutations, none of them M†. D3-3c: the project wait after project_status, not M†.
 */
const PROJECT_TOOLS = ["project_archive", "project_create", "project_list", "project_restore", "project_status", "project_wait", "project_worktrees",
  "registration_attach", "registration_detach", "registration_move"];
/** D3-5: the claim and runtime tools, every caller's (no forced release or stop on MCP), in the registry's order. */
const CLAIM_TOOLS = ["claim_acquire", "claim_release", "claim_renew"];
const RUNTIME_TOOLS = ["runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch"];
const ORDINARY_TOOLS = [...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_AGENT_TOOLS, ...PROFILE_TOOLS, ...PROJECT_TOOLS, ...REMOTE_TOOLS, ...RUNTIME_TOOLS, ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_ACCOUNT_TOOLS];
const FULL_TOOLS = ["account_create", "account_disable", "account_enroll", "account_get", "account_list", "account_recover", "account_token_issue", "account_token_revoke",
  "admin_role_grant", "admin_role_revoke", ...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_TOOLS, ...PROFILE_TOOLS, ...PROJECT_TOOLS, ...REMOTE_TOOLS, "role_grant", "role_list", "role_revoke", ...RUNTIME_TOOLS, ...RUNTIME_LOGS_TOOLS,
  "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_TOOLS, ...WORKER_TOOLS];
/** Distinctive values that no fixture holds, so any copy of them anywhere is a leak of this suite's input. */
const PASSWORD = "Transport secret pass 0001";
const NEW_PASSWORD = "  Transport recovery pass 0002  ";
const EMAIL = "Hana.Transport@Example.ORG";
const NAME = "Hana Transportname";
const SECRETS = [PASSWORD, NEW_PASSWORD.trim(), "hana.transport@example.org", "Hana.Transport", NAME];
const REVISION = /^[0-9a-f]{32}$/;
type OperationId = typeof ACCOUNT_PROVIDER_OPERATION_IDS[number];
type Reply = { status: number; body: Record<string, unknown>; headers: IncomingMessage["headers"] };
type Row = Record<string, unknown>;
type Listener = "api" | "unix" | "worker";
const pause = () => { let done!: () => void; const promise = new Promise<void>(resolve => { done = resolve; }); return { promise, done }; };
const error = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ error: { category, status, reason, retry, effect } });
const before = (category: string, status: number, reason: string, retry = "none") => error(category, status, reason, retry, "not_started");
const notEnabled = () => before("unavailable", 503, "accounts_not_enabled");
const invalid = (reason: string) => before("invalid_request", 400, reason);
const notFound = error("not_found", 404, "operation_not_found", "none", null);
const enrollInput = (accountId = "hana") => ({ accountId, email: EMAIL, name: NAME, password: PASSWORD });
const recoverInput = (accountId = "hana", factors?: "preserve" | "reset") => ({ accountId, newPassword: NEW_PASSWORD, ...(factors ? { factors } : {}) });
const inputs: Record<OperationId, (accountId?: string) => Row> = { "account.enroll": enrollInput, "account.recover": recoverInput };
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
/** Nothing in `value` (a reply, a row dump, a log) carries a secret of this suite. */
const secretFree = (value: unknown, label = "") => {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  for (const secret of SECRETS) expect(text.includes(secret), `${label} ${secret}`).toBe(false);
};

/** How the controlled provider behaves for its next call. Every SQL step runs inside `runControllerOperation` of its borrow. */
interface Behaviour {
  /** Awaited inside the borrow after the hash, before `commit`. */
  beforeCommit?: () => Promise<void> | void;
  /** Awaited inside the borrow after `commit`, before the transaction. */
  afterCommit?: () => Promise<void>;
  reject?: "before" | "in-transaction";
  error?: unknown;
}

async function world(mode: Mode, setup: { provider?: null } = {}) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  const storage = f.store.authenticationProviderStorage();
  /** What the provider would have written, with the revision and author it audits. */
  const ledger: Array<{ operation: string; accountId: string; revision: string; author: unknown; factors?: string }> = [];
  /** Every call that reached the provider, with the input it received. */
  const calls: Array<{ operation: string; input: Row }> = [];
  let behaviour: Behaviour = {};
  const fake = (operation: "enroll" | "recover") => async (input: AccountEnrollInput | AccountRecoverInput, hooks: AccountProviderHooks): Promise<void> => {
    const b = behaviour;
    behaviour = {};
    calls.push({ operation, input: { ...input } });
    await f.store.admission.outside(() => storage.borrow(async () => {
      await new Promise(resolve => setTimeout(resolve, 0)); // the password hash
      if (b.reject === "before") throw b.error;
      await b.beforeCommit?.();
      storage.runControllerOperation(() => hooks.commit());
      await b.afterCommit?.();
      storage.runControllerOperation(() => f.database.transaction(() => {
        hooks.recheck();
        if (b.reject === "in-transaction") throw b.error;
        ledger.push({ operation, accountId: input.accountId, revision: hooks.revision, author: hooks.author, ...("factors" in input ? { factors: input.factors } : {}) });
      })());
    }));
  };
  const provider: AccountProviderPort = { enroll: fake("enroll"), recover: fake("recover") };
  const composed = buildOperationsRuntime({ ...f.runtimeOptions(), accountProvider: setup.provider === null ? null : provider });
  if (!composed.supported) throw new Error("expected a supported mode");
  const sessions = new Map<string, VerifiedProviderSession>();
  const counts = { mint: 0 };
  const runtime: OperationsHttpRuntime = {
    ...composed,
    mint: async (...args: Parameters<typeof composed.mint>) => { counts.mint++; return composed.mint(...args); },
    // The provider's resolution of the managed cookie, controlled here; verification and revalidation stay real.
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
  const adapters = {} as Record<"api" | "worker", ReturnType<typeof createOperationsHttp>>;
  for (const listener of ["api", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime, listener, ...(listener === "api" ? { cookieBoundary: { origin: ORIGIN, cookieBytes: 8192 } } : {}) });
    adapters[listener] = adapter;
    await listen(listener, (request, response) => { void adapter.handle(request, response); });
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); });
  }
  const mcp = createOperationsMcp({ runtime });
  await listen("mcp", (request, response) => { void mcp.handle(request, response); });
  cleanups.push(async () => { mcp.stop(); await mcp.drain(); });
  // The real admin socket: its unix operations mount routes every registered operation of the listener.
  const socketPath = join(f.root, "admin.sock"), legacy = vi.fn();
  const adminSocket = await listenAdminSocket(socketPath, legacy, runtime);
  cleanups.push(() => adminSocket.close());

  const send = (target: { port: number } | { socketPath: string }, path: string, body: string, headers: Record<string, string>) => {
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
  const post = (listener: Listener, operation: string, input: unknown, options: { secret?: string; cookie?: string; key?: string; raw?: string } = {}) => {
    const headers = {
      "Content-Type": "application/json",
      ...(options.secret ? { Authorization: `Bearer ${options.secret}` } : {}),
      ...(options.cookie ? { Host: "controller.test", Origin: ORIGIN, Cookie: `${SESSION_COOKIE}=${options.cookie}` } : {}),
      ...(options.key !== undefined ? { "Idempotency-Key": options.key } : {}),
    };
    const body = options.raw ?? JSON.stringify(input);
    return listener === "unix" ? send({ socketPath }, `/api/operations/${operation}`, body, headers) : send({ port: port(listener) }, `/api/operations/${operation}`, body, headers);
  };
  const mcpHeaders = (secret?: string, extra: Record<string, string> = {}): Record<string, string> =>
    ({ "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...extra });
  const rpcRaw = (text: string, secret?: string, extra?: Record<string, string>) => send({ port: port("mcp") }, "/mcp/operations", text, mcpHeaders(secret, extra)).reply;
  const call = (name: string, args: unknown, secret?: string, id = 7) =>
    rpcRaw(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }), secret);
  const client = async (secret?: string) => {
    const c = new Client({ name: "account-provider", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port("mcp")}/mcp/operations`), { requestInit: { headers: secret ? { Authorization: `Bearer ${secret}` } : {} } }));
    return c;
  };
  /** The installation admin role for an account, written directly. */
  const grantAdmin = (id: string) => f.admitted(() => {
    f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,'admin','installation',NULL,?)").run(id, iso(NOW));
  });
  /** A human with a fresh provider session behind cookie `c-<id>`, optionally an installation admin. */
  const person = async (id: string, options: { admin?: boolean } = {}) => {
    const h = await f.human(id);
    if (options.admin) await grantAdmin(id);
    sessions.set(`c-${id}`, h.session);
    return `c-${id}`;
  };
  const all = (statement: string, ...values: unknown[]) => f.admitted(() => f.database.prepare(statement).all(...values) as Row[]);
  /** Everything an account operation could write besides the provider's own store. */
  const durable = async () => ({
    principals: await all("SELECT id,kind,status FROM remote_principals ORDER BY id"),
    credentials: await all("SELECT * FROM principal_credentials ORDER BY id"),
    records: await f.records(),
    audit: await all("SELECT id,event_type FROM controller_audit_events ORDER BY id"),
  });
  const used = vi.spyOn(f.store, "recordCredentialUsed");
  const legacyAuthentication = vi.spyOn(IdentityService.prototype, "authenticateBearer");
  const next = (b: Behaviour) => { behaviour = b; };
  return { f, composed, runtime, counts, adapters, legacy, post, rpcRaw, call, client, person, admin: grantAdmin, all, durable, used, legacyAuthentication, sessions, ledger, calls, next };
}
type World = Awaited<ReturnType<typeof world>>;

/** The public error of an MCP reply: a JSON-RPC error's data, or an isError tool result's payload. */
function mcpError(reply: Reply): unknown {
  const body = reply.body as { error?: { data?: unknown }; result?: { isError?: boolean; structuredContent?: { error?: unknown } } };
  if (body.error) return { error: body.error.data };
  return body.result?.isError ? body.result.structuredContent : undefined;
}

/** Nothing reached the provider, nothing durable changed and no legacy path ran. */
async function untouched(w: World, snapshot: Awaited<ReturnType<World["durable"]>>) {
  expect(w.calls).toEqual([]);
  expect(w.ledger).toEqual([]);
  expect(await w.durable()).toEqual(snapshot);
  expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled(); expect(w.legacy).not.toHaveBeenCalled();
}

/** Every byte the database holds on disk, main file and write-ahead log. */
function databaseBytes(f: KnowledgeFixture): string {
  return ["", "-wal", "-journal"].map(suffix => `${f.paths.databasePath}${suffix}`).filter(existsSync).map(path => readFileSync(path).toString("latin1")).join("\n");
}

describe("provider account operations: routing and the MCP catalogue", () => {
  it("declares one strict M† descriptor per operation, in the registry's order: 136 tools for full authority, 120 for everyone else", async () => {
    const w = await world("open");
    expect(FULL_TOOLS).toHaveLength(136); expect(ORDINARY_TOOLS).toHaveLength(120);
    expectCatalogueIsRegistryWithoutProtocol(w.composed.registry.idsOn("mcp"));
    expect(ACCOUNT_PROVIDER_OPERATION_IDS.map(toolOf)).toEqual(PROVIDER_TOOLS);
    expect(operationsMcpCatalogue(true).map(tool => tool.name)).toEqual(FULL_TOOLS);
    expect(operationsMcpCatalogue(false).map(tool => tool.name)).toEqual(ORDINARY_TOOLS);
    const fields: Record<OperationId, { all: string[]; required: string[] }> = {
      "account.enroll": { all: ["accountId", "email", "name", "password"], required: ["accountId", "email", "name", "password"] },
      "account.recover": { all: ["accountId", "factors", "newPassword"], required: ["accountId", "newPassword"] },
    };
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      const tool = OPERATIONS_MCP_TOOLS.find(each => each.operation === id)!;
      const schema = tool.inputSchema as unknown as { additionalProperties: boolean; required: readonly string[]; properties: Record<string, Record<string, unknown>> };
      expect(isFullAuthorityTool(tool), id).toBe(true);
      expect(schema.additionalProperties, id).toBe(false);
      expect([...schema.required].sort(), id).toEqual(fields[id].required);
      expect(Object.keys(schema.properties).filter(key => key !== "idempotencyKey").sort(), id).toEqual(fields[id].all);
      expect(Object.keys(schema.properties), id).toContain("idempotencyKey");
      expect(() => w.composed.registry.get(id)!.parse(inputs[id]()), id).not.toThrow();
      // The reserved argument never reaches the operation's parse as input.
      expect(() => w.composed.registry.get(id)!.parse({ ...inputs[id](), idempotencyKey: "k" }), id).toThrow();
      // Humans only, secret-bearing, and the receipt is all an answer or a replay carries.
      expect(tool.description, id).toMatch(/humans only/);
      expect(tool.description, id).toMatch(/never part of an answer, an error or a retained record/);
      expect(tool.description, id).toMatch(/receipt \{ accountId, revision \} alone/);
    }
    // The advertised password bounds never refuse what the parse accepts: JSON Schema counts code points.
    const password = (OPERATIONS_MCP_TOOLS.find(each => each.name === "account_enroll")!.inputSchema.properties as unknown as Record<string, { minLength: number; maxLength: number }>).password;
    for (const accepted of ["😀".repeat(6), "😀".repeat(128), "x".repeat(256), " ".repeat(12)]) {
      expect(() => w.composed.registry.get("account.enroll")!.parse({ ...enrollInput(), password: accepted })).not.toThrow();
      expect([...accepted].length).toBeGreaterThanOrEqual(password.minLength);
      expect([...accepted].length).toBeLessThanOrEqual(password.maxLength);
    }
    expect(OPERATIONS_MCP_TOOLS.find(each => each.name === "account_recover")!.inputSchema.properties).toMatchObject({ factors: { enum: ["preserve", "reset"] } });
    // The SDK lists exactly the declared schemas.
    const listed = (await (await w.client()).listTools()).tools;
    expect(listed.map(tool => tool.name)).toEqual(FULL_TOOLS);
    for (const name of PROVIDER_TOOLS) {
      expect(listed.find(tool => tool.name === name)!.inputSchema, name).toEqual(JSON.parse(JSON.stringify(OPERATIONS_MCP_TOOLS.find(each => each.name === name)!.inputSchema)));
    }
  });

  it("routes the two exact paths on API and unix, never on the worker listener, and refuses near-miss paths as not found", async () => {
    const w = await world("token"), snapshot = await w.durable();
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id](), { secret: w.f.installationSecret }).reply, id).toMatchObject({ status: 503, body: notEnabled() });
      expect(await w.post("unix", id, inputs[id]()).reply, id).toMatchObject({ status: 503, body: notEnabled() });
      // The worker listener serves describe only: the path is claimed and refused before mint.
      const mints = w.counts.mint;
      expect(await w.post("worker", id, inputs[id](), { secret: w.f.installationSecret, key: "k" }).reply, id).toMatchObject({ status: 404, body: notFound });
      expect(w.counts.mint, id).toBe(mints);
    }
    for (const path of ["account.Enroll", "account.enroll/", "account.enrol", "account.enrollment", "account.recovery", "account.recover_password", "account.enroll%2f",
      "account..recover", "account.reset", "auth.enroll", "provider.enroll"]) {
      for (const listener of ["api", "unix"] as const) {
        expect(await w.post(listener, path, enrollInput(), { secret: listener === "api" ? w.f.installationSecret : undefined }).reply, `${listener} ${path}`)
          .toMatchObject({ status: 404, body: notFound });
      }
    }
    await untouched(w, snapshot);
  });
});

describe("provider account operations outside better-auth mode (OPEN-19)", () => {
  it.each(["open", "token"] as const)("%s: the full-authority caller sees the M† tools and every transport answers accounts_not_enabled; input and key refusals come first", async mode => {
    const w = await world(mode), secret = mode === "token" ? w.f.installationSecret : undefined;
    const snapshot = await w.durable();
    const tools = (await (await w.client(secret)).listTools()).tools.map(tool => tool.name);
    expect(tools).toEqual(FULL_TOOLS);
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      for (const listener of ["api", "unix"] as const) {
        const options = { secret: listener === "api" ? secret : undefined };
        const unkeyed = await w.post(listener, id, inputs[id](), options).reply, keyed = await w.post(listener, id, inputs[id](), { ...options, key: `k-${listener}` }).reply;
        expect(unkeyed, `${listener} ${id}`).toMatchObject({ status: 503, body: notEnabled() });
        expect(keyed, `${listener} ${id} keyed`).toMatchObject({ status: 503, body: notEnabled() });
        expect(unkeyed.headers["cache-control"]).toBe("no-store");
        secretFree(unkeyed, `${listener} ${id}`);
      }
      expect(mcpError(await w.call(toolOf(id), inputs[id](), secret)), `mcp ${id}`).toEqual(notEnabled());
      expect(mcpError(await w.call(toolOf(id), { ...inputs[id](), idempotencyKey: "k-mcp" }, secret)), `mcp ${id} keyed`).toEqual(notEnabled());
    }
    // Invalid input keeps its precedence over the mode gate, on every transport, with its exact reason and no secret.
    const bad: Array<[OperationId, Row, string]> = [
      ["account.enroll", { ...enrollInput(), password: "short pw" }, "invalid_password"],
      ["account.enroll", { ...enrollInput(), password: `${PASSWORD}${"x".repeat(256)}` }, "invalid_password"],
      ["account.enroll", { ...enrollInput(), email: `${PASSWORD} at nowhere` }, "invalid_email"],
      ["account.enroll", { ...enrollInput(), name: `${NAME}\n` }, "invalid_name"],
      ["account.enroll", { ...enrollInput(), accountId: "../hana" }, "invalid_account_id"],
      ["account.enroll", { ...enrollInput(), factors: "reset" }, "unexpected_input"],
      ["account.enroll", { ...enrollInput(), passwordHash: PASSWORD }, "unexpected_input"],
      ["account.recover", { ...recoverInput(), newPassword: "x".repeat(257) }, "invalid_password"],
      ["account.recover", { ...recoverInput(), factors: "RESET" }, "invalid_factors"],
      ["account.recover", { ...recoverInput(), password: PASSWORD }, "unexpected_input"],
      ["account.recover", { newPassword: NEW_PASSWORD }, "invalid_account_id"],
    ];
    for (const [id, input, reason] of bad) {
      const label = `${id} ${reason}`;
      const replies = [await w.post("api", id, input, { secret }).reply, await w.post("unix", id, input).reply];
      for (const reply of replies) { expect(reply, label).toMatchObject({ status: 400, body: invalid(reason) }); secretFree(reply, label); }
      const rpc = await w.call(toolOf(id), input, secret);
      expect(mcpError(rpc), `mcp ${label}`).toEqual(invalid(reason));
      secretFree(rpc, `mcp ${label}`);
    }
    expect(await w.post("unix", "account.enroll", enrollInput(), { key: "not a key" }).reply).toMatchObject({ status: 400, body: invalid("invalid_idempotency_key") });
    expect(mcpError(await w.call("account_recover", { ...recoverInput(), idempotencyKey: "not a key" }, secret))).toEqual(invalid("invalid_idempotency_key"));
    await untouched(w, snapshot);
  });

  it("token: a forged installation bearer is unauthenticated before the mode gate, on the API and MCP", async () => {
    const w = await world("token"), snapshot = await w.durable();
    const forged = `${w.f.installationSecret.slice(0, -4)}AAAA`;
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id](), { secret: forged }).reply, id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
      expect(await w.call(toolOf(id), inputs[id](), forged), id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    }
    await untouched(w, snapshot);
  });
});

describe("provider account operations in better-auth mode", () => {
  it("a fresh admin enrolls and recovers over the API: no-store receipts the provider audits, a keyed replay without the provider, a conflict for another input", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana");
    const first = await w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "e-1" }).reply;
    expect(first.status).toBe(200);
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(first.body)).toEqual(["accountId", "revision"]);
    expect(first.body).toEqual({ accountId: "hana", revision: expect.stringMatching(REVISION) });
    expect(isReleasedAccountProviderResult("account.enroll", first.body)).toBe(true);
    // The provider received the parsed input and audits the receipt's revision under the human's attribution.
    expect(w.calls).toEqual([{ operation: "enroll", input: { accountId: "hana", email: "hana.transport@example.org", name: NAME, password: PASSWORD } }]);
    expect(w.ledger).toEqual([{ operation: "enroll", accountId: "hana", revision: first.body.revision, author: { principalId: "ada", authenticationMethod: "provider_session" } }]);
    // The keyed replay is the same receipt and never reaches the provider.
    const replay = await w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "e-1" }).reply;
    expect(replay).toMatchObject({ status: 200, body: first.body });
    expect(replay.headers["cache-control"]).toBe("no-store");
    expect(w.calls).toHaveLength(1);
    // Another input under the same key conflicts before any effect; the default and an explicit `preserve` differ.
    expect(await w.post("api", "account.enroll", { ...enrollInput(), password: `${PASSWORD}!` }, { cookie: ada, key: "e-1" }).reply)
      .toMatchObject({ status: 409, body: before("conflict", 409, "idempotency_conflict") });
    const recovered = await w.post("api", "account.recover", recoverInput("hana"), { cookie: ada, key: "r-1" }).reply;
    expect(recovered).toMatchObject({ status: 200, body: { accountId: "hana", revision: expect.stringMatching(REVISION) } });
    expect(recovered.body.revision).not.toBe(first.body.revision);
    expect(await w.post("api", "account.recover", recoverInput("hana", "preserve"), { cookie: ada, key: "r-1" }).reply)
      .toMatchObject({ status: 409, body: before("conflict", 409, "idempotency_conflict") });
    // A human may recover its own account, here also resetting its factors.
    const self = await w.post("api", "account.recover", recoverInput("ada", "reset"), { cookie: ada }).reply;
    expect(self).toMatchObject({ status: 200, body: { accountId: "ada" } });
    expect(w.ledger.map(entry => [entry.operation, entry.accountId, entry.factors])).toEqual([["enroll", "hana", undefined], ["recover", "hana", "preserve"], ["recover", "ada", "reset"]]);
    expect(await w.f.records()).toEqual(["e-1 account:ada completed", "r-1 account:ada completed"]);
    for (const reply of [first, replay, recovered, self]) secretFree(reply);
    expect(w.used).not.toHaveBeenCalled(); expect(w.legacyAuthentication).not.toHaveBeenCalled(); expect(w.legacy).not.toHaveBeenCalled();
  });

  it("the unix operator needs no fresh login, keyed or not, and is attributed as the local socket", async () => {
    const w = await world("better-auth");
    await w.f.human("hana");
    const keyed = await w.post("unix", "account.enroll", enrollInput(), { key: "op-1" }).reply;
    expect(keyed).toMatchObject({ status: 200, body: { accountId: "hana", revision: expect.stringMatching(REVISION) } });
    expect(keyed.headers["cache-control"]).toBe("no-store");
    expect(await w.post("unix", "account.enroll", enrollInput(), { key: "op-1" }).reply).toMatchObject({ status: 200, body: keyed.body });
    w.f.clock.now += FRESH_LOGIN_WINDOW_MS + 1;
    expect(await w.post("unix", "account.recover", recoverInput("hana", "reset")).reply).toMatchObject({ status: 200, body: { accountId: "hana" } });
    expect(w.ledger.map(entry => entry.author)).toEqual(Array(2).fill({ principalId: "operator", authenticationMethod: "local_socket" }));
    expect(w.calls).toHaveLength(2);
    expect(await w.f.records()).toEqual(["op-1 operator completed"]);
  });

  it("secret safety: neither the database files, the retained records, the audit nor the logs hold a password, the email or the name", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana");
    const replies = [
      await w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "s-1" }).reply,
      await w.post("unix", "account.recover", recoverInput("hana", "reset"), { key: "s-2" }).reply,
      await w.post("unix", "account.recover", recoverInput()).reply,
    ];
    for (const reply of replies) expect(reply.status).toBe(200);
    // Refusals of every kind carry no input either.
    w.next({ reject: "before", error: new Error(`bcrypt failed on ${PASSWORD}`) });
    replies.push(await w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "s-3" }).reply);
    w.next({ reject: "in-transaction", error: new Error(`disk full ${NEW_PASSWORD}`) });
    replies.push(await w.post("unix", "account.recover", recoverInput(), { key: "s-4" }).reply);
    expect(replies.slice(3).map(reply => reply.status)).toEqual([500, 409]);
    secretFree(replies, "replies");
    secretFree(await w.durable(), "rows");
    secretFree(await w.all("SELECT * FROM operation_idempotency"), "records");
    secretFree(w.f.logs.lines, "logs");
    secretFree(databaseBytes(w.f), "database files");
  });

  it("refuses a missing, non-account, agent or disabled target at the commit point; a safe provider refusal keeps its reason, anything else is internal", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana"); await w.f.human("sleepy"); await w.f.agent("bot");
    expect(await w.post("unix", "account.disable", { accountId: "sleepy" }).reply).toMatchObject({ status: 200 });
    const snapshot = await w.durable();
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      for (const [listener, options] of [["api", { cookie: ada }], ["unix", {}]] as const) {
        const label = `${listener} ${id}`;
        expect(await w.post(listener, id, inputs[id]("nobody"), { ...options, key: `${listener}-${id}-nobody` }).reply, label).toMatchObject({ status: 404, body: before("not_found", 404, "account_not_found") });
        expect(await w.post(listener, id, inputs[id]("operator"), options).reply, label).toMatchObject({ status: 404, body: before("not_found", 404, "account_not_found") });
        expect(await w.post(listener, id, inputs[id]("bot"), options).reply, label).toMatchObject({ status: 400, body: invalid("invalid_account_kind") });
        expect(await w.post(listener, id, inputs[id]("sleepy"), { ...options, key: `${listener}-${id}-sleepy` }).reply, label).toMatchObject({ status: 409, body: before("conflict", 409, "account_disabled") });
      }
    }
    expect(w.ledger).toEqual([]);
    expect(await w.durable()).toEqual(snapshot);
    w.next({ reject: "before", error: new OperationError("conflict", "email_in_use") });
    expect(await w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "taken" }).reply).toMatchObject({ status: 409, body: before("conflict", 409, "email_in_use") });
    w.next({ reject: "before", error: new OperationError("unavailable", "recovery_unavailable") });
    expect(await w.post("unix", "account.recover", recoverInput()).reply).toMatchObject({ status: 503, body: { error: { category: "unavailable", reason: "recovery_unavailable", effect: "not_started" } } });
    w.next({ reject: "before", error: new Error(`hash failed for ${PASSWORD}`) });
    const leaked = await w.post("api", "account.enroll", enrollInput(), { cookie: ada }).reply;
    expect(leaked).toMatchObject({ status: 500, body: before("internal", 500, "unexpected_failure") });
    secretFree(leaked);
    expect(await w.f.records()).toEqual([]);
    // The refused key is free again: the same request now succeeds.
    expect(await w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "taken" }).reply).toMatchObject({ status: 200, body: { accountId: "hana" } });
  });

  it("past the commit point a failed write is an unknown outcome, retained as such and never retried through the provider", async () => {
    const w = await world("better-auth");
    await w.f.human("hana");
    const unknown = error("outcome_unknown", 409, "effect_interrupted", "inspect_first", "unknown");
    w.next({ reject: "in-transaction", error: new Error(`disk full ${NEW_PASSWORD}`) });
    const failed = await w.post("unix", "account.recover", recoverInput(), { key: "u-1" }).reply;
    expect(failed).toMatchObject({ status: 409, body: unknown });
    secretFree(failed);
    expect(await w.post("unix", "account.recover", recoverInput(), { key: "u-1" }).reply).toMatchObject({ status: 409, body: { error: { category: "outcome_unknown", effect: "unknown" } } });
    expect(w.calls).toHaveLength(1);
    expect(await w.f.records()).toEqual(["u-1 operator unknown"]);
  });

  it("a stale login is refused before the provider and again at the commit point; the unix operator is exempt", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana");
    const stale = before("login_stale", 403, "fresh_login_required", "reauthenticate");
    // A login that went stale while the password was hashed: refused inside the borrow, before anything is written.
    // It is fresh, one second short of the window, when the request is admitted; the hash takes that second, so
    // the login crosses the window while the listener's 10 s release deadline, counted from admission, is still live.
    w.f.clock.now += FRESH_LOGIN_WINDOW_MS - 1_000;
    w.next({ beforeCommit: () => { w.f.clock.now += 1_000; } });
    expect(await w.post("api", "account.recover", recoverInput(), { cookie: ada, key: "late" }).reply).toMatchObject({ status: 403, body: stale });
    expect(w.calls).toHaveLength(1);
    expect(w.ledger).toEqual([]);
    const snapshot = await w.durable();
    expect(snapshot.records).toEqual([]);
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id](), { cookie: ada }).reply, id).toMatchObject({ status: 403, body: stale });
      expect(await w.post("api", id, inputs[id](), { cookie: ada, key: `stale-${id}` }).reply, id).toMatchObject({ status: 403, body: stale });
    }
    expect(w.calls).toHaveLength(1);
    expect(await w.durable()).toEqual(snapshot);
    expect(await w.post("unix", "account.recover", recoverInput()).reply).toMatchObject({ status: 200, body: { accountId: "hana" } });
  });

  it("refuses a human without accounts:manage, a revoked admin role and a removed session before the provider", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true }), pat = await w.person("pat");
    await w.f.human("hana");
    const snapshot = await w.durable();
    const forbidden = before("forbidden", 403, "permission_denied");
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id](), { cookie: pat, key: "p" }).reply, id).toMatchObject({ status: 403, body: forbidden });
      // Not even for its own account.
      expect(await w.post("api", id, inputs[id]("pat"), { cookie: pat }).reply, id).toMatchObject({ status: 403, body: forbidden });
    }
    await w.f.admitted(() => { w.f.database.prepare("DELETE FROM account_grants WHERE account_id='ada'").run(); });
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) expect(await w.post("api", id, inputs[id](), { cookie: ada }).reply, id).toMatchObject({ status: 403, body: forbidden });
    await w.admin("ada");
    const session = w.sessions.get(ada)!;
    w.f.provider.store.sessions.delete(session.sessionId);
    w.f.provider.store.evidenceRows.delete(session.sessionId);
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id](), { cookie: ada, key: "k" }).reply, id)
        .toMatchObject({ status: 401, body: error("unauthenticated", 401, "invalid_credential", "reauthenticate", null) });
      expect(await w.post("api", id, inputs[id]()).reply, id).toMatchObject({ status: 401, body: { error: { category: "unauthenticated" } } });
    }
    expect(w.calls).toEqual([]);
    expect(await w.durable()).toEqual(snapshot);
  });

  it("an agent, even an admin, is refused as human_only on the API, never sees the M† tools on MCP, and a direct call is answered like an unknown tool", async () => {
    const w = await world("better-auth");
    await w.f.human("hana"); await w.f.agent("bot"); await w.admin("bot");
    const bot = w.f.agents.get("bot")!;
    const snapshot = await w.durable();
    const humanOnly = before("forbidden", 403, "human_only");
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("api", id, inputs[id](), { secret: bot, key: "a-1" }).reply, id).toMatchObject({ status: 403, body: humanOnly });
      expect(await w.post("api", id, inputs[id]("bot"), { secret: bot }).reply, id).toMatchObject({ status: 403, body: humanOnly });
    }
    const releases = { read: vi.spyOn(w.runtime.runner, "readRelease"), mutation: vi.spyOn(w.runtime.runner, "mutationRelease") };
    // D1c-2: connecting is the SDK's initialize, which opens exactly one coordination session, protocol only and never a
    // tool. From here no mutation release may run at all.
    const connected = await w.client(bot);
    expect(releases.mutation.mock.calls.map(([operation]) => operation.id)).toEqual(["coordination.open"]);
    await expect(releases.mutation.mock.results[0]!.value).resolves.toEqual({ status: "committed" });
    releases.mutation.mockClear();
    expect((await connected.listTools()).tools.map(tool => tool.name)).toEqual(ORDINARY_TOOLS);
    const unknown = await w.call("no_such_tool", {}, bot);
    expect(mcpError(unknown)).toEqual(notFound);
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      for (const args of [inputs[id](), { ...inputs[id](), idempotencyKey: "k" }, { ...inputs[id](), password: "short" }, { invalid: true }]) {
        const reply = await w.call(toolOf(id), args, bot);
        expect(reply.body, id).toEqual(unknown.body);
        secretFree(reply, id);
      }
    }
    expect(releases.mutation).not.toHaveBeenCalled();
    expect(releases.read.mock.calls.every(([operation]) => operation.id === "session.describe")).toBe(true);
    await untouched(w, snapshot);
  });

  it("MCP refuses a provider cookie before anything else, so a human never reaches the tools there", async () => {
    const w = await world("better-auth");
    await w.person("ada", { admin: true });
    await w.f.human("hana");
    const snapshot = await w.durable(), mints = w.counts.mint;
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      const reply = await w.rpcRaw(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolOf(id), arguments: inputs[id]() } }), undefined,
        { Cookie: "__Secure-wtc.session_token=x" });
      expect(reply, id).toMatchObject({ status: 401, body: error("unauthenticated", 401, "provider_cookie_not_supported", "reauthenticate", null) });
    }
    expect(w.counts.mint).toBe(mints);
    await untouched(w, snapshot);
  });

  it("the worker listener never serves a provider account operation, even for an agent it accepts", async () => {
    const w = await world("better-auth");
    await w.f.human("hana"); await w.f.agent("bot");
    const bot = w.f.agents.get("bot")!;
    expect((await w.post("worker", "session.describe", {}, { secret: bot }).reply).status).toBe(200);
    const snapshot = await w.durable(), mints = w.counts.mint;
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("worker", id, inputs[id](), { secret: bot, key: "k" }).reply, id).toMatchObject({ status: 404, body: notFound });
    }
    expect(w.counts.mint).toBe(mints);
    await untouched(w, snapshot);
  });

  it("answers provider_unavailable without a provider, after authorization", async () => {
    const w = await world("better-auth", { provider: null });
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana"); await w.f.agent("bot");
    for (const id of ACCOUNT_PROVIDER_OPERATION_IDS) {
      expect(await w.post("unix", id, inputs[id](), { key: `none-${id}` }).reply, id).toMatchObject({ status: 503, body: before("unavailable", 503, "provider_unavailable") });
      expect(await w.post("api", id, inputs[id](), { cookie: ada }).reply, id).toMatchObject({ status: 503, body: before("unavailable", 503, "provider_unavailable") });
      expect(await w.post("api", id, inputs[id](), { secret: w.f.agents.get("bot")! }).reply, id).toMatchObject({ status: 403, body: before("forbidden", 403, "human_only") });
    }
    expect(await w.f.records()).toEqual([]);
  });
});

describe("provider account operations: malformed requests and lost answers", () => {
  it("malformed HTTP bodies, oversized bodies and duplicate keys are refused before the provider, without echoing the input", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana");
    const snapshot = await w.durable();
    const raws = [`{"accountId":"hana","password":"${PASSWORD}"`, `["${PASSWORD}"]`, `"${PASSWORD}"`, `{"accountId":"hana","password":"${PASSWORD}","password":"${PASSWORD}"}`, ""];
    for (const raw of raws) {
      for (const [listener, options] of [["api", { cookie: ada }], ["unix", {}]] as const) {
        const reply = await w.post(listener, "account.enroll", undefined, { ...options, raw }).reply;
        expect(reply.status, `${listener} ${raw}`).toBe(400);
        expect(reply.body, `${listener} ${raw}`).toMatchObject({ error: { category: "invalid_request" } });
        secretFree(reply, `${listener} ${raw}`);
      }
    }
    // Over the unix ceiling (16 KiB) and the API ceiling (64 KiB): refused before admission.
    const tooLarge = error("payload_too_large", 413, "request_too_large", "none", null);
    expect(await w.post("unix", "account.enroll", { ...enrollInput(), name: "n".repeat(17 * 1024) }).reply).toMatchObject({ status: 413, body: tooLarge });
    expect(await w.post("api", "account.enroll", { ...enrollInput(), name: "n".repeat(65 * 1024) }, { cookie: ada }).reply).toMatchObject({ status: 413, body: tooLarge });
    await untouched(w, snapshot);
  });

  it("MCP protocol and envelope refusals reach neither the operation nor the provider and echo no secret", async () => {
    const w = await world("open");
    const snapshot = await w.durable();
    const mutation = vi.spyOn(w.runtime.runner, "mutationRelease");
    const messages = [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "account_enroll", arguments: `password=${PASSWORD}` } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { arguments: enrollInput() } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "account_enroll", arguments: enrollInput(), task: {} } },
      { jsonrpc: "1.0", id: 4, method: "tools/call", params: { name: "account_recover", arguments: recoverInput() } },
      { jsonrpc: "2.0", id: 5, method: "tools/calls", params: { name: "account_recover", arguments: recoverInput() } },
      { jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "account_enroll", arguments: [PASSWORD] } },
    ];
    for (const message of messages) {
      const reply = await w.rpcRaw(JSON.stringify(message));
      expect(reply.status, JSON.stringify(message).slice(0, 60)).toBeLessThan(500);
      secretFree(reply, JSON.stringify(message).slice(0, 60));
    }
    for (const raw of [`{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"account_enroll","arguments":{"password":"${PASSWORD}"}}`, `["${PASSWORD}"]`]) {
      const reply = await w.rpcRaw(raw);
      expect(reply.status).toBe(400);
      secretFree(reply, raw.slice(0, 60));
    }
    expect(mutation).not.toHaveBeenCalled();
    await untouched(w, snapshot);
  });

  it("an answer lost after the commit point is completed and retained; the keyed retry is the receipt the provider audited, without a second effect", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana");
    const entered = pause(), release = pause();
    w.next({ afterCommit: async () => { entered.done(); await release.promise; } });
    const pending = w.post("api", "account.recover", recoverInput(), { cookie: ada, key: "lost" });
    await entered.promise;
    pending.call.destroy();
    await expect(pending.reply).rejects.toThrow();
    // Let the adapter observe the departure before the provider writes.
    await new Promise(resolve => setTimeout(resolve, 50));
    release.done();
    await w.adapters.api.drain();
    expect(w.ledger).toHaveLength(1);
    expect(await w.f.records()).toEqual(["lost account:ada completed"]);
    const retry = await w.post("api", "account.recover", recoverInput(), { cookie: ada, key: "lost" }).reply;
    expect(retry).toMatchObject({ status: 200, body: { accountId: "hana", revision: w.ledger[0].revision } });
    expect(Object.keys(retry.body)).toEqual(["accountId", "revision"]);
    expect(w.calls).toHaveLength(1);
  });

  it("a caller gone before the commit point writes nothing and retains nothing; the keyed retry runs the change once", async () => {
    const w = await world("better-auth");
    const ada = await w.person("ada", { admin: true });
    await w.f.human("hana");
    const entered = pause(), release = pause();
    w.next({ beforeCommit: async () => { entered.done(); await release.promise; } });
    const pending = w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "gone" });
    await entered.promise;
    pending.call.destroy();
    await expect(pending.reply).rejects.toThrow();
    await new Promise(resolve => setTimeout(resolve, 50));
    release.done();
    await w.adapters.api.drain();
    expect(w.ledger).toEqual([]);
    expect(await w.f.records()).toEqual([]);
    const retry = await w.post("api", "account.enroll", enrollInput(), { cookie: ada, key: "gone" }).reply;
    expect(retry).toMatchObject({ status: 200, body: { accountId: "hana", revision: expect.stringMatching(REVISION) } });
    expect(w.ledger).toEqual([expect.objectContaining({ operation: "enroll", revision: retry.body.revision })]);
    expect(w.calls).toHaveLength(2);
    expect(await w.f.records()).toEqual(["gone account:ada completed"]);
  });
});
