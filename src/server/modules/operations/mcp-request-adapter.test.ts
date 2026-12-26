// test-tier: heavy (network listeners, durable SQLite stores)
import { TEST_RUN_TOOLS } from "@/server/transports/test-run-expectations-fixture";
import { USER_BACKUP_TOOLS } from "@/server/transports/user-backup-expectations-fixture";
import { VAULT_ACCOUNT_TOOLS, VAULT_TOOLS } from "@/server/transports/vault-expectations-fixture";
import { REMOTE_TOOLS, WORKER_TOOLS } from "@/server/transports/remote-expectations-fixture";
import { CONFIG_TOOLS, PROFILE_TOOLS, TEST_CONFIG_TOOLS } from "./configuration-expectations-fixture";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { SqliteStateStore } from "@/server/sqlite-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { resolveAppPaths } from "@/server/paths";
import { IdentityService } from "@/server/modules/identity";
import { createOperationsMcp, isFullAuthorityTool, isOperationsMcpOrigin, OPERATIONS_MCP_TOOLS, OPERATIONS_MCP_ENVELOPE_OVERHEAD } from "@/server/transports/operations-mcp";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS, operationsFailure, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { createBoundaryDriver, conform, ConformanceFailure } from "./http-boundary-driver";
import { installationPermissions, projectId, projectPermissions, type PublicOperationError } from "@/shared/contracts/operations";
import { MAX_DESCRIBED_BYTES, MAX_DESCRIBED_PROJECTS, sessionDescribe } from "./session-describe";
import { acceptanceTable, resolveAcceptance } from "./acceptance";
import { hash, iso, NOW, token } from "./adapters/credential-verifier-fixture";
import { OPERATIONS_MCP_RESOURCE_TEMPLATES, projectResourceListing, projectResourceTarget } from "@/server/transports/operations-mcp-resources";
import { OperationError, publicError } from "./errors";
import {
  checkKnowledgeExpectations, EXPECTED_KNOWLEDGE_AGENT_TOOLS, EXPECTED_KNOWLEDGE_ATTACHMENT_IDS, EXPECTED_KNOWLEDGE_FULL_AUTHORITY_ONLY, EXPECTED_KNOWLEDGE_IDS,
  EXPECTED_KNOWLEDGE_TOOLS, EXPECTED_KNOWLEDGE_WRITES,
} from "./knowledge-expectations-fixture";
import { BACKUP_TOOLS } from "@/server/transports/backup-expectations-fixture";
import { CAPACITY_TOOLS, DIAGNOSTIC_TOOLS, RUNTIME_LOGS_TOOLS, STORAGE_TOOLS } from "@/server/transports/system-expectations-fixture";

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); vi.restoreAllMocks(); });
const pause = () => { let done!: () => void; const promise = new Promise<void>(resolve => { done = resolve; }); return { promise, done }; };
const list = { jsonrpc: "2.0", id: 7, method: "tools/list" };
const call = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "session_describe", arguments: {} } };
const initialize = { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } } };
const notification = { jsonrpc: "2.0", method: "notifications/initialized" };
/**
 * The tools/list answer by caller, declared here (the Knowledge tools from the independent fixture, never the catalogue):
 * full authority sees every M† tool, an agent every tool but the account, token, role and approval tools (D3-2b); every caller
 * sees the five attachment tools (D3-2c), the six project and registration mutations beside the project reads (D3-3b,
 * none M†) and the project wait after project_status (D3-3c, not M†).
 */
const PROJECT_TOOLS = ["project_archive", "project_create", "project_list", "project_restore", "project_status", "project_wait", "project_worktrees",
  "registration_attach", "registration_detach", "registration_move"];
/** D3-5: the claim and runtime tools, every caller's (no forced release or stop on MCP), in the registry's order. */
const CLAIM_TOOLS = ["claim_acquire", "claim_release", "claim_renew"];
const RUNTIME_TOOLS = ["runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch"];
const FULL_MCP_TOOLS = ["account_create", "account_disable", "account_enroll", "account_get", "account_list", "account_recover", "account_token_issue", "account_token_revoke",
  "admin_role_grant", "admin_role_revoke", ...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_TOOLS, ...PROFILE_TOOLS, ...PROJECT_TOOLS, ...REMOTE_TOOLS, "role_grant", "role_list", "role_revoke", ...RUNTIME_TOOLS,
  ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_TOOLS, ...WORKER_TOOLS];
const AGENT_MCP_TOOLS = [...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_AGENT_TOOLS, ...PROFILE_TOOLS, ...PROJECT_TOOLS, ...REMOTE_TOOLS, ...RUNTIME_TOOLS,
  ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_ACCOUNT_TOOLS];

type Fault = "premature_write" | "early_release" | "omit_list_authentication";
async function fixture(mode = "open", limits?: Parameters<typeof createOperationsMcp>[0]["limits"], fault?: Fault, projectIds = ["project-a"]) {
  const root = mkdtempSync(join(tmpdir(), "operations-mcp-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict", admissionTimeoutMs: 75 });
  cleanups.push(() => store.close());
  const admission = store.admission;
  vi.spyOn(store, "admission", "get").mockReturnValue(admission);
  // Schema 57 retired the owner kind: no fixture can store a live owner or owner session. The retired-credential proof of an
  // upgraded former owner is its own case in http-boundary-conformance.test.ts; the worker and an unknown machine stay controls here.
  const db = ownedFixtureDatabase(store), installation = token("wsi"), agent = token("wts"), other = token("wts"), worker = token("wts");
  await admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: mode as "open", token: { id: installation.slice(4, 40), prefix: installation.slice(0, 40), verifierHash: hash(installation), createdAt: iso(NOW) } }, "fixture", "fixture");
    for (const [id, kind, secret, credentialKind] of [["agent", "agent", agent, "agent_token"], ["other", "agent", other, "agent_token"], ["worker", "worker", worker, "worker_token"]] as const) {
      store.savePrincipal({ id, kind, status: "active" }, "fixture");
      store.saveCredential({ id: secret.slice(4, 40), principalId: id, kind: credentialKind, label: "fixture", tokenPrefix: secret.slice(0, 40), verifierHash: hash(secret), status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    }
    for (const id of projectIds) store.saveKnowledgeProject({ id, name: "fixture", status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
  });
  const used = vi.spyOn(store, "recordCredentialUsed");
  const legacy = vi.spyOn(IdentityService.prototype, "authenticateBearer");
  const state = { maintenance: false, stopping: false, configChanged: false, offset: 0 };
  const eligibility = createControllerOperationEligibility({ maintenance: () => state.maintenance, stopping: () => state.stopping, configurationRestartRequired: () => state.configChanged, runtime: () => undefined });
  const built = buildOperationsRuntime({ store, activeMode: mode, now: () => Date.now() + state.offset, logs: { controller() {} }, provider: null,
    eligibility, projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } }, requestBudget: new AuthenticationRequestBudget(16, 4), listeners: { mcp: () => true, api: () => true } });
  if (!built.supported) throw new Error("fixture mode unsupported");
  const handles: Promise<void>[] = [];
  const hooks: { beforeHandle?: (request: IncomingMessage, response: ServerResponse) => void; beforeFinal?: (response: ServerResponse) => void | Promise<void>; beforeMint?: (signal?: AbortSignal) => void | Promise<void> } = {};
  let currentResponse!: ServerResponse;
  const minted = vi.fn(async (...args: Parameters<typeof built.mint>) => {
    await hooks.beforeMint?.(args[3].signal);
    return built.mint(...args);
  });
  const readRelease: typeof built.runner.readRelease = async (operation, context, input, options) => {
    if (options.expectedCanonical !== undefined) {
      const response = currentResponse;
      if (fault === "premature_write") response.end(JSON.stringify({ stale: true }));
      await hooks.beforeFinal?.(response);
    }
    return built.runner.readRelease(operation, context, input, options);
  };
  const runtime = { ...built, mint: minted, runner: { readRelease, queryRelease: built.runner.queryRelease.bind(built.runner), mutationRelease: built.runner.mutationRelease.bind(built.runner),
    waitRelease: built.runner.waitRelease.bind(built.runner), streamRelease: built.runner.streamRelease.bind(built.runner) } } satisfies OperationsHttpRuntime;
  const adapter = createOperationsMcp({ runtime, limits });
  const httpAdapter = createOperationsHttp({ runtime, listener: "api", limits });
  // Fault owners are deliberate negative controls; the actual adapter is unchanged.
  let brokenActive = 0;
  const server = createServer((request, response) => {
    currentResponse = response;
    if (fault === "omit_list_authentication" && request.headers["x-omit-authentication"]) {
      response.end(JSON.stringify({ jsonrpc: "2.0", id: 7, result: { tools: OPERATIONS_MCP_TOOLS } })); return;
    }
    if (fault === "early_release") {
      if (brokenActive) { operationsFailure(response, { category: "busy", reason: "listener_capacity", retry: "retry", effect: null, status: 503 }); return; }
      brokenActive++; response.once("close", () => { brokenActive--; });
    }
    hooks.beforeHandle?.(request, response);
    const handle = (request.url === "/api/operations/session.describe" ? httpAdapter : adapter).handle(request, response); handles.push(handle);
    void handle;
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { adapter.stop(); httpAdapter.stop(); server.closeAllConnections(); await adapter.drain(); await httpAdapter.drain(); await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())); });
  const driver = createBoundaryDriver({ kind: "api", server, legacyPath: "/unused", close: async () => {}, acceptedCredentials: [] });
  const auth = (secret?: string): Record<string, string> => secret ? { Authorization: `Bearer ${secret}` } : {};
  const send = (body: unknown = call, secret?: string, headers: Record<string, string> = {}, extra: Parameters<typeof driver.send>[0] = {}) => driver.send({ path: "/mcp/operations", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...auth(secret), ...headers }, ...extra });
  const client = async (secret?: string) => {
    const c = new Client({ name: "conformance", version: "1" }); cleanups.push(() => c.close());
    await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp/operations`), { requestInit: { headers: auth(secret) } }));
    return c;
  };
  const credential = mode === "token" ? installation : mode === "better-auth" ? agent : undefined;
  const grant = () => admission.run(() => db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('agent','reader','project','project-a',?)").run(iso(NOW)));
  return { root, store, db, admission, state, built, runtime, minted, hooks, handles, adapter, server, driver, send, client, installation, agent, other, worker, credential, used, legacy, grant };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const operationError = (reply: Awaited<ReturnType<Fixture["send"]>["reply"]>) => reply.body.error?.data ?? reply.body.error;
async function exactNegative(assertion: string, observed: unknown, expected: unknown) {
  let failure: unknown;
  try { conform(assertion, observed, expected); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(ConformanceFailure);
  expect(failure).toMatchObject({ assertion, observed, expected });
}

describe("request-scoped MCP adapter", () => {
  it.each(["open", "token", "better-auth"])("%s: real SDK sequential initialize, notification, list and call, with no usage writer", async mode => {
    const f = await fixture(mode), client = await f.client(f.credential);
    // M†: the account, provider account, token, role, approval, Vault key recovery and worker registration tools are listed for full authority (open and token) and never for an agent (better-auth).
    const full = mode !== "better-auth";
    checkKnowledgeExpectations();
    expect(FULL_MCP_TOOLS).toHaveLength(136); expect(AGENT_MCP_TOOLS).toHaveLength(120);
    for (const id of EXPECTED_KNOWLEDGE_ATTACHMENT_IDS) expect(AGENT_MCP_TOOLS, id).toContain(`knowledge_${id.slice("knowledge.".length)}`);
    expect((await client.listTools()).tools.map(t => t.name)).toEqual(full ? FULL_MCP_TOOLS : AGENT_MCP_TOOLS);
    const result = await client.callTool({ name: "session_describe", arguments: {} });
    expect(result.structuredContent).toMatchObject({ mode, listener: "mcp", actor: { kind: mode === "better-auth" ? "agent" : "installation", accountId: mode === "better-auth" ? "agent" : null } });
    expect(f.minted).toHaveBeenCalledTimes(4);
    expect(f.minted.mock.calls.every(args => args[0] === "mcp")).toBe(true);
    // D1c-2: initialize mints an open presentation; the notification, the listing and the call present the delivered handle.
    const presentations = f.minted.mock.calls.map(args => args[4]);
    expect(presentations.map(presentation => presentation?.kind ?? null)).toEqual(["open", "active", "active", "active"]);
    const handles = presentations.slice(1).map(presentation => presentation && "secret" in presentation ? presentation.secret : null);
    expect(new Set(handles).size).toBe(1); expect(handles[0]).toMatch(/^wcs_/);
    expect(f.legacy).not.toHaveBeenCalled(); expect(f.used).not.toHaveBeenCalled();
    expect(await f.admission.run(() => f.db.prepare("SELECT last_used_at FROM principal_credentials").all())).toEqual(Array(3).fill({ last_used_at: null }));
    // The catalogue is the MCP registry minus exactly the three protocol operations, which the registry does carry and no tool names.
    const protocol = ["coordination.close", "coordination.open", "coordination.renew"];
    const registered = f.built.registry.idsOn("mcp");
    for (const id of protocol) expect(registered).toContain(id);
    expect(OPERATIONS_MCP_TOOLS.map(t => t.operation)).toEqual(registered.filter(id => !protocol.includes(id)));
    expect(registered).toHaveLength(OPERATIONS_MCP_TOOLS.length + protocol.length);
    expect(OPERATIONS_MCP_TOOLS.filter(t => t.operation.startsWith("coordination.") || t.name.startsWith("coordination"))).toEqual([]);
    expect(new Set(OPERATIONS_MCP_TOOLS.map(t => t.name)).size).toBe(OPERATIONS_MCP_TOOLS.length);
    // D3-2b and D3-2c, independently of the catalogue: each Knowledge tool names its operation, refuses extra fields,
    // advertises the reserved key exactly when it writes (create_thread, the eleven content writes and the upload), and
    // only approval is M†.
    for (const [index, id] of EXPECTED_KNOWLEDGE_IDS.entries()) {
      const tool = OPERATIONS_MCP_TOOLS.find(t => t.name === EXPECTED_KNOWLEDGE_TOOLS[index]);
      expect(tool?.operation, id).toBe(id);
      expect(tool!.inputSchema.additionalProperties, id).toBe(false);
      const writes = EXPECTED_KNOWLEDGE_WRITES.includes(id);
      expect(Object.keys(tool!.inputSchema.properties).includes("idempotencyKey"), id).toBe(writes);
      expect(isFullAuthorityTool(tool!), id).toBe(EXPECTED_KNOWLEDGE_FULL_AUTHORITY_ONLY.includes(id));
    }
    if (!full) {
      // A direct M† approval call by an agent is answered exactly like an unknown tool, whatever its arguments, granted or not;
      // the sibling read on the same project is dispatched once the agent may read it.
      const named = (name: string, args: Record<string, unknown>) => f.send({ ...call, params: { name, arguments: args } }, f.credential).reply;
      const unknown = await named("no_such_tool", {});
      expect(unknown.body.result.isError).toBe(true);
      expect(unknown.body.result.structuredContent.error.reason).toBe("operation_not_found");
      const approve = [{ projectId: "project-a", memoryId: "m-1", expectedRevision: 1 }, { projectId: "project-a", memoryId: "m-1", expectedRevision: 1, idempotencyKey: "k" }, { invalid: true }];
      for (const args of approve) expect((await named("knowledge_approve_memory", args)).body, JSON.stringify(args)).toEqual(unknown.body);
      expect((await named("knowledge_memories", { projectId: "project-a" })).body.result.structuredContent.error).toMatchObject({ category: "not_found" });
      await f.grant();
      for (const args of approve) expect((await named("knowledge_approve_memory", args)).body, `granted ${JSON.stringify(args)}`).toEqual(unknown.body);
      const read = await named("knowledge_memories", { projectId: "project-a" });
      expect(read.body.result.isError ?? false).toBe(false);
      expect(read.body.result.structuredContent).toMatchObject({ items: [] });
      expect(f.used).not.toHaveBeenCalled(); expect(f.legacy).not.toHaveBeenCalled();
    }
  });

  it.each(["open", "token", "better-auth"])("%s: exact acceptance table on every JSON-RPC method", async mode => {
    const f = await fixture(mode);
    for (const message of [initialize, notification, list, call]) {
      for (const secret of [undefined, f.installation, f.agent, f.worker, "unrecognized", token("wts")]) {
        const wire = secret ? { bearers: [{ class: secret.startsWith("wsi_") ? "installation_token" as const : secret.startsWith("wts_") ? "agent_token" as const : "unrecognized" as const, secret }], providerSession: null, browserHeaders: false, legacySecret: false } : { bearers: [], providerSession: null, browserHeaders: false, legacySecret: false };
        const accepted = resolveAcceptance(mode, "mcp", wire);
        const reply = await f.send(message, secret).reply;
        const invalid = secret === f.worker || (secret?.startsWith("wts_") && secret !== f.agent);
        const reason = !accepted.accepted ? accepted.reason : invalid ? "invalid_credential" : null;
        if (reason) expect(operationError(reply)).toMatchObject({ category: "unauthenticated", reason });
        else expect(reply.status).toBe(message === notification ? 202 : 200);
        // D1c-2: the handle is the answer of a successful initialize alone; an unbound request never receives one.
        const handle = reply.headers["mcp-session-id"];
        if (message === initialize && !reason) expect(handle).toMatch(/^wcs_/);
        else expect(handle).toBeUndefined();
      }
    }
    expect(acceptanceTable.filter(row => row.mode === mode && row.listener === "mcp")).toHaveLength(1);
  });

  it("separates concurrent principals with identical RPC IDs and ignores resumption and look-alike headers", async () => {
    const f = await fixture("better-auth");
    const replies = await Promise.all([f.agent, f.other].map(secret => f.send(call, secret, { "Last-Event-ID": "forged", "X-Mcp-Session-Id": "forged" }).reply));
    expect(replies.map(r => r.body.result.structuredContent.actor.accountId)).toEqual(["agent", "other"]);
    expect(replies.map(r => r.body.id)).toEqual([7, 7]);
    expect(replies.every(r => r.headers["mcp-session-id"] === undefined)).toBe(true);
  });

  it("D1c-2: refuses a forged, repeated or malformed handle and the other listeners' coordination headers before the SDK", async () => {
    const f = await fixture("better-auth");
    const connect = vi.spyOn(Server.prototype, "connect");
    const presentation = { category: "unauthenticated", status: 401, reason: "invalid_coordination_presentation", retry: "reauthenticate", effect: null };
    // A grammar-valid forged handle reaches mint and is a coordination refusal: JSON-RPC -32000 over HTTP 200, never an unbound success.
    const forged = await Promise.all([f.agent, f.other].map(secret => f.send(call, secret, { "Mcp-Session-Id": "forged" }).reply));
    for (const reply of forged) {
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: "invalid_coordination_presentation", data: presentation } });
      expect(reply.headers["mcp-session-id"]).toBeUndefined();
    }
    expect(f.minted).toHaveBeenCalledTimes(2);
    expect(f.minted.mock.calls.map(args => args[4])).toEqual([{ kind: "active", secret: "forged" }, { kind: "active", secret: "forged" }]);
    // Without a JSON-RPC ID the same refusal of the verified caller is an HTTP 409 conflict: no 401 reauthorization, no 404 resend.
    const silent = await f.send(notification, f.agent, { "Mcp-Session-Id": "forged" }).reply;
    expect(silent.status).toBe(409);
    expect(silent.body).toEqual({ error: { category: "conflict", status: 409, reason: "invalid_coordination_presentation", retry: "none", effect: null } });
    expect(silent.headers["mcp-session-id"]).toBeUndefined(); expect(silent.headers["retry-after"]).toBeUndefined();
    // A notification without a valid credential keeps the credential's own 401.
    const unverified = await f.send(notification, "unrecognized", { "Mcp-Session-Id": "forged" }).reply;
    expect(unverified.status).toBe(401); expect(unverified.body.error).toMatchObject({ category: "unauthenticated", reason: "unrecognized_credential" });
    // Repeated, malformed, or the API and unix headers: refused before mint, before the body.
    const before = f.minted.mock.calls.length, body = JSON.stringify(call);
    const raw = (...headers: string[]) => f.send(call, undefined, {}, { headers: ["Host", "localhost", "Content-Length", String(Buffer.byteLength(body)), "Content-Type", "application/json",
      "Accept", "application/json, text/event-stream", "Authorization", `Bearer ${f.agent}`, ...headers] }).reply;
    for (const headers of [["Mcp-Session-Id", "forged", "Mcp-Session-Id", "forged"], ["Mcp-Session-Id", "forged", "mcp-session-id", "other"], ["Mcp-Session-Id", "has space"],
      ["Mcp-Session-Id", "x".repeat(257)], ["Coordination-Session", "forged"], ["Coordination-Operator", "forged"], ["Mcp-Session-Id", "forged", "Coordination-Session", "forged"]]) {
      const reply = await raw(...headers);
      expect(reply.status, headers.join(" ")).toBe(401);
      expect(reply.body, headers.join(" ")).toEqual({ error: presentation });
    }
    expect(f.minted).toHaveBeenCalledTimes(before);
    // An initialize never resumes or ignores a supplied handle.
    const init = await f.send(initialize, f.agent, { "Mcp-Session-Id": "forged" }).reply;
    expect(init.status).toBe(401); expect(init.body).toEqual({ error: presentation });
    expect(init.headers["mcp-session-id"]).toBeUndefined();
    expect(f.minted).toHaveBeenCalledTimes(before);
    expect(connect).not.toHaveBeenCalled();
    expect(await f.admission.run(() => f.db.prepare("SELECT count(*) AS n FROM coordination_sessions").get())).toEqual({ n: 0 });
  });

  it("cookie preflight precedes body, capacity, admission, method and alias checks", async () => {
    const f = await fixture("better-auth", { maxInFlight: 0 });
    const run = vi.spyOn(f.admission, "run");
    const reply = await f.send(call, f.agent, { Cookie: `${SESSION_COOKIE}=opaque`, "Content-Type": "text/plain" }, { path: "/mcp/operations?alias", method: "GET", slow: true }).reply;
    expect(reply.status).toBe(401); expect(operationError(reply).reason).toBe("provider_cookie_not_supported");
    expect(f.minted).not.toHaveBeenCalled(); expect(run).not.toHaveBeenCalled();
  });

  it("rejects batches, methods, aliases, bad Origin and strict-body/header violations", async () => {
    const f = await fixture();
    expect(operationError(await f.send([call]).reply).reason).toBe("invalid_request");
    // D1c-2: GET and every other method answer 405 with Allow: POST, DELETE.
    for (const method of ["GET", "PUT", "PATCH"]) {
      const reply = await f.send(call, undefined, {}, { method }).reply;
      expect(reply.status).toBe(405); expect(reply.headers.allow).toBe("POST, DELETE");
      expect(operationError(reply)).toMatchObject({ category: "invalid_request", reason: "method_not_allowed" });
    }
    // DELETE closes a presented session only: without a handle, with a body or empty, it is refused before mint.
    for (const body of [JSON.stringify(call), ""]) {
      const reply = await f.send(call, undefined, {}, { method: "DELETE", body }).reply;
      expect(reply.status).toBe(401); expect(reply.headers.allow).toBeUndefined();
      expect(operationError(reply)).toMatchObject({ category: "unauthenticated", reason: "invalid_coordination_presentation" });
    }
    for (const path of ["/mcp/operations/", "/mcp/operations?x=1", "/mcp%2foperations", "/x/../mcp/operations", "//mcp/operations", "/mcp/operations.json"]) {
      const reply = await f.send(call, undefined, {}, { path }).reply;
      expect(reply.status).toBe(404); expect(operationError(reply).reason).toBe("operation_not_found");
    }
    const badOrigin = await f.send(call, undefined, { Origin: "https://evil.invalid" }).reply;
    expect(operationError(badOrigin)).toMatchObject({ category: "forbidden", reason: "origin_forbidden" });
    expect(operationError(await f.send(call, undefined, {}, { body: '{"method":"tools/list","method":"tools/call"}' }).reply).reason).toBe("invalid_request");
    expect(operationError(await f.send(call, undefined, {}, { body: Buffer.from([0xff]) }).reply).reason).toBe("invalid_request");
    const duplicate = await f.send(call, undefined, {}, { headers: ["Host", "localhost", "Content-Length", String(Buffer.byteLength(JSON.stringify(call))), "Content-Type", "application/json", "Content-Type", "application/json"] }).reply;
    expect(operationError(duplicate).reason).toBe("invalid_request");
    expect(f.minted).not.toHaveBeenCalled();
  });

  it("bounds request bytes and refuses oversized DTOs before SDK dispatch", async () => {
    const f = await fixture("open", { bodyBytes: 200, responseBytes: 100 });
    expect(operationError(await f.send(call, undefined, {}, { body: JSON.stringify({ data: "x".repeat(201) }) }).reply)).toMatchObject({ reason: "request_too_large", category: "payload_too_large" });
    const originalSend = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send");
    const connect = vi.spyOn(Server.prototype, "connect");
    expect(operationError(await f.send(call).reply)).toMatchObject({ reason: "response_too_large", category: "payload_too_large", status: 413 });
    expect(originalSend).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled();
  });

  it("keeps the operation DTO budget below the transport ceiling with 8 KiB headroom", () => {
    expect(MAX_DESCRIBED_BYTES).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
    expect(OPERATIONS_HTTP_LIMITS.responseBytes - MAX_DESCRIBED_BYTES).toBe(8 * 1024);
  });

  it.each([36, 160])("measures 500 full-authority projects with %i-byte IDs against both default DTO bounds", async idBytes => {
    // Contract grammar: ^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$ (160 ASCII bytes).
    const ids = Array.from({ length: MAX_DESCRIBED_PROJECTS }, (_, index) => projectId(idBytes === 36
      ? `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`
      : `p${String(index).padStart(159, "0")}`));
    expect(() => projectId("p".repeat(161))).toThrow();
    const f = await fixture("open", undefined, undefined, ids);
    const minted = await f.built.mint("mcp", { bearers: [], providerSession: null, legacySecret: false, browserHeaders: false }, null, {});
    if (!minted.ok) throw new Error("full-authority mint required");
    const described = await f.built.runner.run(sessionDescribe, minted.context, {});
    if (!described.ok) throw new Error("description required");
    const dto = described.value, text = JSON.stringify(dto), dtoBytes = Buffer.byteLength(text);
    // Pin the observed prefix length as well as both independent bounds.
    const listed = idBytes === 36 ? 500 : 429;
    expect(dto).toMatchObject({ fullAuthority: true, installationPermissions: [...installationPermissions], projectsTruncated: idBytes === 160 });
    expect(dto.projects).toHaveLength(listed);
    expect(dto.projects).toEqual([...ids].sort().slice(0, listed).map(projectId => ({ projectId, permissions: [...projectPermissions] })));
    expect(dtoBytes).toBe(idBytes === 36 ? 233_874 : 253_912);
    expect(dtoBytes).toBeLessThanOrEqual(MAX_DESCRIBED_BYTES);
    if (idBytes === 160) {
      const next = { projectId: ids[listed], permissions: [...projectPermissions] };
      expect(Buffer.byteLength(JSON.stringify({ ...dto, projects: [...dto.projects, next] }))).toBeGreaterThan(MAX_DESCRIBED_BYTES);
    }
    const http = await f.send({}, undefined, {}, { path: "/api/operations/session.describe" }).reply;
    expect(http.status).toBe(200); expect(http.body).toEqual({ ...dto, listener: "api" });
    expect(Buffer.byteLength(JSON.stringify(http.body))).toBeLessThanOrEqual(MAX_DESCRIBED_BYTES);
    // initialize and notification use the same release witness as tools/call.
    const client = await f.client();
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(FULL_MCP_TOOLS);
    const sent = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send");
    const result = await client.callTool({ name: "session_describe", arguments: {} });
    expect(result.structuredContent).toEqual(dto);
    expect(result.content).toEqual([{ type: "text", text }]);
    expect(result.structuredContent).toEqual(JSON.parse((result.content as { text: string }[])[0].text));
    const messageBytes = Buffer.byteLength(JSON.stringify(sent.mock.calls[0][0]));
    console.info({ idBytes, projects: dto.projects.length, dtoBytes, messageBytes, httpStatus: http.status });
    expect(dtoBytes).toBeLessThanOrEqual(OPERATIONS_HTTP_LIMITS.responseBytes);
    expect(messageBytes).toBeGreaterThan(OPERATIONS_HTTP_LIMITS.responseBytes);
    expect(messageBytes).toBeLessThanOrEqual(3 * OPERATIONS_HTTP_LIMITS.responseBytes + OPERATIONS_MCP_ENVELOPE_OVERHEAD);
  }, 30_000);

  it("refuses a DTO one byte above the shared bound with the identical pre-dispatch HTTP envelope", async () => {
    const base = await fixture();
    const reply = await base.send(call).reply;
    const bytes = Buffer.byteLength(JSON.stringify(reply.body.result.structuredContent));
    const f = await fixture("open", { responseBytes: bytes - 1 });
    const connect = vi.spyOn(Server.prototype, "connect");
    const mcp = await f.send(call).reply;
    const http = await f.send({}, undefined, {}, { path: "/api/operations/session.describe" }).reply;
    expect(http.status).toBe(413); expect(mcp.status).toBe(http.status); expect(mcp.body).toEqual(http.body);
    expect(mcp.body).toEqual({ error: { category: "payload_too_large", reason: "response_too_large", retry: "none", effect: null, status: 413 } });
    expect(connect).not.toHaveBeenCalled();
  });

  it("allows a near-request-limit string RPC ID without charging it to the DTO", async () => {
    const base = await fixture();
    const first = await base.send(call).reply;
    const bytes = Buffer.byteLength(JSON.stringify(first.body.result.structuredContent));
    const f = await fixture("open", { responseBytes: bytes });
    const message = { ...call, id: "x".repeat(OPERATIONS_HTTP_LIMITS.bodyBytes - Buffer.byteLength(JSON.stringify({ ...call, id: "" }))) };
    expect(Buffer.byteLength(JSON.stringify(message))).toBe(OPERATIONS_HTTP_LIMITS.bodyBytes);
    const reply = await f.send(message).reply;
    expect(reply.status).toBe(200); expect(reply.body.id).toBe(message.id);
    expect(reply.body.result.structuredContent).toEqual(first.body.result.structuredContent);
  });

  it("bounds an SDK-produced message before send allocates its Response", async () => {
    const ceiling = 3 * OPERATIONS_HTTP_LIMITS.responseBytes + OPERATIONS_MCP_ENVELOPE_OVERHEAD;
    // Raise only the request fixture bound; envelope allowance stays fixed.
    const f = await fixture("open", { bodyBytes: ceiling + 1024 });
    const originalSend = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send");
    // Protocol produces a method-not-found response echoing this oversized ID.
    const reply = await f.send({ ...call, method: "unknown", id: "x".repeat(ceiling) }).reply;
    expect(operationError(reply)).toMatchObject({ category: "payload_too_large", reason: "response_too_large", status: 413 });
    expect(originalSend).not.toHaveBeenCalled();
    expect(f.minted).toHaveBeenCalledOnce();
  });

  it("bounds SDK Responses that bypass send while buffering, including across chunks", async () => {
    const f = await fixture();
    const ceiling = 3 * OPERATIONS_HTTP_LIMITS.responseBytes + OPERATIONS_MCP_ENVELOPE_OVERHEAD;
    const originalSend = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "send");
    const cancel = vi.fn();
    vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest").mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(ceiling)); controller.enqueue(new Uint8Array(1)); }, cancel,
    })));
    const reply = await f.send(list).reply;
    expect(operationError(reply)).toMatchObject({ category: "payload_too_large", reason: "response_too_large", status: 413 });
    expect(cancel).toHaveBeenCalledOnce(); expect(originalSend).not.toHaveBeenCalled();
  });

  it.each(["stop", "deadline", "disconnect"] as const)("classifies %s during a partial body and retains its slot through response completion", async kind => {
    const f = await fixture("open", { maxInFlight: 1, deadlineMs: kind === "deadline" ? 1_500 : 12_345 });
    const received = pause(), written = pause();
    const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
    cleanups.push(() => { process.off("unhandledRejection", unhandled); });
    let finish!: () => void;
    let end!: ReturnType<typeof vi.spyOn>;
    f.hooks.beforeHandle = (request, response) => {
      request.once("data", received.done);
      if (kind !== "disconnect") {
        const original = response.end.bind(response);
        end = vi.spyOn(response, "end").mockImplementation((...args: Parameters<ServerResponse["end"]>) => {
          finish = () => { original(...args); }; written.done(); return response;
        });
      }
    };
    const pending = f.send(call, undefined, {}, { slow: true }); await received.promise;
    expect(pending.call.writableEnded).toBe(false);
    if (kind === "stop") f.adapter.stop();
    if (kind === "disconnect") {
      pending.call.destroy(); await expect(pending.reply).rejects.toThrow();
    } else {
      await written.promise;
      let drained = false;
      const draining = f.adapter.drain().then(() => { drained = true; });
      try {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(drained).toBe(false); expect(end).toHaveBeenCalledOnce();
      } finally { finish(); }
      const reply = await pending.reply;
      expect(reply.status).toBe(503); expect(reply.headers["retry-after"]).toBe("1");
      expect(reply.body).toEqual({ error: { category: "unavailable", reason: kind === "deadline" ? "request_timed_out" : "request_cancelled", retry: "retry", effect: null, status: 503 } });
      await draining; expect(drained).toBe(true);
    }
    await expect(f.handles[0]).resolves.toBeUndefined(); await f.adapter.drain();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(f.minted).not.toHaveBeenCalled(); expect(unhandled).not.toHaveBeenCalled();
  });

  it.each(["oversized", "strict JSON"] as const)("preserves an examined %s refusal when stop also aborts the request", async kind => {
    // Without a declared larger tool ceiling the outer read is bounded at bodyBytes, so the oversized body is refused while it streams.
    const f = await fixture("open", { bodyBytes: 200, operationBodyBytes: {} });
    f.hooks.beforeHandle = request => {
      const stop = () => { f.adapter.stop(); };
      // The refusal wins settlement; abort before its outer catch runs.
      if (kind === "oversized") queueMicrotask(stop);
      else request.once("end", () => queueMicrotask(stop));
    };
    const reply = await f.send(call, undefined, {}, { body: kind === "oversized" ? JSON.stringify({ data: "x".repeat(201) }) : '{"method":"tools/list","method":"tools/call"}' }).reply;
    const oversized = kind === "oversized";
    expect(reply.status).toBe(oversized ? 413 : 400);
    expect(reply.headers["retry-after"]).toBeUndefined();
    expect(reply.body).toEqual({ error: { category: oversized ? "payload_too_large" : "invalid_request", reason: oversized ? "request_too_large" : "invalid_request", status: oversized ? 413 : 400, retry: "none", effect: null } });
    expect(f.minted).not.toHaveBeenCalled(); await f.adapter.drain();
  });

  // The companion of the case above in the production configuration: the outer read admits the larger
  // tool class, so a message above bodyBytes that is no such call is refused only after it was read and
  // classified. A stop at the end of that read, or once the refusal is being written, must not replace it.
  it.each(["at the end of the read", "while the refusal is written"] as const)("preserves the lower-class refusal of the production ceilings when stop aborts %s", async point => {
    const f = await fixture("open");
    const size = OPERATIONS_HTTP_LIMITS.bodyBytes + 1;
    expect(size).toBeLessThan(Math.max(...Object.values(OPERATIONS_HTTP_LIMITS.operationBodyBytes)));
    let written = 0;
    f.hooks.beforeHandle = (request, response) => {
      const stop = () => { f.adapter.stop(); };
      if (point === "at the end of the read") { request.once("end", () => queueMicrotask(stop)); return; }
      const head = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
      response.writeHead = ((...args: unknown[]) => { written++; stop(); return head(...args); }) as ServerResponse["writeHead"];
    };
    const text = JSON.stringify(list);
    const reply = await f.send(list, undefined, {}, { body: text + " ".repeat(size - Buffer.byteLength(text)) }).reply;
    expect(reply.status).toBe(413);
    expect(reply.headers["retry-after"]).toBeUndefined();
    expect(reply.body).toEqual({ error: { category: "payload_too_large", reason: "request_too_large", status: 413, retry: "none", effect: null } });
    if (point === "while the refusal is written") expect(written).toBe(1);
    expect(f.minted).not.toHaveBeenCalled(); await f.adapter.drain();
  });

  it("compares canonical loopback Origins using effective HTTP ports", () => {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
      expect(isOperationsMcpOrigin(`http://${host}`, 80)).toBe(true);
      expect(isOperationsMcpOrigin(`http://${host}:1234`, 1234)).toBe(true);
      for (const origin of [`http://${host}`, `http://${host}:80`, `http://${host}:1234/`, `https://${host}:1234`, `http://user@${host}:1234`]) {
        expect(isOperationsMcpOrigin(origin, 1234), origin).toBe(false);
      }
      expect(isOperationsMcpOrigin(`http://${host}:80`, 80)).toBe(false); // non-canonical spelling
    }
    for (const origin of ["null", "broken", "http://evil.invalid", "http://127.0.0.2", "http://LOCALHOST"]) {
      expect(isOperationsMcpOrigin(origin, 80), origin).toBe(false);
    }
    expect(isOperationsMcpOrigin("http://localhost", undefined)).toBe(false);
  });

  it("contains SDK close rejection and holds capacity until real Node finish, cleaning up exactly once", async () => {
    const f = await fixture("open", { maxInFlight: 1, deadlineMs: 12_345 });
    const closeCalled = pause(), written = pause();
    const close = vi.spyOn(Server.prototype, "close").mockImplementationOnce(async () => { closeCalled.done(); throw new Error("faulted SDK disposal"); });
    const timers = vi.spyOn(globalThis, "setTimeout"), clear = vi.spyOn(globalThis, "clearTimeout");
    const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
    cleanups.push(() => { process.off("unhandledRejection", unhandled); });
    let request!: IncomingMessage, response!: ServerResponse, completeWrite!: () => void, restoreWrites!: () => void;
    let before!: ReturnType<IncomingMessage["rawListeners"]>[];
    f.hooks.beforeHandle = (req, res) => {
      request = req; response = res;
      before = [req.rawListeners("aborted"), req.rawListeners("error"), res.rawListeners("finish"), res.rawListeners("close")];
      const socket = res.socket!;
      const hold = (callback: (error?: Error | null) => void) => (error?: Error | null) => {
        completeWrite = () => callback(error); written.done();
      };
      const write = socket._write.bind(socket), writev = socket._writev!.bind(socket);
      const single = vi.spyOn(socket, "_write").mockImplementation((chunk, encoding, callback) => write(chunk, encoding, hold(callback)));
      const batch = vi.spyOn(socket, "_writev").mockImplementation((chunks, callback) => writev(chunks, hold(callback)));
      restoreWrites = () => { single.mockRestore(); batch.mockRestore(); };
    };
    const pending = f.send(call);
    await closeCalled.promise; await written.promise;
    f.hooks.beforeHandle = undefined;
    const requestTimer = timers.mock.results[timers.mock.calls.findIndex(args => args[1] === 12_345)].value;
    let settled = 0, rejected: unknown;
    void f.handles[0].then(() => { settled++; }, error => { rejected = error; });
    try {
      expect(response.writableEnded).toBe(true); expect(response.writableFinished).toBe(false);
      expect(operationError(await f.send(list).reply).reason).toBe("listener_capacity");
      expect(settled).toBe(0); expect(rejected).toBeUndefined();
      expect(clear.mock.calls.filter(args => args[0] === requestTimer)).toHaveLength(0);
    } finally { restoreWrites(); completeWrite(); }
    expect((await pending.reply).status).toBe(200);
    await expect(f.handles[0]).resolves.toBeUndefined(); await f.adapter.drain();
    expect(settled).toBe(1); expect(rejected).toBeUndefined(); expect(unhandled).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(clear.mock.calls.filter(args => args[0] === requestTimer)).toHaveLength(1);
    const remaining = [request.rawListeners("aborted"), request.rawListeners("error"), response.rawListeners("finish"), response.rawListeners("close")];
    expect(remaining.map((listeners, index) => listeners.filter(listener => !before[index].includes(listener)))).toEqual([[], [], [], []]);
    expect((await f.send(list).reply).status).toBe(200); await f.adapter.drain();
    const aborts = vi.spyOn(AbortController.prototype, "abort");
    f.adapter.stop(); f.adapter.stop(); expect(aborts).not.toHaveBeenCalled();
  });

  it.each(["deadline", "stop", "disconnect"])("interrupts a never-settling SDK connect on %s", async kind => {
    const f = await fixture("open", { maxInFlight: 1, deadlineMs: kind === "deadline" ? 1_500 : 12_345 });
    const reached = pause();
    vi.spyOn(Server.prototype, "connect").mockImplementationOnce(() => { reached.done(); return new Promise<void>(() => {}); });
    const close = vi.spyOn(Server.prototype, "close");
    const pending = f.send(call); await reached.promise;
    if (kind === "stop") f.adapter.stop();
    if (kind === "disconnect") pending.call.destroy();
    if (kind === "disconnect") await expect(pending.reply).rejects.toThrow();
    else expect(operationError(await pending.reply)).toMatchObject({ category: "unavailable", reason: kind === "deadline" ? "request_timed_out" : "request_cancelled", retry: "retry", effect: null, status: 503 });
    await expect(f.handles[0]).resolves.toBeUndefined(); await f.adapter.drain();
    expect(close).toHaveBeenCalledTimes(1);
    if (kind !== "stop") expect((await f.send(list).reply).status).toBe(200);
  });

  it("retains capacity after Node finish until pending SDK disposal settles", async () => {
    const f = await fixture("open", { maxInFlight: 1 });
    const disposing = pause(), disposed = pause();
    vi.spyOn(Server.prototype, "close").mockImplementationOnce(() => { disposing.done(); return disposed.promise; });
    const pending = f.send(call); await disposing.promise;
    try {
      expect((await pending.reply).status).toBe(200);
      expect(operationError(await f.send(list).reply).reason).toBe("listener_capacity");
    } finally { disposed.done(); }
    await f.adapter.drain(); expect((await f.send(list).reply).status).toBe(200);
  });

  it.each(["maintenance", "revoke", "grants", "deadline", "disconnect", "stop", "configuration"])("rechecks %s after SDK buffering and before Node write", async change => {
    const f = await fixture("better-auth"); await f.grant();
    const reached = pause(), resume = pause();
    let response!: ServerResponse;
    f.hooks.beforeFinal = res => { response = res; reached.done(); return resume.promise; };
    const pending = f.send(call, f.agent); await reached.promise;
    expect(response.headersSent).toBe(false);
    if (change === "maintenance") f.state.maintenance = true;
    if (change === "revoke") await f.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.agent.slice(4, 40)));
    if (change === "grants") await f.admission.run(() => f.db.prepare("DELETE FROM account_grants").run());
    if (change === "deadline") f.state.offset = 20_000;
    if (change === "stop") f.adapter.stop();
    if (change === "disconnect") { pending.call.destroy(); await new Promise<void>(resolve => response.once("close", resolve)); }
    if (change === "configuration") f.state.configChanged = true;
    resume.done();
    if (change === "disconnect") { await expect(pending.reply).rejects.toThrow(); await f.adapter.drain(); expect(response.headersSent).toBe(false); }
    else {
      const reply = await pending.reply;
      const reasons: Record<string, string | undefined> = { maintenance: "listener_closed", revoke: "credential_no_longer_valid", grants: "release_payload_changed", deadline: "release_timed_out", stop: "request_cancelled" };
      const reason = reasons[change];
      if (reason) { expect(operationError(reply).reason).toBe(reason); expect(reply.body.result).toBeUndefined(); }
      else expect(reply.body.result.structuredContent.actor.accountId).toBe("agent"); // provider-only configuration does not invalidate agents
    }
  });

  it.each(["disconnect", "deadline"])("%s retains capacity until started admission work settles, cleanup is repeatable", async kind => {
    // The deadline also covers the way to the final write; a busy machine needed more than 100 ms for it.
    const deadlineMs = kind === "deadline" ? 1_500 : 10_000, f = await fixture("open", { maxInFlight: 1, deadlineMs });
    const reached = pause(), resume = pause();
    f.hooks.beforeFinal = () => { reached.done(); return resume.promise; };
    const pending = f.send(call); await reached.promise;
    if (kind === "disconnect") pending.call.destroy();
    else await new Promise<void>(resolve => setTimeout(resolve, deadlineMs + 50));
    expect(operationError(await f.send(list).reply).reason).toBe("listener_capacity");
    let drained = false; const draining = f.adapter.drain().then(() => { drained = true; });
    await new Promise<void>(resolve => setImmediate(resolve)); expect(drained).toBe(false);
    resume.done();
    if (kind === "disconnect") await expect(pending.reply).rejects.toThrow();
    else expect(operationError(await pending.reply)).toMatchObject({ reason: "request_cancelled", retry: "retry" });
    await draining;
    f.hooks.beforeFinal = undefined;
    expect((await f.send(list).reply).status).toBe(200);
    f.adapter.stop(); f.adapter.stop(); await f.adapter.drain(); await f.adapter.drain();
  });

  it("preserves exact retryable admission contention and aborted-admission errors", async () => {
    const f = await fixture(); const held = pause(), release = pause();
    const borrow = f.store.authenticationProviderStorage().borrow(async () => { held.done(); await release.promise; }); await held.promise;
    try {
      const busy = await f.send(list).reply;
      expect(operationError(busy)).toMatchObject({ category: "busy", reason: "admission_refused", retry: "retry" });
      expect(busy.headers["retry-after"]).toBe("1");
    } finally { release.done(); await borrow; }
    const reached = pause(), heldAgain = pause(), releaseAgain = pause();
    const borrowed = f.store.authenticationProviderStorage().borrow(async () => { heldAgain.done(); await releaseAgain.promise; }); await heldAgain.promise;
    f.hooks.beforeMint = () => { reached.done(); };
    try {
      const pending = f.send(list); await reached.promise; f.adapter.stop();
      expect(operationError(await pending.reply)).toMatchObject({ category: "unavailable", reason: "request_cancelled", retry: "retry" });
    } finally { releaseAgain.done(); await borrowed; }
  });

  it.each(["open", "token", "better-auth"])("%s preserves duplicate/mixed credentials and fixed cookie refusals", async mode => {
    const f = await fixture(mode), body = JSON.stringify(call);
    for (const headers of [
      ["Authorization", `Bearer ${f.agent}`, "Authorization", `Bearer ${f.agent}`],
      ["Authorization", `Bearer ${f.agent}`, "X-Worktree-Control-Token", f.installation],
    ]) {
      const reply = await f.send(call, undefined, {}, { headers: ["Host", "localhost", "Content-Length", String(Buffer.byteLength(body)), "Content-Type", "application/json", ...headers] }).reply;
      expect(operationError(reply)).toMatchObject({ category: "unauthenticated", reason: "mixed_credentials" });
    }
    for (const message of [initialize, notification, list, call]) {
      expect(operationError(await f.send(message, f.credential, { Cookie: `${SESSION_COOKIE}=opaque` }).reply).reason).toBe("provider_cookie_not_supported");
    }
  });

  it("retains capacity after SDK disposal until the real Node response completes", async () => {
    const f = await fixture("open", { maxInFlight: 1 }), intercepted = pause();
    let finish!: () => void;
    f.server.prependOnceListener("request", (_request, response) => {
      const end = response.end.bind(response);
      response.end = ((...args: Parameters<ServerResponse["end"]>) => { finish = () => { end(...args); }; intercepted.done(); return response; }) as ServerResponse["end"];
    });
    const pending = f.send(call); await intercepted.promise;
    try { expect(operationError(await f.send(list).reply).reason).toBe("listener_capacity"); }
    finally { finish(); }
    expect((await pending.reply).body.result.structuredContent.listener).toBe("mcp");
    await f.adapter.drain(); expect((await f.send(list).reply).status).toBe(200);
  });

  it("returns safe tool refusals without losing operations reasons", async () => {
    const f = await fixture();
    for (const [params, reason] of [[{ name: "other" }, "operation_not_found"], [{ name: "session_describe", arguments: { extra: true } }, "unexpected_input"]] as const) {
      const reply = await f.send({ ...call, params }).reply;
      expect(reply.body.result.isError).toBe(true);
      expect(reply.body.result.structuredContent.error.reason).toBe(reason);
    }
  });

  it("negative control identifies the exact premature-write failure", async () => {
    const f = await fixture("open", undefined, "premature_write");
    let observed = false;
    f.hooks.beforeFinal = response => { observed = response.headersSent; };
    expect((await f.send(call).reply).body).toEqual({ stale: true });
    await exactNegative("Node write before release", observed, false);
  });

  it("negative control identifies the exact early-slot-release failure", async () => {
    const f = await fixture("open", { maxInFlight: 2 }, "early_release");
    const reached = pause(), resume = pause();
    f.hooks.beforeFinal = () => { reached.done(); return resume.promise; };
    const pending = f.send(call); await reached.promise; pending.call.destroy();
    await expect(pending.reply).rejects.toThrow(); await new Promise<void>(resolve => setTimeout(resolve, 20));
    f.hooks.beforeFinal = undefined;
    await exactNegative("capacity until settlement", (await f.send(list).reply).status, 503);
    resume.done(); await f.adapter.drain();
  });

  it("negative control identifies the exact omitted tools/list authentication", async () => {
    const f = await fixture("token", undefined, "omit_list_authentication");
    await exactNegative("tools/list authentication", (await f.send(list, undefined, { "X-Omit-Authentication": "1" }).reply).status, 401);
    expect(f.minted).not.toHaveBeenCalled();
  });
});

// D3-1e (row 1.R): the three project resources are views of project.list, project.status and project.worktrees.
const ROOT = "worktree-switcher://projects";
const QUEUE = "worktree-switcher://tests/queue";
const CAPACITY = "worktree-switcher://capacity";
const viewUri = (id: string, kind: "status" | "worktrees") => `${ROOT}/${id}/${kind}`;
const resourceRead = (uri: string, id: string | number = 7) => ({ jsonrpc: "2.0", id, method: "resources/read", params: { uri } });
const resourceList = (cursor?: string) => ({ jsonrpc: "2.0", id: 7, method: "resources/list", ...(cursor === undefined ? {} : { params: { cursor } }) });
const toolCall = (name: string, args: object) => ({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } });
const MISSING = Object.freeze({ category: "not_found", reason: "resource_not_found", retry: "none", effect: null, status: 404 });
/** Counts the response's network writes; `throws` makes the first one fail before any output, or after partial output. */
function writes(f: Fixture, throws?: "before output" | "after partial output") {
  const calls: string[] = [];
  f.hooks.beforeHandle = (_request, response) => {
    const head = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
    const end = response.end.bind(response) as (...args: unknown[]) => ServerResponse;
    const write = response.write.bind(response) as (...args: unknown[]) => boolean;
    response.writeHead = ((...args: unknown[]) => {
      calls.push("writeHead");
      if (throws === "before output") throw new Error("network write failed");
      return head(...args);
    }) as ServerResponse["writeHead"];
    response.write = ((...args: unknown[]) => { calls.push("write"); return write(...args); }) as ServerResponse["write"];
    response.end = ((...args: unknown[]) => {
      calls.push("end");
      if (throws === "after partial output") { write(String(args[0]).slice(0, 8)); throw new Error("network write failed"); }
      return end(...args);
    }) as ServerResponse["end"];
  };
  return calls;
}

describe("project resources on the request-scoped MCP adapter", () => {
  it("maps only exact view URIs and lists two URIs per non-null projectId", () => {
    expect(projectResourceTarget(QUEUE)).toEqual({ operation: "test_queue.read", input: {} });
    expect(projectResourceTarget(CAPACITY)).toEqual({ operation: "capacity.read", input: {} });
    expect(projectResourceTarget(ROOT)).toEqual({ operation: "project.list", input: {} });
    expect(projectResourceTarget(viewUri("project-a", "status"))).toEqual({ operation: "project.status", input: { projectId: "project-a" } });
    expect(projectResourceTarget(viewUri("project-a", "worktrees"))).toEqual({ operation: "project.worktrees", input: { projectId: "project-a" } });
    // A raw segment reaches the operation's parse unchanged: no decoding, the parse is the one validation.
    expect(projectResourceTarget(viewUri("%41", "status"))).toEqual({ operation: "project.status", input: { projectId: "%41" } });
    expect(projectResourceTarget(`${ROOT}//worktrees`)).toEqual({ operation: "project.worktrees", input: { projectId: "" } });
    for (const uri of [`${ROOT}/`, `${ROOT}?limit=1`, `${ROOT}#top`, `${ROOT}/project-a`, `${ROOT}/project-a/status/`, `${ROOT}/project-a/status?compact=true`,
      `${ROOT}/project-a/worktrees#top`, `${ROOT}/a/b/status`, `${ROOT}/project-a/storage`, `${ROOT}/project-a/STATUS`, "WORKTREE-SWITCHER://projects/project-a/status",
      "worktree-switcher://capacity/", "worktree-switcher://tests/queue?limit=1", ` ${ROOT}`, `${ROOT} `, "worktree-switcher:/projects", ""]) {
      expect(projectResourceTarget(uri), uri).toBeNull();
    }
    const item = (projectId: string | null, name: string, status: string | null) => ({ projectId, name, status, registrations: [], registrationsTruncated: false });
    const page = { items: [item(null, "loose", null), item("project-b", "B", "archived")], nextCursor: null };
    const views = [{ uri: viewUri("project-b", "status"), name: "B status", mimeType: "application/json" }, { uri: viewUri("project-b", "worktrees"), name: "B worktrees", mimeType: "application/json" }];
    // A parentless item contributes no URI and never its registration's ID; the root leads the first page only.
    expect(projectResourceListing(page, true)).toEqual({ resources: [{ uri: ROOT, name: "projects", mimeType: "application/json", description: expect.any(String) },
      { uri: QUEUE, name: "test-queue", mimeType: "application/json", description: expect.any(String) },
      { uri: CAPACITY, name: "server-capacity", mimeType: "application/json", description: expect.any(String) }, ...views] });
    expect(projectResourceListing({ ...page, nextCursor: "next" }, false)).toEqual({ resources: views, nextCursor: "next" });
    for (const bad of [null, {}, { items: {}, nextCursor: null }, { items: [], nextCursor: undefined }, { items: [], nextCursor: 1 }, { items: [{ projectId: 1, name: "x" }], nextCursor: null }]) {
      expect(() => projectResourceListing(bad, true)).toThrow(TypeError);
    }
    expect(OPERATIONS_MCP_RESOURCE_TEMPLATES.map(template => template.uriTemplate)).toEqual([`${ROOT}/{projectId}/status`, `${ROOT}/{projectId}/worktrees`]);
  });

  it("serves the views on one real SDK client with the exact text of the matching tools, archived included", async () => {
    const f = await fixture("open", undefined, undefined, ["project-a", "project-b"]);
    await f.admission.run(() => f.store.saveKnowledgeProject({ id: "project-b", name: "fixture", status: "archived", revision: 2, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture"));
    const client = await f.client();
    // Advertised without subscription or change notifications.
    expect(client.getServerCapabilities()?.resources).toEqual({});
    const page = await client.callTool({ name: "project_list", arguments: {} });
    expect((page.structuredContent as { items: { projectId: string; status: string }[] }).items.map(each => [each.projectId, each.status])).toEqual([["project-a", "active"], ["project-b", "archived"]]);
    const listed = await client.listResources();
    expect(listed.nextCursor).toBeUndefined();
    expect(listed.resources.map(resource => resource.uri)).toEqual([ROOT, QUEUE, CAPACITY, viewUri("project-a", "status"), viewUri("project-a", "worktrees"), viewUri("project-b", "status"), viewUri("project-b", "worktrees")]);
    expect((await client.listResourceTemplates()).resourceTemplates).toEqual(OPERATIONS_MCP_RESOURCE_TEMPLATES.map(template => ({ ...template })));
    const exact = async (uri: string, name: string, args: Record<string, unknown>) => {
      const { contents } = await client.readResource({ uri });
      const called = await client.callTool({ name, arguments: args });
      expect(called.isError, uri).not.toBe(true);
      expect(contents, uri).toEqual([{ uri, mimeType: "application/json", text: (called.content as { text: string }[])[0].text }]);
    };
    await exact(ROOT, "project_list", {});
    for (const id of ["project-a", "project-b"]) {
      await exact(viewUri(id, "status"), "project_status", { projectId: id });
      await exact(viewUri(id, "worktrees"), "project_worktrees", { projectId: id });
    }
  });

  it("answers JSON-RPC -32000 with the request ID: unknown and hidden alike, bad IDs and cursors by the operation's parse", async () => {
    const f = await fixture("better-auth", undefined, undefined, ["project-a", "project-b"]); await f.grant();
    const listed = await f.send(resourceList(), f.agent).reply;
    expect(listed.body.result.resources.map((resource: { uri: string }) => resource.uri)).toEqual([ROOT, QUEUE, CAPACITY, viewUri("project-a", "status"), viewUri("project-a", "worktrees")]);
    for (const uri of [`${ROOT}/`, `${ROOT}/project-a/status?compact=true`, `${ROOT}/project-a`, "worktree-switcher://capacity/", viewUri("missing-project", "status"),
      viewUri("missing-project", "worktrees"), viewUri("project-b", "status"), viewUri("project-b", "worktrees")]) {
      const reply = await f.send(resourceRead(uri, "r-1"), f.agent).reply;
      expect(reply.status, uri).toBe(200);
      expect(reply.body, uri).toEqual({ jsonrpc: "2.0", id: "r-1", error: { code: -32000, message: "resource_not_found", data: MISSING } });
    }
    for (const uri of [viewUri("%41", "status"), `${ROOT}//worktrees`, viewUri("-a", "status")]) {
      const reply = await f.send(resourceRead(uri), f.agent).reply;
      expect(reply.body.error, uri).toMatchObject({ code: -32000, message: "invalid_project_id", data: { category: "invalid_request", reason: "invalid_project_id" } });
      expect(reply.body.result, uri).toBeUndefined();
    }
    const cursor = await f.send(resourceList("x".repeat(513)), f.agent).reply;
    expect(cursor.body.error).toMatchObject({ code: -32000, message: "invalid_cursor", data: { category: "invalid_request", reason: "invalid_cursor" } });
  });

  it("pages resources/list as one project.list page of 50 and passes its cursor through", async () => {
    const ids = Array.from({ length: 51 }, (_, index) => `p${String(index).padStart(2, "0")}`);
    const f = await fixture("open", undefined, undefined, ids);
    // The default project_list page is the page of 50 that resources/list reads.
    const page = (await f.send(toolCall("project_list", {})).reply).body.result.structuredContent;
    expect(page.items).toHaveLength(50);
    expect(typeof page.nextCursor).toBe("string");
    const first = await f.send(resourceList()).reply;
    expect(first.body.result.nextCursor).toBe(page.nextCursor);
    expect(first.body.result.resources.map((resource: { uri: string }) => resource.uri)).toEqual([ROOT, QUEUE, CAPACITY, ...ids.slice(0, 50).flatMap(id => [viewUri(id, "status"), viewUri(id, "worktrees")])]);
    const second = await f.send(resourceList(page.nextCursor)).reply;
    expect(second.body.result).toEqual({ resources: [{ uri: viewUri("p50", "status"), name: "fixture status", mimeType: "application/json" }, { uri: viewUri("p50", "worktrees"), name: "fixture worktrees", mimeType: "application/json" }] });
    // The root read is the default first page, never a cursor's.
    const root = await f.send(resourceRead(ROOT)).reply;
    expect(root.body.result.contents).toEqual([{ uri: ROOT, mimeType: "application/json", text: JSON.stringify(page) }]);
  });

  it("lets the SDK refuse a malformed resource request before any project work, and reads a view without the describe witness", async () => {
    const f = await fixture();
    const reads = vi.spyOn(f.runtime.runner, "readRelease"), queries = vi.spyOn(f.runtime.runner, "queryRelease");
    for (const [body, code] of [
      // The SDK's own refusals: its parameter schemas, an unsupported method and its envelope schema.
      [{ ...resourceRead(viewUri("project-a", "worktrees")), params: { uri: viewUri("project-a", "worktrees"), _meta: 5 } }, "sdk"],
      [{ ...resourceList(), params: { cursor: 5 } }, "sdk"],
      [{ ...resourceRead(ROOT), params: { uri: 5 } }, "sdk"],
      [{ ...resourceRead(ROOT), method: "resources/subscribe" }, -32601],
      [{ ...resourceRead(viewUri("project-a", "worktrees")), jsonrpc: "1.0" }, "sdk"],
    ] as const) {
      const reply = await f.send(body).reply, label = JSON.stringify(body);
      expect(reply.body.result, label).toBeUndefined();
      expect(typeof reply.body.error.code, label).toBe("number");
      if (code === "sdk") { expect(reply.body.error.code, label).not.toBe(-32000); expect(reply.body.error.data?.category, label).toBeUndefined(); }
      else expect(reply.body.error.code, label).toBe(code);
    }
    expect(queries).not.toHaveBeenCalled();
    expect(reads.mock.calls.map(([operation]) => operation.id)).toEqual(Array(10).fill("session.describe"));
    reads.mockClear();
    expect((await f.send(resourceRead(viewUri("project-a", "status"))).reply).body.result.contents).toHaveLength(1);
    expect(reads.mock.calls.map(([operation]) => operation.id)).toEqual(["project.status", "project.status"]);
    reads.mockClear();
    expect((await f.send(resourceRead(viewUri("project-a", "worktrees"))).reply).body.result.contents).toHaveLength(1);
    expect(reads).not.toHaveBeenCalled(); expect(queries.mock.calls.map(([operation]) => operation.id)).toEqual(["project.worktrees"]);
  });

  const torn = [
    ["the describe witness", "open", list],
    ["a read tool", "open", toolCall("project_status", { projectId: "project-a" })],
    ["a query tool", "open", toolCall("project_worktrees", { projectId: "project-a" })],
    ["a tool's reproduced refusal", "open", toolCall("project_status", { projectId: "missing-project" })],
    ["a resource read", "open", resourceRead(viewUri("project-a", "status"))],
    ["a resource query", "open", resourceRead(viewUri("project-a", "worktrees"))],
    ["the resource listing", "open", resourceList()],
    ["a resource refusal", "open", resourceRead(viewUri("%41", "status"))],
    ["an unknown resource under the witness", "open", resourceRead("worktree-switcher://capacity/")],
    ["a refusal before engagement", "token", list],
  ] as const;
  it.each((["before output", "after partial output"] as const).flatMap(point => torn.map(([label, mode, body]) => [point, label, mode, body] as const)))(
    "a network write failing %s for %s ends the response with no second write", async (point, _label, mode, body) => {
      const f = await fixture(mode);
      const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
      cleanups.push(() => { process.off("unhandledRejection", unhandled); });
      const calls = writes(f, point);
      expect(await f.send(body).reply.then(() => "answered", () => "torn")).toBe("torn");
      await expect(f.handles[0]).resolves.toBeUndefined();
      expect(calls).toEqual(point === "before output" ? ["writeHead"] : ["writeHead", "end"]);
      f.hooks.beforeHandle = undefined; await f.adapter.drain();
      expect((await f.send(list, f.credential).reply).status).toBe(200);
      expect(unhandled).not.toHaveBeenCalled();
    });

  it.each(["the describe witness", "a resource read"] as const)("writes nothing more after %s's release delivered its own refusal", async kind => {
    const f = await fixture();
    const denial = publicError(new OperationError("conflict", "release_payload_changed"));
    // The release writes a final denial through `refuse` inside its phase and answers committed (D3-1e #06).
    const reads = vi.spyOn(f.runtime.runner, "readRelease").mockImplementationOnce(async (_operation, _context, _input, options) => {
      (options as unknown as { refuse(error: PublicOperationError): void }).refuse(denial);
      return { status: "committed" };
    });
    const connect = vi.spyOn(Server.prototype, "connect");
    const calls = writes(f);
    const reply = await f.send(kind === "a resource read" ? resourceRead(viewUri("project-a", "status")) : list).reply;
    expect(calls).toEqual(["writeHead", "end"]); expect(reads).toHaveBeenCalledOnce();
    if (kind === "a resource read") {
      expect(reply.body).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: "release_payload_changed", data: denial } });
      expect(connect).toHaveBeenCalledOnce();
    } else {
      // Before engagement the witness refusal is the HTTP envelope, and no SDK pair opens.
      expect(denial.status).toBe(409); expect(reply.status).toBe(denial.status); expect(reply.body).toEqual({ error: denial });
      expect(connect).not.toHaveBeenCalled();
    }
    await f.adapter.drain();
  });

  it("still answers once when a release failed only in its buffer, before any network write", async () => {
    const f = await fixture();
    const failed = publicError(new OperationError("internal", "release_commit_failed"));
    vi.spyOn(f.runtime.runner, "readRelease").mockResolvedValueOnce({ status: "commit_failed", error: failed });
    const calls = writes(f);
    const reply = await f.send(resourceRead(viewUri("project-a", "status"))).reply;
    expect(reply.body).toEqual({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: "release_commit_failed", data: failed } });
    expect(calls).toEqual(["writeHead", "end"]);
  });
});

// handle's two refusals precede every admitted phase: a throwing write terminates the response, and handle still resolves.
describe("early MCP adapter refusals outside admission", () => {
  const points = ["before output", "after partial output"] as const;
  /** Faults the next response's network write through `writes`, and records the probes that would show adapter work. */
  const faulted = (f: Fixture, point: (typeof points)[number]) => {
    const calls = writes(f, point), install = f.hooks.beforeHandle!, seen: { response?: ServerResponse } = {};
    f.hooks.beforeHandle = (request, response) => { seen.response = response; install(request, response); };
    const unhandled = vi.fn(); process.on("unhandledRejection", unhandled);
    cleanups.push(() => { process.off("unhandledRejection", unhandled); });
    return { calls, seen, unhandled, connect: vi.spyOn(Server.prototype, "connect"), run: vi.spyOn(f.admission, "run") };
  };
  const oneAttempt = (point: (typeof points)[number]) => point === "before output" ? ["writeHead"] : ["writeHead", "end"];

  it.each(points)("the provider-cookie refusal failing %s terminates its one attempt before any SDK work or slot", async point => {
    const f = await fixture("open", { maxInFlight: 1 }), probe = faulted(f, point);
    expect(await f.send(call, undefined, { Cookie: `${SESSION_COOKIE}=opaque` }).reply.then(() => "answered", () => "torn")).toBe("torn");
    // A synchronous throw from handle would leave no handle recorded; a rejection would reach `unhandled`.
    expect(f.handles).toHaveLength(1); await expect(f.handles[0]).resolves.toBeUndefined();
    expect(probe.calls).toEqual(oneAttempt(point)); expect(probe.seen.response?.destroyed).toBe(true);
    expect(f.minted).not.toHaveBeenCalled(); expect(probe.run).not.toHaveBeenCalled(); expect(probe.connect).not.toHaveBeenCalled();
    // The only slot is free: the refusal never entered the adapter's accepted work.
    f.hooks.beforeHandle = undefined; await f.adapter.drain();
    expect((await f.send(list).reply).status).toBe(200);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(probe.unhandled).not.toHaveBeenCalled();
  });

  it.each(points)("listener_capacity failing %s on a saturated adapter terminates its one attempt, and the held request still drains", async point => {
    const f = await fixture("open", { maxInFlight: 1 }), intercepted = pause();
    let finish!: () => void;
    // The held request owns the only slot until its real Node response completes.
    f.server.prependOnceListener("request", (_request, response) => {
      const end = response.end.bind(response);
      response.end = ((...args: Parameters<ServerResponse["end"]>) => { finish = () => { end(...args); }; intercepted.done(); return response; }) as ServerResponse["end"];
    });
    const held = f.send(call); await intercepted.promise;
    const mints = f.minted.mock.calls.length, probe = faulted(f, point);
    try {
      expect(await f.send(list).reply.then(() => "answered", () => "torn")).toBe("torn");
      expect(f.handles).toHaveLength(2); await expect(f.handles[1]).resolves.toBeUndefined();
      expect(probe.calls).toEqual(oneAttempt(point)); expect(probe.seen.response?.destroyed).toBe(true);
      expect(f.minted).toHaveBeenCalledTimes(mints); expect(probe.run).not.toHaveBeenCalled(); expect(probe.connect).not.toHaveBeenCalled();
    } finally { finish(); }
    expect((await held.reply).body.result.structuredContent.listener).toBe("mcp");
    await expect(f.handles[0]).resolves.toBeUndefined();
    f.hooks.beforeHandle = undefined; await f.adapter.drain();
    expect((await f.send(list).reply).status).toBe(200);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(probe.unhandled).not.toHaveBeenCalled();
  });
});
