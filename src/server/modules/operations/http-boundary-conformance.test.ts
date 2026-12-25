// test-tier: heavy (child processes, network listeners)
import { CAPACITY_TOOLS, DIAGNOSTIC_TOOLS, RUNTIME_LOGS_TOOLS, STORAGE_TOOLS } from "@/server/transports/system-expectations-fixture";
import { TEST_RUN_TOOLS } from "@/server/transports/test-run-expectations-fixture";
import { USER_BACKUP_TOOLS } from "@/server/transports/user-backup-expectations-fixture";
import { VAULT_ACCOUNT_TOOLS, VAULT_TOOLS } from "@/server/transports/vault-expectations-fixture";
import { CONFIG_TOOLS, PROFILE_TOOLS, TEST_CONFIG_TOOLS } from "./configuration-expectations-fixture";
import * as nodeHttp from "node:http";
import * as nodeHttps from "node:https";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server as McpSdkServer } from "@modelcontextprotocol/sdk/server/index.js";
import { createMcpControllerServer } from "@/server/mcp-http-server";
import { createOperationsMcp, OPERATIONS_MCP_TOOLS } from "@/server/transports/operations-mcp";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { IdentityService } from "@/server/modules/identity";
import { DEFAULT_ATTACHMENT_LIMITS } from "@/server/modules/knowledge";
import type { RemoteVerificationController } from "@/server/modules/remote-verification";
import { createRemoteVerificationServer } from "@/server/transports/remote-verification-http";
import { createRemoteVerificationRuntime } from "@/cli/remote-verification-runtime";
import { createProviderWorld } from "./adapters/provider-session-fixture";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { CoordinationBudget } from "@/server/bootstrap/coordination-budget";
import { existsSync, lstatSync, mkdirSync, symlinkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createServer as netServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { listenAdminSocket } from "@/server/admin-socket";
import { AuthenticationProviderError, AuthenticationService } from "@/server/modules/authentication";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import * as authenticationHttp from "@/server/transports/authentication-http";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { createControllerShutdown } from "@/server/bootstrap/controller-shutdown";
import { createControllerServer } from "@/server/http-server";
import type { ControlService } from "@/server/control-service";
import type { McpCoordinationDiagnostics } from "@/shared/contracts/mcp-diagnostics";
import { listenerKinds } from "@/shared/contracts/operations";
import { SqliteStateStore } from "@/server/sqlite-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { resolveAppPaths } from "@/server/paths";
import { createOperationsHttp, operationsFailure, OPERATIONS_HTTP_LIMITS } from "@/server/transports/operations-http";
import { parseOperationsPath } from "@/server/transports/operations-path";
import { acquireControllerLock } from "@/server/controller-lock";
import { createBoundaryDriver, assertCookieOrigin, assertCookieRequiredOrigin, assertCookieCapacity, assertCookieRelease, conform, ConformanceFailure, operationRoute, type BoundaryDriver, type Reply, type WireReply } from "./http-boundary-driver";
import { hash, iso, NOW, token } from "./adapters/credential-verifier-fixture";
import {
  checkKnowledgeExpectations, EXPECTED_KNOWLEDGE_AGENT_TOOLS, EXPECTED_KNOWLEDGE_IDS, EXPECTED_KNOWLEDGE_TOOLS, RETIRED_LEGACY_KNOWLEDGE_OPERATIONS,
} from "./knowledge-expectations-fixture";
import { openStoreAt49 } from "@/server/infrastructure/sqlite/fixtures/released-schema";
import { upgradeFixture } from "@/server/infrastructure/sqlite/fixtures/protected-security";

/** Neighbour checklist from PR #161 (source lines at its mounting review).
 * Each row names an executable test below; controlled seams are labelled there.
 * API (12 rows):
 * :410 raw target                  | strict JSON, content type, path and all method refusals; normalized aliases
 * :418 mixed credentials           | preserves duplicate and mixed raw credentials
 * :423 browser/cookie hand-off     | cookie refusal precedes body, admission and even saturated unix capacity
 * :430 admission/safe failures     | matches legacy Retry-After during real provider-storage contention
 * :219 body ceiling                | %s enforces production byte ceilings before mint
 * :383/:445 maintenance after wait | %s keeps maintenance refusal; revalidates maintenance before releasing a buffered response
 * :337 origin                     | %s keeps maintenance refusal and origin policy without application work
 * :630 credential revalidation     | revalidates grant/revoke/rotate/maintenance/shutdown/disconnect/deadline between mint and actual write
 * :236 no-store/JSON/security      | full wire matrix; uses security headers and terminal finite JSON replies
 * provider-lifetime.ts:20 reserve  | closes D1a-5a reserve deferral (real-provider CLI lifecycle cookie proof)
 * :673 SSE lifetime                | uses security headers and terminal finite JSON replies; the event stream has its own suite (transports/events-subscribe-route.test.ts)
 * :952 listener close/drain        | shutdown retains the real open SQLite handle and lock record; half-open and reset protocol clients
 * Unix (9 rows):
 * :32 directory/socket privacy     | keeps real admin directory/socket permissions private
 * :56 POST /auth                   | keeps legacy paths working in legacy mode (unix executor stubbed); preserves legacy h2c status and bodies
 * :35 work/closing/32              | shares the real unix ceiling and drain with a stubbed /auth executor; shutdown retains the real open SQLite handle
 * :65 body/project command         | %s enforces production byte ceilings; keeps one body ceiling for the retired project command
 * :59 body deadline                | uses the socket's real ten second deadline; revalidates deadline between mint and actual write (real runtime clock)
 * :69 UTF-8/protected JSON         | rejects malformed UTF-8 and duplicate singleton headers; strict JSON, content type, path and all method refusals
 * :84 provider response ceiling    | controlled adapter: commits exactly one 413 envelope (DTO bound, provider-only ceiling does not apply)
 * :102 disconnect/close drain      | shares the real unix ceiling and drain; real socket backpressure; controlled adapter/end hook
 * shutdown.ts:58 storage/lock       | shutdown retains the real open SQLite handle and lock record until an admitted request settles
 * Total: 21 rows mapped to executable assertions, including real-provider completion reserve on API.
 * Worker and MCP assertions below extend the shared driver/helpers; CLI has its own real ownership suite.
 */
vi.mock("node:http", async original => ({ ...await original<typeof import("node:http")>() }));
vi.mock("node:https", async original => ({ ...await original<typeof import("node:https")>() }));

const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
const route = operationRoute;
const pause = () => { let done!: () => void; const promise = new Promise<void>(r => { done = r; }); return { promise, done }; };

/**
 * A released installation whose single owner had a session issued at schema
 * 49, then the operator's explicit upgrade to 57: the owner becomes a human
 * account with the admin grant, and every owner session stays only as revoked
 * history. Returns the retired session's secret and the account.
 *
 * The owner writers are gone from the product (D3-1a), so the released rows
 * are written here as the 0.1.1 bootstrap wrote them: one active `owner`
 * principal and one active `owner_session` credential whose verifier is the
 * SHA-256 of its token, on the fenced schema-49 database only. Nothing here
 * is a production path; the upgrade under test is the real one.
 */
async function upgradedFormerOwner(databasePath: string): Promise<{ secret: string; principalId: string }> {
  const released = openStoreAt49(databasePath);
  const principalId = "6f0c2a8e-3b1d-4c5e-9a7f-1d2e3f4a5b6c", secret = token("wts"), credentialId = secret.slice(4, 40);
  try {
    const db = ownedFixtureDatabase(released);
    db.transaction(() => {
      db.prepare("INSERT INTO remote_principals(id,kind,status) VALUES(?,'owner','active')").run(principalId);
      db.prepare(`INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,expires_at,created_at,revoked_at,last_used_at)
        VALUES(?,?,'owner_session','Local owner bootstrap',?,?,'active',NULL,?,NULL,NULL)`).run(credentialId, principalId, secret.slice(0, 40), hash(secret), iso(NOW - 60_000));
    }).immediate();
    // The seed is exactly the released shape the upgrade converts: one owner, one usable owner session.
    expect(db.prepare("SELECT id,status FROM remote_principals WHERE kind='owner'").all()).toEqual([{ id: principalId, status: "active" }]);
    expect(db.prepare("SELECT count(*) FROM principal_credentials WHERE kind='owner_session' AND status='active'").pluck().get()).toBe(1);
    expect(released.schemaVersion()).toBe(49);
  } finally { released.close(); }
  await upgradeFixture(databasePath);
  return { secret, principalId };
}

async function fixture(mode = "open", limits?: Parameters<typeof createOperationsHttp>[0]["limits"], fault?: "omit_guard" | "early_release" | "unmounted", cookieMount = false, storedSession = false,
  setup: { formerOwner?: boolean; attachments?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "operations-http-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const databasePath = resolveAppPaths(join(root, "data")).databasePath;
  // Only the dedicated case pays for the explicit upgrade: a released owner session issued at 49, then converted at 57.
  const formerOwner = setup.formerOwner ? await upgradedFormerOwner(databasePath) : null;
  const store = new SqliteStateStore(databasePath, undefined, { admission: "strict", admissionTimeoutMs: 100 });
  cleanups.push(() => store.close());
  // The getter normally returns a fresh forwarding facade. Pin ONE real facade
  // before composition/mounting so later admission spies observe their actual
  // calls. It still forwards to the same owned core gate, with no fake admission.
  const admission = store.admission;
  vi.spyOn(store, "admission", "get").mockReturnValue(admission);
  const clock = { offset: 0 };
  const db = ownedFixtureDatabase(store), state = { maintenance: false, stopping: false, workerOpen: false, mcpOpen: false, configChanged: false, providerState: "ready" as "ready" | "not_loaded" | "failed" };
  const installation = token("wsi"), agent = token("wts"), credentialId = agent.slice(4, 40);
  // Schema 57 retired the owner kind, so no fixture stores a live owner or owner session: the retired owner session is the
  // separate upgraded case (`formerOwner`). The stored worker token and an unknown machine stay distinct controls.
  const storedLegacy = [
    { principal: "worker", principalKind: "worker", kind: "worker_token", secret: token("wts") },
  ] as const;
  const unknownMachine = token("wts");
  await store.admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: mode as "open", token: { id: installation.slice(4, 40), prefix: installation.slice(0, 40), verifierHash: hash(installation), createdAt: iso(NOW) } }, "fixture", "fixture");
    store.savePrincipal({ id: "agent", kind: "agent", status: "active" }, "fixture");
    store.saveCredential({ id: credentialId, principalId: "agent", kind: "agent_token", label: "fixture", tokenPrefix: agent.slice(0, 40), verifierHash: hash(agent), status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    for (const row of storedLegacy) {
      store.savePrincipal({ id: row.principal, kind: row.principalKind, status: "active" }, "fixture");
      store.saveCredential({ id: row.secret.slice(4, 40), principalId: row.principal, kind: row.kind, label: "legacy fixture",
        tokenPrefix: row.secret.slice(0, 40), verifierHash: hash(row.secret), status: "active", expiresAt: null,
        createdAt: iso(NOW), revokedAt: null, lastUsedAt: iso(NOW - 1000) }, "fixture");
    }
    for (const id of ["project-a", "project-b"]) store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
  });
  const socketPath = join(root, "admin.sock");
  let apiOpen = true, unixOpen = true;
  const eligibility = createControllerOperationEligibility({ maintenance: () => fault === "omit_guard" ? false : state.maintenance, stopping: () => state.stopping,
    configurationRestartRequired: () => state.configChanged, runtime: () => cookieMount && state.providerState === "ready" ? { isSessionAuthorityEligible: () => !state.configChanged } : undefined });
  const world = createProviderWorld({ now: Date.now() });
  const session = world.passwordLogin(world.account("human"));
  await store.admission.run(() => store.humanAccounts().createHumanPrincipal({ id: "human", kind: "human", status: "active" }, "fixture"));
  const provider = { isSessionAuthorityEligible: vi.fn(() => true), providerId: "better-auth" as const,
    reader: cookieMount ? world.store : store.authenticationProviderStorage(), resolveRequest: vi.fn(() => ({ result: Promise.resolve(cookieMount ? { session, principalId: "human" } : null), settled: Promise.resolve() })) };
  if (storedSession) {
    // Copy fixture-issued native rows into the real owned SQLite adapter. The
    // resolver is controlled, but verification and revalidation read SQL rows.
    await store.admission.run(() => {
      const row = world.store.session(session.sessionId)!, evidence = world.store.evidence(session.sessionId)!;
      db.prepare('INSERT INTO authentication_ba_user(id,name,email,"emailVerified","createdAt","updatedAt") VALUES(?,?,?,?,?,?)')
        .run(session.subject, "Human", "human@fixture.invalid", 1, row.createdAt, row.createdAt);
      db.prepare('INSERT INTO authentication_provider_subjects VALUES(?,?,?,?,?,NULL)').run("better-auth", session.subject, "human", "active", row.createdAt);
      db.prepare('INSERT INTO authentication_ba_session(id,"expiresAt",token,"createdAt","updatedAt","userId") VALUES(?,?,?,?,?,?)')
        .run(session.sessionId, row.expiresAt, "fixture-cookie", row.createdAt, row.createdAt, session.subject);
      db.prepare('INSERT INTO authentication_account_policies VALUES(?,?,?,?,?,?,?)').run("better-auth", session.subject, 1, 1, 0, 0, row.createdAt);
      db.prepare('INSERT INTO authentication_session_evidence VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(session.sessionId, "better-auth", session.subject,
        evidence.method, evidence.authenticatedAt, evidence.originalDeadline, evidence.generation, evidence.policyRevision, evidence.credential, evidence.credentialBinding, evidence.attemptId);
    });
    provider.reader = store.authenticationProviderStorage() as typeof provider.reader;
  }
  const logs = { controller: vi.fn() };
  const built = buildOperationsRuntime({ store, activeMode: mode, now: () => Date.now() + clock.offset, logs,
    eligibility, projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } }, requestBudget: new AuthenticationRequestBudget(16, 4), provider: mode === "better-auth" ? provider : null, listeners: { mcp: () => state.mcpOpen, worker: () => state.workerOpen, api: () => apiOpen, unix: () => unixOpen },
    // A synthetic attachment store in the fixture's own temporary root, only for the cases that list attachments.
    ...(setup.attachments ? { attachments: { objectDirectory: join(root, "objects"), limits: DEFAULT_ATTACHMENT_LIMITS } } : {}) });
  const hooks: { beforeMint?: (signal: AbortSignal | undefined) => void; afterMint?: () => void | Promise<void>; legacy?: (body: unknown) => unknown } = {};
  const runtime = { ...built, mint: async (...args: Parameters<Extract<typeof built, { supported: true }>["mint"]>) => {
    hooks.beforeMint?.(args[3].signal);
    const result = built.supported ? await built.mint(...args) : await built.mint(); if (result.ok) await hooks.afterMint?.(); return result;
  } };
  const authentication = await store.admission.run(() => new AuthenticationService(store));
  const oldAuthentication = { mode: () => authentication.mode(),
    authenticateInstallation: vi.fn((secret: string) => authentication.authenticateInstallation(secret)),
    anonymousInstallation: vi.fn(() => authentication.anonymousInstallation()) };
  // The legacy API write the boundary cases target: POST /api/backups, still on the legacy router after D3-9.
  // Its one service effect is counted and must never run in a refusal.
  const legacyWrite = vi.fn(() => ({ accepted: true }));
  // Real unix HTTP/parser/capacity/close; execute and its maintenance gate are
  // stubbed. The CLI command dispatcher is not exported independently of startup.
  const legacy = vi.fn((body: unknown) => { if (state.maintenance) throw new Error("Controller is in maintenance."); return hooks.legacy ? hooks.legacy(body) : { echo: body }; });
  writeFileSync(join(root, "index.html"), "fixture");
  const controller = createControllerServer({ backups: { authorize: () => undefined, create: legacyWrite } as unknown as Parameters<typeof createControllerServer>[0]["backups"],
    restores: {} as Parameters<typeof createControllerServer>[0]["restores"],
    webRoot: root, host: "127.0.0.1", port: 0, accessToken: "synthetic-pairing",
    operationsCookieBoundary: cookieMount ? { origin: "https://controller.test", cookieBytes: 8192 } : undefined, authentication: oldAuthentication, operations: fault === "unmounted" ? undefined : runtime, maintenance: () => state.maintenance, admission: store.admission });
  await new Promise<void>(r => controller.server.listen(0, "127.0.0.1", r));
  cleanups.push(() => { apiOpen = false; return controller.close(); });
  const admin = await listenAdminSocket(socketPath, legacy, fault === "unmounted" ? undefined : runtime);
  cleanups.push(() => { unixOpen = false; return admin.close(); });
  // Controlled-adapter cases retain real runtime/admission and HTTP I/O but
  // replace API dispatch: production mounts expose no limit override. Only the
  // early_release mutant replaces ownership; normal limit cases use the adapter owner.
  if (limits || fault === "early_release") {
    const adapter = createOperationsHttp({ runtime, listener: "api", limits, externallyOwned: fault === "early_release" });
    controller.server.removeAllListeners("request");
    let active = 0;
    controller.server.on("request", (req, res) => {
      if (fault === "early_release") {
        if (active >= OPERATIONS_HTTP_LIMITS.maxInFlight) { operationsFailure(res, { category: "busy", status: 503, reason: "listener_capacity", retry: "retry", effect: null }); return; }
        active++;
        // Deliberately broken owner: releases on disconnect while application work is pending.
        res.once("close", () => { active--; });
      }
      void adapter.handle(req, res);
    });
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); });
  }
  const drivers = {
    api: createBoundaryDriver({ kind: "api", server: controller.server, close: () => controller.close(),
      legacyPath: "/api/backups", acceptedCredentials: mode === "open" ? ["none"] : mode === "token" ? ["installation"] : mode === "better-auth" ? ["agent"] : [] }),
    unix: createBoundaryDriver({ kind: "unix", server: admin.server, socketPath, close: () => admin.close(),
      legacyPath: "/auth", acceptedCredentials: mode === "legacy" ? [] : ["none"] }),
  };
  const send = (listener: keyof typeof drivers, options?: Parameters<BoundaryDriver["send"]>[0]) => drivers[listener].send(options);
  const grant = () => store.admission.run(() => db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('agent','reader','project','project-a',?)").run(iso(NOW)));
  return { root, formerOwner, storedLegacy, unknownMachine, drivers, store, state, db, built, runtime, send, hooks, oldAuthentication, legacy, controller, admin, installation, agent, credentialId, grant, clock, socketPath, provider, legacyWrite, session, world, logs };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
const wire = (f: Fixture, listener: keyof Fixture["drivers"], ...args: Parameters<BoundaryDriver["wire"]>) => f.drivers[listener].wire(...args);
const protocolConnection = (f: Fixture, listener: keyof Fixture["drivers"]) => f.drivers[listener].connection();
const connectionCount = (server: Server) => new Promise<number>((resolve, reject) => {
  server.getConnections((error, count) => error ? reject(error) : resolve(count));
});
async function resetProtocol(f: Fixture, listener: "api" | "unix", method: "CONNECT" | "GET") {
  const server = f[listener === "api" ? "controller" : "admin"].server;
  const socket = protocolConnection(f, listener);
  cleanups.push(() => { socket.destroy(); });
  let reset = false;
  // Reset after the server receives the headers, while its refusal may still be writing.
  const received = (peer: Socket) => peer.once("data", () => {
    reset = true;
    // Unix sockets have no TCP RST; destroy abruptly without sending client EOF.
    if (listener === "api") socket.resetAndDestroy(); else socket.destroy();
  });
  server.once("connection", received);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("Protocol reset timed out")); });
      socket.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error); });
      socket.once("close", () => resolve());
      socket.once("connect", () => socket.write(`${method} ${route} HTTP/1.1\r\nHost: localhost\r\n${method === "GET" ? "Connection: Upgrade\r\nUpgrade: websocket\r\n" : ""}\r\n`));
    });
    expect(reset).toBe(true);
  } finally { server.off("connection", received); }
}
async function closeListener(server: Server) {
  let timer!: ReturnType<typeof setTimeout>;
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
      new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("Listener close timed out")), 2000); }),
    ]);
  } finally { clearTimeout(timer); }
}
async function protocolWire(f: Fixture, listener: "api" | "unix", path: string, method: "CONNECT" | "GET") {
  return new Promise<string>((resolve, reject) => {
    const socket = protocolConnection(f, listener);
    cleanups.push(() => { socket.destroy(); });
    socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("Protocol response timed out")); });
    const chunks: Buffer[] = [];
    socket.on("data", c => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
    socket.on("error", reject);
    socket.on("end", () => {
      // Deliberately retain the client sending half. Server cleanup must not need EOF.
      expect(socket.writableEnded).toBe(false);
      socket.setTimeout(0);
      resolve(Buffer.concat(chunks).toString());
    });
    socket.on("connect", () => socket.write(`${method} ${path} HTTP/1.1\r\nHost: localhost\r\n${method === "GET" ? "Connection: Upgrade, HTTP2-Settings\r\nUpgrade: h2c\r\nHTTP2-Settings:\r\n" : ""}\r\n`));
  });
}

const auth = (secret: string) => ({ "Content-Type": "application/json", Authorization: `Bearer ${secret}` });
const refusal = (reason: string, category = "unauthenticated", status = 401, retry = "reauthenticate") => ({ error: { category, status, reason, retry, effect: null } });

/** Shared outcome assertions, usable by later listener mounts and deliberate broken controls. */
function assertRefused(reply: Reply, prohibitedWork: number) { expect(reply.status).toBeGreaterThanOrEqual(400); expect(reply.body).not.toHaveProperty("actor"); expect(prohibitedWork).toBe(0); }
function assertOwned(owned: boolean) { expect(owned).toBe(true); }

type UpgradeOutcome = WireReply | { reset: "ECONNRESET" };
async function upgradeOutcome(driver: BoundaryDriver, path: string, method: string): Promise<UpgradeOutcome> {
  try { return await driver.wire(path, method, true); }
  catch (error) {
    // Only the old listener's exact hang-up is an outcome. Timeouts, refused
    // connections, response errors and malformed data must fail the test.
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ECONNRESET" && error.message === "socket hang up") return { reset: "ECONNRESET" };
    throw error;
  }
}
function assertLegacyParity(outcome: UpgradeOutcome, baseline: WireReply) { conform("legacy Upgrade parity", outcome, baseline); }
function expectFailure(assertion: () => void, name: string, observed: unknown, expected: unknown) {
  let failure: unknown;
  try { assertion(); } catch (error) { failure = error; }
  expect(failure).toBeInstanceOf(ConformanceFailure);
  expect(failure).toMatchObject({ assertion: name, observed, expected });
}
async function maintenanceObservation(f: Fixture, driver: BoundaryDriver) {
  const mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run");
  let data = 0;
  const observe = (req: IncomingMessage) => req.on("newListener", event => { if (event === "data") data++; });
  driver.server.prependListener("request", observe);
  f.state.maintenance = true;
  try {
    const reply = await driver.send().reply;
    return { reply, calls: { mint: mint.mock.calls.length, admission: admission.mock.calls.length,
      data, provider: f.provider.isSessionAuthorityEligible.mock.calls.length } };
  } finally { driver.server.off("request", observe); }
}
function assertMaintenance({ reply, calls }: Awaited<ReturnType<typeof maintenanceObservation>>) {
  conform("maintenance prohibited mint calls", calls.mint, 0);
  conform("maintenance prohibited admission calls", calls.admission, 0);
  conform("maintenance prohibited body data listeners", calls.data, 0);
  conform("maintenance prohibited provider calls", calls.provider, 0);
  expect(reply.status).toBe(503); expect(reply.body).toEqual(refusal("release_not_eligible", "unavailable", 503, "none"));
  assertRefused(reply, calls.mint);
}
function assertCapacity(reply: Reply, owned: number) {
  // Setup evidence is outside the deliberately failed expectation.
  expect(owned).toBe(32);
  conform("capacity while 32 works remain unsettled", reply.status, 503);
  expect(reply.body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
}
async function disconnectedCapacity(f: Fixture, driver: BoundaryDriver, mutant: boolean) {
  const entered = pause(), release = pause(), disconnected = pause();
  let started = 0, settled = 0, aborted = 0;
  f.hooks.beforeMint = signal => signal?.addEventListener("abort", () => { if (++aborted === driver.capacity) disconnected.done(); }, { once: true });
  f.hooks.afterMint = async () => {
    if (++started <= driver.capacity) { if (started === driver.capacity) entered.done(); await release.promise; settled++; }
  };
  const held = Array.from({ length: driver.capacity }, () => driver.send());
  await entered.promise;
  try {
    for (const pending of held) pending.call.destroy();
    for (const pending of held) await expect(pending.reply).rejects.toMatchObject({ code: "ECONNRESET" });
    await disconnected.promise;
    if ((driver.kind === "worker" || driver.kind === "mcp") && !mutant) {
      const cookie = await driver.send({ slow: true, headers: { "Content-Type": "application/json", Cookie: "wtc.session=x" } }).reply;
      expect(cookie.body).toEqual(refusal("provider_cookie_not_supported"));
    }
    const reply = await driver.capacityProbe();
    expect(started - settled).toBe(mutant ? 33 : 32);
    expect(settled).toBe(0);
    if (mutant) {
      expect(driver.kind === "mcp" ? reply.body.result.structuredContent : reply.body).toHaveProperty("actor.kind", "installation");
      expectFailure(() => assertCapacity(reply, driver.capacity), "capacity while 32 works remain unsettled", 200, 503);
    } else assertCapacity(reply, driver.capacity);
  } finally { release.done(); }
}
function assertMaintenanceRelease(reply: Reply) {
  conform("maintenance release status", reply.status, 401);
  // Context revalidation precedes readRelease's eligibility check.
  expect(reply.body).toEqual(refusal("listener_closed"));
  expect(reply.body).not.toHaveProperty("actor");
}
async function bufferedRelease(f: Fixture, driver: BoundaryDriver, mutant: boolean) {
  if (!f.built.supported) throw new Error("supported runtime required");
  const runner = f.built.runner, entered = pause(), release = pause();
  const realRelease = runner.readRelease.bind(runner);
  vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
    if (!mutant) { entered.done(); await release.promise; return realRelease(operation, context, raw, options); }
    // One mutation: buffer the ordinary runner result, then bypass readRelease's
    // final admitted revalidation by committing that old result directly.
    if (operation.kind === "stream") throw new Error("read required");
    const result = await runner.run(operation, context, raw, { signal: options.signal });
    expect(result.ok).toBe(true);
    entered.done(); await release.promise;
    if (!result.ok) throw new Error("successful control read required");
    options.commit(result.value); return { status: "committed" };
  });
  const pending = driver.send(); await entered.promise;
  f.state.maintenance = true; release.done();
  return pending.reply;
}

describe("raw operations namespace", () => {
  it("claims malformed targets without normalizing them and reserves the later MCP path", () => {
    for (const suffix of ["../session.describe", "%2e%2e/session.describe", "session%2edescribe", "session.describe/", "/session.describe", "session.describe?x=1", "session%2fdescribe", "session%5cdescribe", "unknown.operation"]) {
      expect(parseOperationsPath(`/api/operations/${suffix}`, ["session.describe"])).toEqual({ claimed: true, surface: "api", operation: null });
    }
    for (const target of ["/api/operations?session.describe", "/api/operations%session.describe", "/api/operations%2fsession.describe"]) expect(parseOperationsPath(target, ["session.describe"])).toMatchObject({ claimed: true, operation: null });
    expect(parseOperationsPath(route, ["session.describe"])).toMatchObject({ operation: "session.describe" });
    expect(parseOperationsPath("/mcp/operations", [])).toMatchObject({ claimed: true, surface: "mcp" });
    expect(parseOperationsPath("/api/operations-old/session.describe", [])).toEqual({ claimed: false });
  });
});

describe("real API and unix acceptance", () => {
  it.each(["open", "token", "better-auth", "legacy"])("full wire matrix in %s, with no old authentication or usage write", async mode => {
    const f = await fixture(mode);
    const rows = ["none", "installation", "agent", "stored-worker", "unknown-machine", "unknown", "cookie", "header"];
    for (const listener of ["api", "unix"] as const) for (const credential of rows) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (credential === "cookie") headers.Cookie = "__Secure-wtc.session=synthetic";
      else if (credential === "header") headers["X-Worktree-Control-Token"] = "synthetic-pairing";
      else if (credential !== "none") headers.Authorization = `Bearer ${credential === "installation" ? f.installation : credential === "agent" ? f.agent : credential === "stored-worker" ? f.storedLegacy[0].secret : credential === "unknown-machine" ? f.unknownMachine : "unrecognized"}`;
      const r = await f.send(listener, { headers }).reply;
      const accepted = f.drivers[listener].acceptedCredentials.includes(credential);
      if (accepted) {
        expect(r.status).toBe(200); expect(r.body).toMatchObject({ mode, listener, actor: { kind: listener === "unix" ? "operator" : mode === "better-auth" ? "agent" : "installation" } });
        expect(r.headers["cache-control"]).toBe("no-store");
      } else {
        const reason = credential === "cookie" ? listener === "unix" || mode === "legacy" ? "provider_cookie_not_supported" : mode === "open" ? "credential_in_open_mode" : mode === "token" ? "credential_not_accepted_here" : "invalid_credential" : mode === "legacy" ? "unknown_mode"
          : listener === "unix" ? "credential_on_local_listener" : credential === "header" ? "legacy_credential" : credential === "unknown" ? "unrecognized_credential"
          : mode === "open" ? "credential_in_open_mode" : credential === "none" ? "credential_required"
          : mode === "better-auth" && credential === "installation" ? "installation_token_in_account_mode"
          : mode === "better-auth" ? "invalid_credential" : "credential_not_accepted_here";
        expect(r.status).toBe(401); expect(r.body).toEqual(refusal(reason));
      }
    }
    expect(f.oldAuthentication.authenticateInstallation.mock.calls.length).toBe(0); expect(f.oldAuthentication.anonymousInstallation.mock.calls.length).toBe(0); expect(f.legacy).not.toHaveBeenCalled();
    await f.store.admission.run(() => {
      expect(f.store.getCredentialForAuthentication(f.credentialId)?.lastUsedAt).toBeNull();
      for (const row of f.storedLegacy) expect(f.store.getCredentialForAuthentication(row.secret.slice(4, 40))?.lastUsedAt).toBe(iso(NOW - 1000));
    });
  });

  it.each(["worker"] as const)("stored %s credential is refused by committed kind, without a context or usage update", async principal => {
    const f = await fixture("better-auth"), row = f.storedLegacy.find(row => row.principal === principal)!;
    const before = await f.store.admission.run(() => {
      expect(f.store.getPrincipal(principal)).toMatchObject({ kind: principal, status: "active" });
      const stored = f.store.getCredentialForAuthentication(row.secret.slice(4, 40));
      expect(stored).toMatchObject({ kind: row.kind, verifierHash: hash(row.secret), principalId: principal, status: "active" });
      return stored;
    });
    const mint = vi.spyOn(f.runtime, "mint");
    for (const driver of Object.values(f.drivers)) {
      const reply = await driver.send({ headers: auth(row.secret) }).reply;
      expect(reply.status).toBe(401);
      expect(reply.body).toEqual(refusal(driver.kind === "api" ? "invalid_credential" : "credential_on_local_listener"));
      const result = await mint.mock.results.at(-1)!.value;
      expect(result).toEqual({ ok: false, error: reply.body.error }); expect(result).not.toHaveProperty("context");
    }
    await f.store.admission.run(() => expect(f.store.getCredentialForAuthentication(row.secret.slice(4, 40))).toEqual(before));
  });

  it("refuses the retired owner session of an explicitly upgraded former owner on every listener, legacy MCP included, with no usage write", async () => {
    const f = await fixture("better-auth", undefined, undefined, false, false, { formerOwner: true });
    const { secret, principalId } = f.formerOwner!;
    const credentialId = secret.slice(4, 40);
    // The realistic 57 state: a human account with the single owner's admin grant, its session revoked history, its continuity member.
    const stored = () => f.store.admission.run(() => ({
      principal: f.db.prepare("SELECT kind,status FROM remote_principals WHERE id=?").get(principalId),
      credential: f.db.prepare("SELECT principal_id,kind,status,revoked_at IS NOT NULL AS revoked,last_used_at FROM principal_credentials WHERE id=?").get(credentialId),
      grants: f.db.prepare("SELECT role,scope_kind FROM account_grants WHERE account_id=?").all(principalId),
      member: f.db.prepare("SELECT count(*) FROM owner_continuity_members WHERE principal_id=?").pluck().get(principalId),
      owners: f.db.prepare("SELECT count(*) FROM remote_principals WHERE kind='owner'").pluck().get(),
    }));
    const before = await stored();
    expect(before).toMatchObject({ principal: { kind: "human", status: "active" }, credential: { principal_id: principalId, kind: "owner_session", status: "revoked", revoked: 1 },
      grants: [{ role: "admin", scope_kind: "installation" }], member: 1, owners: 0 });
    const w = await workerFixture("better-auth", false, undefined, f), m = await mcpFixture("better-auth", undefined, f);
    const mint = vi.spyOn(f.runtime, "mint");
    for (const driver of Object.values(f.drivers)) {
      const reply = await driver.send({ headers: auth(secret) }).reply;
      expect(reply.status).toBe(401);
      expect(reply.body).toEqual(refusal(driver.kind === "api" ? "invalid_credential" : "credential_on_local_listener"));
    }
    const worker = await w.driver.send({ headers: auth(secret) }).reply;
    expect(worker.status).toBe(401); expect(worker.body).toEqual(refusal("invalid_credential"));
    for (const body of [mcpCall, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "account_list", arguments: {} } },
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "role_list", arguments: { projectId: "project-a" } } }]) {
      const reply = await m.driver.send({ headers: mcpHeaders(secret), body: JSON.stringify(body) }).reply;
      expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("invalid_credential"));
    }
    for (const result of mint.mock.results) expect(await result.value).not.toHaveProperty("context");
    // The legacy MCP endpoint, unchanged, does not accept it either.
    await expect(m.client(true, secret)).rejects.toThrow();
    expect(m.usage).not.toHaveBeenCalled(); expect(w.usage).not.toHaveBeenCalled();
    expect(await stored()).toEqual(before);
  }, 60_000);

  it("keeps real admin directory/socket permissions private", async () => {
    const f = await fixture();
    expect(lstatSync(f.root).mode & 0o777).toBe(0o700);
    expect(lstatSync(f.socketPath).isSocket()).toBe(true);
    expect(lstatSync(f.socketPath).mode & 0o777).toBe(0o600);
  });

  it("uses security headers and terminal finite JSON replies", async () => {
    const f = await fixture();
    for (const driver of Object.values(f.drivers)) for (const method of ["POST", "GET"]) {
      const reply = await driver.send({ method }).reply;
      expect(reply.status).toBe(method === "POST" ? 200 : 400);
      expect(reply.headers["cache-control"]).toBe("no-store");
      expect(reply.headers["content-type"]).toBe("application/json; charset=utf-8");
      expect(reply.headers["x-content-type-options"]).toBe("nosniff");
      expect(reply.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
      expect(reply.headers["retry-after"]).toBeUndefined();
      expect(reply.body).toHaveProperty(method === "POST" ? "actor" : "error");
    }
  });

  it("rejects malformed UTF-8 and duplicate singleton headers before mint", async () => {
    const f = await fixture(), mint = vi.spyOn(f.runtime, "mint");
    for (const driver of Object.values(f.drivers)) {
      const invalid = await driver.send({ body: Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]) }).reply;
      expect(invalid.status).toBe(400); expect(invalid.body).toEqual(refusal("invalid_request", "invalid_request", 400, "none"));
      for (const header of ["Host", "Content-Type", "Origin"]) {
        const headers = ["Content-Length", "2", "Content-Type", "application/json", header, header === "Content-Type" ? "application/json" : "localhost", header, header === "Content-Type" ? "application/json" : "localhost"];
        const reply = await driver.send({ headers }).reply;
        expect(reply.status).toBe(400);
      }
    }
    expect(mint).not.toHaveBeenCalled();
  });

  it("keeps one body ceiling for the retired project command on operations and the admin route (unix executor stubbed)", async () => {
    const f = await fixture(), driver = f.drivers.unix;
    const body = JSON.stringify({ command: "project", padding: "x".repeat(17 * 1024) });
    const reply = await driver.send({ body }).reply;
    expect(reply.status).toBe(413); expect(reply.body).toEqual(refusal("request_too_large", "payload_too_large", 413, "none"));
    expect((await driver.send({ path: driver.legacyPath, body }).reply).body).toMatchObject({ code: "invalid_input" });
    expect((await driver.send({ path: driver.legacyPath, body: '{"command":"project","action":"dashboard"}' }).reply).status).toBe(404);
    expect(f.legacy).not.toHaveBeenCalled();
  });

  it("preserves legacy h2c status and bodies against listeners without the operations mount", async () => {
    const old = await fixture("open", undefined, "unmounted"), mounted = await fixture();
    for (const listener of ["api", "unix"] as const) {
      const targets = listener === "api" ? [["/", "GET"], ["/index.html", "GET"], ["/api/auth/status", "GET"], ["/api/status", "GET"]]
        : [["/auth", "POST"], ["/api/status", "GET"], ["/unknown", "GET"]];
      for (const [path, method] of targets) {
        const baseline = await wire(old, listener, path, method);
        assertLegacyParity(await upgradeOutcome(old.drivers[listener], path, method), baseline);
        expect(await wire(mounted, listener, path, method)).toEqual(baseline);
        assertLegacyParity(await upgradeOutcome(mounted.drivers[listener], path, method), baseline);
      }
      for (const path of ["/auth", "/api/status", "example.invalid:443"]) {
        expect(await protocolWire(old, listener, path, "CONNECT")).toBe("");
        expect(await protocolWire(mounted, listener, path, "CONNECT")).toBe("");
      }
      const response = await protocolWire(mounted, listener, route, "GET");
      expect(response).toContain("400 Bad Request");
      expect(response).toContain(JSON.stringify(refusal("method_not_allowed", "invalid_request", 400, "none")));
    }
  });

  it.each(["api", "unix"] as const)("negative control: the old %s Upgrade listener fails legacy parity exactly at ECONNRESET", async listener => {
    const f = await fixture(), driver = f.drivers[listener];
    const path = listener === "api" ? "/api/auth/status" : "/auth", method = listener === "api" ? "GET" : "POST";
    const baseline = await driver.wire(path, method);
    // One mutation: restore the old upgrade listener on unclaimed legacy targets.
    driver.server.on("upgrade", (_request, socket) => socket.destroy());
    const broken = await upgradeOutcome(driver, path, method);
    expectFailure(() => assertLegacyParity(broken, baseline), "legacy Upgrade parity", { reset: "ECONNRESET" }, baseline);
  });

  it("refuses normalized aliases before all legacy work, with cookie refusal first", async () => {
    const f = await fixture("better-auth");
    const admission = vi.spyOn(f.store.admission, "run"), mint = vi.spyOn(f.runtime, "mint");
    let reads = 0;
    for (const server of [f.controller.server, f.admin.server]) server.prependListener("request", req => {
      req.on("newListener", event => { if (event === "data") reads++; });
    });
    const aliases: string[] = [];
    for (const namespace of ["/api/operations", "/mcp/operations"]) {
      aliases.push(`/./${namespace.slice(1)}`, `/x/../${namespace.slice(1)}`, `/${namespace}`, `/\\${namespace.slice(1)}`,
        namespace.replace("/operations", "//operations"), namespace.replace("/operations", "\\operations"),
        namespace.replace("/operations", "%2foperations"), namespace.replace("/operations", "%5Coperations"),
        namespace.replace("operations", "%6fperations"), `${namespace}/%2e`, `${namespace}/x/%2e%2e`,
        // Network-path and absolute-form targets: the legacy dispatcher's URL parser drops the authority.
        `//example.invalid${namespace}`, `//user@example.invalid:8443${namespace}`, `/\\example.invalid${namespace}`,
        `//example.invalid/./${namespace.slice(1)}`, `//example.invalid${namespace.replace("/operations", "/%2e/operations")}`,
        `http://example.invalid${namespace}`);
      for (const dot of [".", "%2e", "%2E"]) {
        aliases.push(`/${dot}/${namespace.slice(1)}`, namespace.replace("/operations", `/${dot}/operations`),
          `/\\${dot}%2f${namespace.slice(1).replace("/", "//")}`);
      }
      for (const dots of ["..", ".%2e", "%2e.", "%2e%2E"]) {
        aliases.push(`/x/${dots}/${namespace.slice(1)}`, namespace.replace("/operations", `/x/${dots}/operations`));
      }
    }
    for (const listener of ["api", "unix"] as const) for (const alias of aliases) {
      for (const method of ["GET", "POST", "OPTIONS"]) for (const cookie of [false, true]) {
        const headers = { "Content-Type": "application/json", ...(cookie ? { Cookie: "wtc.session=x" } : {}) };
        const reply = await f.send(listener, { path: alias + "/session.describe", method, headers }).reply;
        expect(reply.status, `${listener} ${method} ${alias} cookie=${cookie}`).toBe(cookie && listener === "unix" ? 401 : 404);
        expect(reply.body).toEqual(cookie && (listener === "unix") ? refusal("provider_cookie_not_supported") : refusal("operation_not_found", "not_found", 404, "none"));
      }
    }
    expect(admission).not.toHaveBeenCalled(); expect(mint).not.toHaveBeenCalled(); expect(reads).toBe(0);
    expect(f.oldAuthentication.authenticateInstallation).not.toHaveBeenCalled();
    expect(f.oldAuthentication.anonymousInstallation).not.toHaveBeenCalled(); expect(f.legacy).not.toHaveBeenCalled();
    expect(f.provider.isSessionAuthorityEligible).not.toHaveBeenCalled();
  });

  it("keeps near-prefix legacy targets identical to the unmounted listeners", async () => {
    const old = await fixture("open", undefined, "unmounted"), mounted = await fixture();
    const targets = ["/api/operationsX", "/api/operations.json", "/api/operations-old/session.describe", "/api/operations_",
      "/api/operation", "/api/status", "/mcp/operationsX", "/mcp/operations.json", "/mcp/operations-old", "/mcp/operation",
      "/./api/operationsX", "/api/x/../operations.json", "/%2e/api/operationsX", "//api/operationsX", "/api%2foperationsX"];
    for (const listener of ["api", "unix"] as const) for (const path of targets) {
      expect(parseOperationsPath(path, ["session.describe"])).toEqual({ claimed: false });
      for (const method of ["GET", "POST", "OPTIONS"]) {
        expect(await wire(mounted, listener, path, method)).toEqual(await wire(old, listener, path, method));
      }
    }
  });

  it("always answers unsupported mode even if mint unexpectedly succeeds", async () => {
    const f = await fixture("legacy");
    const mint = vi.spyOn(f.runtime, "mint").mockResolvedValue({ ok: true, context: {} } as never);
    for (const listener of ["api", "unix"] as const) {
      expect((await f.send(listener).reply).body).toEqual(refusal("unknown_mode"));
    }
    expect(mint).toHaveBeenCalledTimes(2); expect(f.legacy).not.toHaveBeenCalled();
    expect(f.oldAuthentication.authenticateInstallation).not.toHaveBeenCalled();
    expect(f.oldAuthentication.anonymousInstallation).not.toHaveBeenCalled();
  });

  it("preserves duplicate and mixed raw credentials", async () => {
    const f = await fixture("token");
    for (const headers of [
      ["Host", "localhost", "Content-Type", "application/json", "Content-Length", "2", "Authorization", `Bearer ${f.installation}`, "Authorization", `Bearer ${f.installation}`],
      { ...auth(f.installation), "X-Worktree-Control-Token": f.installation },
      { ...auth(f.installation), "X-Worktree-Switcher-Token": f.installation },
    ]) expect((await f.send("api", { headers }).reply).body).toEqual(refusal("mixed_credentials"));
    expect((await f.send("api", { headers: { ...auth(f.installation), Cookie: "wtc.session=x" } }).reply).body).toEqual(refusal("mixed_credentials"));
  });

  it("cookie refusal precedes body, admission and even saturated unix capacity", async () => {
    const f = await fixture("better-auth"), release = pause(), entered = pause();
    let count = 0;
    f.hooks.legacy = async () => { if (++count === 32) entered.done(); await release.promise; return {}; };
    const held = Array.from({ length: 32 }, () => f.send("unix", { path: "/auth" }));
    await entered.promise;
    let dataListeners = 0;
    const observe = (req: IncomingMessage) => req.on("newListener", event => { if (event === "data") dataListeners++; });
    f.admin.server.prependListener("request", observe);
    const mint = vi.spyOn(f.runtime, "mint");
    try {
      for (let i = 0; i < 35; i++) {
        expect((await f.send("unix", { slow: true, headers: { "Content-Type": "application/json", Cookie: "wtc.session=x" } }).reply).body).toEqual(refusal("provider_cookie_not_supported"));
      }
      expect(dataListeners).toBe(0); expect(mint.mock.calls.length).toBe(0); expect(f.provider.isSessionAuthorityEligible.mock.calls.length).toBe(0);
    } finally { release.done(); await Promise.all(held.map(h => h.reply)); }
  });

  it.each(["token", "better-auth"])("accepts bearer-like token headers in %s without invoking the old resolver", async mode => {
    const f = await fixture(mode);
    for (const name of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
      expect((await f.send("api", { headers: { "Content-Type": "application/json", [name]: mode === "token" ? f.installation : f.agent } }).reply).status).toBe(200);
    }
    expect(f.oldAuthentication.authenticateInstallation.mock.calls.length).toBe(0);
  });

  it("refuses browser headers and every credential on unix", async () => {
    const f = await fixture();
    for (const headers of [{ Origin: "https://fixture.example" }, { "Sec-Fetch-Site": "none" }, { Cookie: "unrelated=x" }] as Record<string, string>[]) {
      expect((await f.send("unix", { headers: { "Content-Type": "application/json", ...headers } }).reply).body).toEqual(refusal("browser_headers_on_unix"));
    }
  });

  it("agent sees zero roles, then only its one project; body and headers grant no authority", async () => {
    const f = await fixture("better-auth");
    expect((await f.send("api", { headers: auth(f.agent) }).reply).body.projects).toEqual([]);
    await f.grant();
    const r = await f.send("api", { headers: { ...auth(f.agent), "X-Actor": "operator", "X-Session": "forged", "X-Listener": "unix" } }).reply;
    expect(r.body.actor.kind).toBe("agent"); expect(r.body.projects.map((p: { projectId: string }) => p.projectId)).toEqual(["project-a"]);
    for (const body of ['{"actor":"operator"}', '{"session":"forged"}', '{"listener":"unix"}']) expect((await f.send("api", { headers: auth(f.agent), body }).reply).body).toEqual(refusal("unexpected_input", "invalid_request", 400, "none"));
  });

  it("strict JSON, content type, path and all method refusals remain terminal on both listeners", async () => {
    const f = await fixture();
    for (const listener of ["api", "unix"] as const) {
      for (const body of ['{"x":1,"x":2}', '{} {}', '[]', 'null', '1', '"text"']) expect((await f.send(listener, { body }).reply).body).toEqual(refusal("invalid_request", "invalid_request", 400, "none"));
      expect((await f.send(listener, { headers: { "Content-Type": "text/plain" } }).reply).status).toBe(400);
      for (const path of [route + "/", route + "?x=1", "/api/operations//session.describe", "/api/operations/../session.describe", "/api/operations/%2e/session.describe", "/api/operations/session%2edescribe", "/api/operations/unknown.operation"]) {
        expect((await f.send(listener, { path }).reply).body).toEqual(refusal("operation_not_found", "not_found", 404, "none"));
      }
      for (const method of ["GET", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE"]) expect((await f.send(listener, { method }).reply).body).toEqual(refusal("method_not_allowed", "invalid_request", 400, "none"));
    }
    expect(f.legacy).not.toHaveBeenCalled(); expect(f.oldAuthentication.anonymousInstallation.mock.calls.length).toBe(0);
  });

  it("answers HEAD and Upgrade inside the namespace through normal HTTP dispatch", async () => {
    const f = await fixture();
    for (const listener of ["api", "unix"] as const) {
      expect((await f.send(listener, { method: "HEAD" }).reply).status).toBe(400);
      const raw = await protocolWire(f, listener, route, "GET");
      expect(raw).toContain("400 Bad Request"); expect(raw).toContain('"reason":"method_not_allowed"');
    }
    expect(f.oldAuthentication.authenticateInstallation).not.toHaveBeenCalled(); expect(f.legacy).not.toHaveBeenCalled();
  });

  it("starts both listeners without CONNECT or Upgrade listeners and closes every CONNECT target", async () => {
    const f = await fixture();
    const mint = vi.spyOn(f.runtime, "mint");
    for (const listener of ["api", "unix"] as const) {
      const server = f[listener === "api" ? "controller" : "admin"].server;
      expect(server.listenerCount("connect")).toBe(0); expect(server.listenerCount("upgrade")).toBe(0);
      for (const target of [route, "example.invalid:443", "/auth", "/api/status"]) {
        expect(await protocolWire(f, listener, target, "CONNECT")).toBe("");
        await vi.waitFor(async () => expect(await connectionCount(server)).toBe(0));
        expect(mint).not.toHaveBeenCalled(); expect(f.legacy).not.toHaveBeenCalled();
        expect(f.oldAuthentication.anonymousInstallation).not.toHaveBeenCalled();
        expect((await f.send(listener, { headers: { "Content-Type": "application/json", Connection: "close" } }).reply).status).toBe(200);
        mint.mockClear();
      }
    }
  });

  it.each(["api", "unix"] as const)("%s cleans up half-open and reset protocol clients and completes server.close", async listener => {
    const f = await fixture();
    const server = f[listener === "api" ? "controller" : "admin"].server;
    const unhandled = vi.fn();
    // Observe without handling exceptions; Vitest also fails on unhandled errors.
    process.on("uncaughtExceptionMonitor", unhandled);
    try {
      for (const method of ["CONNECT", "GET"] as const) {
        const raw = await protocolWire(f, listener, route, method);
        if (method === "CONNECT") expect(raw).toBe("");
        else { expect(raw).toContain("400 Bad Request"); expect(raw).toContain('"reason":"method_not_allowed"'); }
        await vi.waitFor(async () => expect(await connectionCount(server)).toBe(0));
        await resetProtocol(f, listener, method);
        await vi.waitFor(async () => expect(await connectionCount(server)).toBe(0));
        expect((await f.send(listener, { headers: { "Content-Type": "application/json", Connection: "close" } }).reply).status).toBe(200);
        await vi.waitFor(async () => expect(await connectionCount(server)).toBe(0));
      }
      // Use Node's close directly: no force-close helper may hide leaked sockets.
      await closeListener(server);
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off("uncaughtExceptionMonitor", unhandled); }
  });

  it("keeps legacy paths working in legacy mode, five per listener (unix executor stubbed)", async () => {
    const f = await fixture("legacy");
    f.legacy.mockClear();
    const supported = ["status", "backup", "auth-provider"];
    for (const command of supported) {
      const reply = await f.send("unix", { path: "/auth", body: JSON.stringify({ command }) }).reply;
      expect(reply.status).toBe(200);
      expect(reply.body).toEqual({ result: { echo: { command } } });
    }
    expect(f.legacy.mock.calls.map(([body]) => body)).toEqual(supported.map(command => ({ command })));
    // identity-admin was removed with owner sessions (D3-1a) and project with its dashboard read (D3-8b): the socket refuses both before the executor.
    for (const command of ["identity-admin", "project"]) {
      const removed = await f.send("unix", { path: "/auth", body: JSON.stringify({ command }) }).reply;
      expect(removed.status).toBe(404);
      expect(removed.body).toEqual({ error: "Unknown admin operation." });
    }
    expect(f.legacy).toHaveBeenCalledTimes(supported.length);
    for (const path of ["/", "/index.html", "/api/auth/status", "/api/unknown", "/api/operations-old/session.describe"]) {
      const reply = await new Promise<number>((resolve, reject) => {
        const call = request({ hostname: "127.0.0.1", port: (f.controller.server.address() as AddressInfo).port, path }, res => { res.resume(); res.on("end", () => resolve(res.statusCode!)); }); call.on("error", reject); call.end();
      });
      expect(reply).toBe(path === "/" || path === "/index.html" || path === "/api/auth/status" ? 200 : 401);
    }
  });
});

describe("boundary conformance through real listeners", () => {
  it.each(["api", "unix"] as const)("%s keeps maintenance refusal and origin policy without application work (unix legacy gate stubbed)", async listener => {
    const f = await fixture(), driver = f.drivers[listener];
    const observation = await maintenanceObservation(f, driver);
    assertMaintenance(observation);
    const mint = vi.spyOn(f.runtime, "mint");
    // Unix neighbour maintenance is a stubbed executor gate; API gate is real.
    const effect = vi.fn(); f.hooks.legacy = effect;
    // Backups keep their own maintenance rule; every other API path that the legacy router still answers is gated.
    const old = await f.send(listener, { path: listener === "api" ? "/api/unlisted" : driver.legacyPath }).reply;
    assertRefused(old, effect.mock.calls.length);
    if (listener === "api") { expect(old.status).toBe(503); expect(old.body).toEqual({ code: "backup_busy", error: "backup_busy" }); }
    f.state.maintenance = false;
    if (listener === "api") assertRefused(await f.send(listener, { headers: { "Content-Type": "application/json", Origin: "https://foreign.example" } }).reply, mint.mock.calls.length);
    // Configuration belongs to provider sessions. No provider call is permitted in 5a.
    f.state.configChanged = true;
    expect((await f.send(listener).reply).status).toBe(200);
  });

  it.each(["api", "unix"] as const)("%s enforces production byte ceilings before mint (unix legacy executor stubbed)", async listener => {
    const f = await fixture(), mint = vi.spyOn(f.runtime, "mint");
    const body = JSON.stringify({ padding: "x".repeat(listener === "api" ? 65536 : 16384) });
    const driver = f.drivers[listener], reply = await driver.send({ body }).reply;
    expect(reply.status).toBe(413); expect(reply.body).toEqual(refusal("request_too_large", "payload_too_large", 413, "none"));
    assertRefused(reply, mint.mock.calls.length);
    const effect = vi.fn(); f.hooks.legacy = effect;
    // The legacy write has the same 64 KiB ceiling: one byte more of the same command never reaches the service.
    const command = '{"action":"create","idempotencyKey":"fixture"}';
    const legacyBody = listener === "api" ? command.padEnd(64 * 1024 + 1) : body;
    assertRefused(await f.send(listener, { path: driver.legacyPath, body: legacyBody }).reply,
      listener === "api" ? f.legacyWrite.mock.calls.length : effect.mock.calls.length);
    if (listener === "api") {
      expect((await f.send(listener, { path: driver.legacyPath, body: command.padEnd(64 * 1024) }).reply).status).toBe(202);
      expect(f.legacyWrite).toHaveBeenCalledOnce();
    }
  });

  it("controlled adapter: bounds a slow body and response on real HTTP (stubbed limits/dispatch)", async () => {
    const f = await fixture("open", { deadlineMs: 50, responseBytes: 32 });
    expect((await f.send("api", { slow: true }).reply).status).toBeGreaterThanOrEqual(400);
    expect((await f.send("api").reply).body).toEqual(refusal("response_too_large", "payload_too_large", 413, "none"));
  });

  it("controlled adapter: commits exactly one 413 envelope for an oversized response (stubbed limits/dispatch)", async () => {
    const f = await fixture("open", { responseBytes: 32 });
    if (!f.runtime.supported) throw new Error("Expected a supported fixture");
    const runner = vi.spyOn(f.runtime.runner, "readRelease");
    const writes: ReturnType<typeof vi.spyOn>[] = [], ends: ReturnType<typeof vi.spyOn>[] = [];
    f.controller.server.prependListener("request", (_req, res) => {
      writes.push(vi.spyOn(res, "writeHead")); ends.push(vi.spyOn(res, "end"));
    });
    const reply = await f.send("api").reply;
    expect(reply.status).toBe(413);
    expect(reply.body).toEqual(refusal("response_too_large", "payload_too_large", 413, "none"));
    expect(writes).toHaveLength(1); expect(writes[0]).toHaveBeenCalledOnce();
    expect(ends).toHaveLength(1); expect(ends[0]).toHaveBeenCalledOnce();
    expect(runner).toHaveBeenCalledOnce(); expect(await runner.mock.results[0].value).toMatchObject({ status: "committed" });
  });

  it.each(["grant", "revoke", "rotate", "maintenance", "shutdown", "disconnect", "deadline"])("revalidates %s between mint and actual write", async change => {
    const f = await fixture(change === "rotate" ? "token" : "better-auth");
    await f.grant();
    const entered = pause(), release = pause();
    f.hooks.afterMint = async () => { entered.done(); await release.promise; };
    const r = f.send("api", { headers: auth(change === "rotate" ? f.installation : f.agent) });
    await entered.promise;
    if (change === "grant") await f.store.admission.run(() => f.db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run());
    if (change === "revoke") await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.credentialId));
    if (change === "rotate") await f.store.admission.run(() => { const p = f.store.getAuthenticationPolicy(); f.store.saveAuthenticationPolicy({ ...p, token: { ...p.token!, verifierHash: hash(token("wsi")) } }, "fixture", "fixture"); });
    if (change === "maintenance") f.state.maintenance = true;
    if (change === "shutdown") f.state.stopping = true;
    if (change === "disconnect") { r.call.destroy(); await new Promise<void>(done => setImmediate(done)); }
    if (change === "deadline") f.clock.offset = OPERATIONS_HTTP_LIMITS.deadlineMs + 1;
    release.done();
    if (change === "disconnect") await expect(r.reply).rejects.toThrow();
    else {
      const reply = await r.reply;
      if (change === "grant") { expect(reply.status).toBe(200); expect(reply.body.projects).toEqual([]); }
      else if (change === "deadline") {
        expect(reply.status).toBe(503); expect(reply.body).toEqual(refusal("release_timed_out", "unavailable", 503, "retry"));
      } else expect(reply.status).toBeGreaterThanOrEqual(400);
    }
  });

  it("keeps the API's 32-request bound before body reads, with cookies excluded", async () => {
    const f = await fixture(); let reading = 0; const ready = pause();
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data" && ++reading === 32) ready.done(); }));
    const held = Array.from({ length: 32 }, () => f.send("api", { slow: true }));
    await ready.promise;
    try {
      expect((await f.send("api").reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
      expect((await f.send("api", { slow: true, headers: { Cookie: "wtc.session=x" } }).reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
      expect(reading).toBe(32);
    } finally { for (const pending of held) pending.call.destroy(); }
  });

  it("matches legacy Retry-After during real provider-storage contention on both operations listeners", async () => {
    const f = await fixture(), entered = pause(), release = pause();
    const borrow = f.store.authenticationProviderStorage().borrow(async () => { entered.done(); await release.promise; });
    await entered.promise;
    try {
      const legacy = await f.drivers.api.send({ path: f.drivers.api.legacyPath }).reply;
      expect(legacy.status).toBe(503); expect(legacy.body.code).toBe("database_busy");
      expect(legacy.headers["retry-after"]).toBe("1");
      for (const driver of Object.values(f.drivers)) {
        const reply = await driver.send().reply;
        expect(reply.body).toEqual(refusal("admission_refused", "busy", 503, "retry"));
        expect(reply.status).toBe(legacy.status); expect(reply.headers["retry-after"]).toBe(legacy.headers["retry-after"]);
      }
      expect(f.legacyWrite).not.toHaveBeenCalled(); expect(f.legacy).not.toHaveBeenCalled();
      // D3-3b: each retired legacy path answers 404 not_found before admission, so contention never reaches it and it
      // carries no Retry-After; the still-live legacy write above was refused by admission itself.
      // Node's client sends a DELETE unchunked, so the driver's default `{}` body would arrive unframed after the
      // request and break the connection; the DELETE probe sends an empty body, as the other DELETE cases do.
      const admitted = vi.spyOn(f.store.admission, "run");
      for (const [method, path, body] of [["POST", "/api/projects", "{}"], ["DELETE", "/api/projects/fixture", ""], ["POST", "/api/knowledge", "{}"], ["POST", "/api/identity/admin", "{}"],
        ["POST", "/api/projects/fixture/metadata/refresh", "{}"], ["POST", "/api/dev-vault", "{}"], ["POST", "/api/user-backups", "{}"], ["GET", "/api/dashboard", ""], ["GET", "/api/events", ""]]) {
        const retired = await f.drivers.api.send({ method, path, body }).reply
          .catch((error: unknown) => { throw new Error(`${method} ${path}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); });
        expect(retired.status, `${method} ${path}`).toBe(404); expect(retired.body, `${method} ${path}`).toEqual({ code: "not_found" });
        expect(retired.headers["retry-after"], `${method} ${path}`).toBeUndefined();
      }
      expect(admitted).not.toHaveBeenCalled(); expect(f.legacyWrite).not.toHaveBeenCalled();
    } finally { release.done(); await borrow; }
  });

  it.each(["unix"] as const)("%s configuration change still refuses cookies before provider/admission/body work", async listener => {
    const f = await fixture("better-auth"), driver = f.drivers[listener];
    f.state.configChanged = true;
    const admission = vi.spyOn(f.store.admission, "run"), mint = vi.spyOn(f.runtime, "mint"); let data = 0;
    driver.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") data++; }));
    const reply = await driver.send({ slow: true, headers: { "Content-Type": "application/json", Cookie: "wtc.session=x" } }).reply;
    expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("provider_cookie_not_supported"));
    expect(admission).not.toHaveBeenCalled(); expect(mint).not.toHaveBeenCalled(); expect(data).toBe(0);
    expect(f.provider.isSessionAuthorityEligible).not.toHaveBeenCalled();
  });

  it("refuses admission contention while real provider storage is pending, and cancels a queued disconnected request", async () => {
    const f = await fixture(), entered = pause(), release = pause();
    const borrow = f.store.authenticationProviderStorage().borrow(async () => { entered.done(); await release.promise; });
    await entered.promise;
    const effect = vi.fn(); f.hooks.afterMint = effect;
    try {
      const reply = await f.send("api").reply;
      expect(reply.body).toEqual(refusal("admission_refused", "busy", 503, "retry"));
      assertRefused(reply, effect.mock.calls.length);
      const queued = pause(), cancelled = pause();
      f.hooks.beforeMint = signal => { queued.done(); signal?.addEventListener("abort", cancelled.done, { once: true }); };
      const pending = f.send("api"); await queued.promise;
      pending.call.destroy(); await cancelled.promise;
      await expect(pending.reply).rejects.toThrow();
    } finally { release.done(); await borrow; }
    expect(effect.mock.calls.length).toBe(0);
    expect((await f.send("api").reply).status).toBe(200);
  });

  it("shares the real unix ceiling and drain with a stubbed /auth executor after disconnect", async () => {
    const f = await fixture(), entered = pause(), release = pause();
    let active = 0;
    f.hooks.legacy = async () => { active++; if (active === 16) entered.done(); await release.promise; return {}; };
    const held = Array.from({ length: 16 }, () => f.send("unix", { path: "/auth" }));
    const bodies = Array.from({ length: 16 }, () => f.send("unix", { slow: true }));
    await entered.promise;
    // A final request is ordered after the slow bodies on this local listener.
    expect((await f.send("unix").reply).status).toBe(503);
    expect((await f.send("unix", { path: "/auth" }).reply).status).toBe(503);
    for (const h of [...held, ...bodies]) h.call.destroy();
    let drained = false;
    const closing = f.admin.close().then(() => { drained = true; });
    await new Promise<void>(r => setImmediate(r)); assertOwned(!drained);
    release.done(); await closing; expect(drained).toBe(true);
  });

  it("shutdown retains the real open SQLite handle and lock record until an admitted request settles", async () => {
    const f = await fixture(), entered = pause(), release = pause();
    const lockPath = join(f.root, "shutdown", "controller.lock"), lock = acquireControllerLock(lockPath);
    cleanups.push(() => lock.release());
    const record = readFileSync(lockPath, "utf8");
    f.hooks.afterMint = async () => { entered.done(); await release.promise; };
    const pending = f.send("api"); await entered.promise;
    // Only the service facade is stubbed. These callbacks perform the real close;
    // the real CLI shutdown function owns both real listeners and the real lock.
    const shutdown = createControllerShutdown({ service: { closeAdmission() {}, shutdown: async () => {
      expect(f.db.open).toBe(true); expect(readFileSync(lockPath, "utf8")).toBe(record);
      f.store.close(); expect(f.db.open).toBe(false);
    } }, stopping: () => { f.state.stopping = true; }, userSchedules: undefined,
      backups: { close() {} }, remoteVerification: null, mcp: null,
      controller: f.controller, adminSocket: f.admin,
      removeServiceAccess() { expect(f.db.open).toBe(false); expect(readFileSync(lockPath, "utf8")).toBe(record); }, controllerLock: lock });
    const stopping = shutdown();
    try {
      await new Promise<void>(done => setImmediate(done));
      expect(f.state.stopping).toBe(true); assertOwned(f.db.open);
      expect(readFileSync(lockPath, "utf8")).toBe(record);
    } finally { release.done(); }
    expect((await pending.reply).status).toBeGreaterThanOrEqual(400);
    await stopping; expect(f.db.open).toBe(false); expect(existsSync(lockPath)).toBe(false);
  });

  it("negative control: omitted maintenance guard starts exactly one measured mint", async () => {
    const f = await fixture("open", undefined, "omit_guard");
    const observation = await maintenanceObservation(f, f.drivers.api);
    expect(observation.reply.status).toBe(200); expect(observation.reply.body).toHaveProperty("actor.kind", "installation");
    expect(observation.calls.admission).toBeGreaterThan(0); expect(observation.calls.data).toBe(1);
    expectFailure(() => assertMaintenance(observation), "maintenance prohibited mint calls", 1, 0);
  });

  it("retains all 32 API slots until disconnected work settles through production dispatch", async () => {
    const f = await fixture(); await disconnectedCapacity(f, f.drivers.api, false);
  });
  it("negative control: early slot release admits request 33 while all 32 works remain unsettled", async () => {
    const f = await fixture("open", undefined, "early_release"); await disconnectedCapacity(f, f.drivers.api, true);
  });

  it("revalidates maintenance before releasing a buffered response through production dispatch", async () => {
    const f = await fixture(), reply = await bufferedRelease(f, f.drivers.api, false);
    assertMaintenanceRelease(reply);
  });
  it("negative control: buffered success without revalidation writes exactly 200 with a DTO after maintenance", async () => {
    const f = await fixture(), reply = await bufferedRelease(f, f.drivers.api, true);
    expect(reply.body).toHaveProperty("actor.kind", "installation");
    expectFailure(() => assertMaintenanceRelease(reply), "maintenance release status", 200, 401);
  });

  it.each(["api", "unix"] as const)("%s writes success only inside real core admission and hides credential IDs", async listener => {
    const f = await fixture("token"); let admittedWrite = false;
    const server = listener === "api" ? f.controller.server : f.admin.server;
    server.prependListener("request", (_req, response) => {
      const writeHead = response.writeHead.bind(response);
      response.writeHead = ((...args: Parameters<ServerResponse["writeHead"]>) => {
        if (args[0] === 200) { f.store.getAuthenticationPolicy(); admittedWrite = true; }
        return writeHead(...args);
      }) as ServerResponse["writeHead"];
    });
    const reply = await f.send(listener, { headers: listener === "api" ? auth(f.installation) : undefined }).reply;
    expect(reply.status).toBe(200); expect(admittedWrite).toBe(true);
    expect(JSON.stringify(reply.body).includes(f.credentialId)).toBe(false);
    expect(JSON.stringify(reply.body).includes(f.installation.slice(4, 40))).toBe(false);
  });

  it("controlled adapter/end hook: holds capacity through response completion after admitted work returns", async () => {
    const f = await fixture("open", { maxInFlight: 1 }), intercepted = pause();
    let finish: (() => void) | undefined;
    const hold = (_req: IncomingMessage, response: ServerResponse) => {
      f.controller.server.off("request", hold);
      const end = response.end.bind(response);
      response.end = ((...args: Parameters<ServerResponse["end"]>) => { finish = () => { end(...args); }; intercepted.done(); return response; }) as ServerResponse["end"];
    };
    // Controlled end hook, not a backpressure claim: Node's end is delayed.
    // A separate test below observes a real socket.write returning false.
    f.controller.server.prependListener("request", hold);
    const pending = f.send("api"); await intercepted.promise;
    try { expect((await f.send("api").reply).status).toBe(503); }
    finally { finish?.(); }
    expect((await pending.reply).status).toBe(200);
    expect((await f.send("api").reply).status).toBe(200);
  });

  // Inserts 300 durable rows to cross the real socket high-water mark.
  it.each(["api", "unix"] as const)("%s completes a large real DTO under real socket backpressure", async listener => {
    const f = await fixture(), driver = f.drivers[listener];
    // session.describe can list 500 projects, so it is NOT always a tiny DTO.
    // Keep this below the real 256 KiB limit, above Node's socket high-water mark.
    await f.store.admission.run(() => {
      for (let i = 0; i < 300; i++) {
        const id = `large-${String(i).padStart(3, "0")}-${"x".repeat(145)}`;
        f.store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
      }
    });
    let backpressured = false, backpressureBeforeFinish = false, finished = false;
    driver.server.prependOnceListener("request", (_req, response) => {
      const socket = response.socket!, write = socket.write.bind(socket);
      // Observe the real write's return value. No bytes, end, drain or finish
      // are delayed or simulated. The separate end-hook test controls ownership.
      socket.write = ((...args: Parameters<Socket["write"]>) => {
        const accepted = write(...args);
        if (!accepted) { backpressured = true; backpressureBeforeFinish ||= !finished; }
        return accepted;
      }) as Socket["write"];
      response.once("finish", () => { finished = true; });
    });
    const reply = await driver.send().reply;
    expect(reply.status).toBe(200); expect(reply.body.projects).toHaveLength(302);
    expect(Buffer.byteLength(JSON.stringify(reply.body))).toBeGreaterThan(64 * 1024);
    expect(backpressured).toBe(true); expect(backpressureBeforeFinish).toBe(true); expect(finished).toBe(true);
    expect((await driver.capacityProbe()).status).toBe(200);
  }, 20_000);

  // Waits for the production ten-second unix body deadline.
  it("uses the socket's real ten second deadline for a slow operations body", async () => {
    const f = await fixture(), mint = vi.spyOn(f.runtime, "mint");
    const reply = await f.send("unix", { slow: true }).reply;
    assertRefused(reply, mint.mock.calls.length);
  }, 15_000);
});

const cookieHeaders = { Host: "controller.test", Origin: "https://controller.test", "Content-Type": "application/json", Cookie: "__Secure-wtc.session_token=synthetic" };
describe("operations cookie listener conformance", () => {
  it.each([
    ["Host", "other.test", "invalid_authority", 400],
    ["Origin", "https://other.test", "origin_forbidden", 403],
    ["Origin", "", "origin_forbidden", 403],
    ["Sec-Fetch-Site", "cross-site", "origin_forbidden", 403],
    ["Sec-Fetch-Mode", "navigate", "origin_forbidden", 403],
    ["Sec-Fetch-Dest", "document", "origin_forbidden", 403],
    ["Cookie", "wtc.session_token=alias", "invalid_request", 400],
    ["Cookie", "__Secure-wtc.session_token=x; __Secure-wtc.session_token=y", "invalid_request", 400],
    ["Cookie", `__Secure-wtc.session_token=${"x".repeat(8192)}`, "invalid_request", 400],
  ] as const)("cookie boundary rejects %s before body, budget and provider", async (name, value, reason, status) => {
    const f = await fixture("better-auth", undefined, undefined, true);
    const resolve = vi.spyOn(f.runtime, "resolveSession"), acquire = vi.spyOn(AuthenticationRequestBudget.prototype, "acquire"); let data = 0;
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") data++; }));
    const reply = await f.send("api", { slow: true, headers: { ...cookieHeaders, [name]: value } }).reply;
    expect(reply.body).toEqual(refusal(reason, status === 403 ? "forbidden" : "invalid_request", status, "none"));
    expect(data).toBe(0); expect(resolve).not.toHaveBeenCalled(); expect(acquire).not.toHaveBeenCalled();
  });

  it("requires Origin on cookie requests before body, budget and provider", async () => {
    const f = await fixture("better-auth", undefined, undefined, true);
    const resolve = vi.spyOn(f.runtime, "resolveSession"), acquire = vi.spyOn(AuthenticationRequestBudget.prototype, "acquire");
    let bodyReads = 0;
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
    const headers = Object.fromEntries(Object.entries(cookieHeaders).filter(([name]) => name !== "Origin"));
    const reply = await f.send("api", { slow: true, headers }).reply;
    assertCookieRequiredOrigin(reply);
    expect(reply.body).toEqual(refusal("origin_forbidden", "forbidden", 403, "none"));
    expect(bodyReads).toBe(0); expect(acquire).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled();
    expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  });

  it.each(["Host", "Origin", "Sec-Fetch-Site", "Sec-Fetch-Mode", "Sec-Fetch-Dest", "Content-Type"])("cookie boundary rejects duplicate %s", async name => {
    const f = await fixture("better-auth", undefined, undefined, true);
    const value = name === "Host" ? "controller.test" : name === "Origin" ? "https://controller.test" : name === "Content-Type" ? "application/json" : name === "Sec-Fetch-Site" ? "same-origin" : name === "Sec-Fetch-Mode" ? "cors" : "empty";
    const reply = await f.send("api", { headers: [...Object.entries(cookieHeaders).filter(([key]) => key !== name).flat(), name, value, name, value] }).reply;
    expect(reply.body.error.reason).toBe(name === "Host" ? "invalid_authority" : name === "Content-Type" ? "invalid_request" : "origin_forbidden");
    expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  });

  it("resolves only allowlisted provider headers, stages in-request, and preserves mixed-cookie refusal even for null resolution", async () => {
    const f = await fixture("better-auth", undefined, undefined, true);
    const headers = { ...cookieHeaders, "X-Forwarded-For": "evil", "X-Worktree-Control-Client-IP": "evil", Cookie: cookieHeaders.Cookie + "; unrelated=secret; __Secure-wtc.two_factor=challenge" };
    expect((await f.send("api", { headers }).reply).body).toMatchObject({ actor: { kind: "human", accountId: "human" } });
    const forwarded = f.provider.resolveRequest.mock.calls[0] as unknown as [Headers];
    expect([...forwarded[0].keys()].sort()).toEqual(["content-type", "cookie", "origin", "x-worktree-control-client-ip"]);
    expect(forwarded[0].get("cookie")).toBe(cookieHeaders.Cookie);
    expect(forwarded[0].get("x-worktree-control-client-ip")).toBe("127.0.0.1");
    f.provider.resolveRequest.mockImplementation(() => ({ result: Promise.resolve(null), settled: Promise.resolve() }));
    expect((await f.send("api", { headers: { ...cookieHeaders, Authorization: `Bearer ${f.agent}` } }).reply).body).toEqual(refusal("mixed_credentials"));
    const unknown = await f.send("api", { headers: cookieHeaders }).reply;
    expect(unknown.status).toBe(401); expect(unknown.body).toEqual(refusal("invalid_credential"));
  });

  it.each(["maintenance", "configChanged"] as const)("cookie %s refusal preserves provider and body fences", async change => {
    const f = await fixture("better-auth", undefined, undefined, true); f.state[change] = true;
    let bodyReads = 0;
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
    const reply = await f.send("api", { slow: true, headers: cookieHeaders }).reply;
    expect(bodyReads).toBe(0);
    expect(reply.body).toEqual(change === "maintenance" ? refusal("release_not_eligible", "unavailable", 503, "none") : refusal("provider_session_unavailable", "unavailable", 503, "retry"));
    expect(reply.status).toBe(503);
    expect(reply.headers["retry-after"]).toBe(change === "maintenance" ? undefined : "1");
    expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  });

  it.each(["not_loaded", "failed", "configuration"] as const)("cookie provider %s is unavailable before body or resolution, with late readiness on the same boundary", async change => {
    const f = await fixture("better-auth", undefined, undefined, true);
    if (change === "configuration") f.state.configChanged = true;
    else f.state.providerState = change;
    const resolve = vi.spyOn(f.runtime, "resolveSession");
    let bodyReads = 0;
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
    const reply = await f.send("api", { slow: true, headers: cookieHeaders }).reply;
    expect(reply.status).toBe(503);
    expect(reply.body).toEqual(refusal("provider_session_unavailable", "unavailable", 503, "retry"));
    expect(reply.headers["retry-after"]).toBe("1");
    expect(bodyReads).toBe(0); expect(resolve).not.toHaveBeenCalled(); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
    if (change === "not_loaded") {
      f.state.providerState = "ready";
      const ready = await f.send("api", { headers: cookieHeaders }).reply;
      expect(ready.status).toBe(200); expect(ready.body.actor).toMatchObject({ kind: "human", accountId: "human" });
      expect(f.provider.resolveRequest).toHaveBeenCalledTimes(1);
    }
  });

  it("cookie eligibility lost during pending resolution is unavailable at mint", async () => {
    const f = await fixture("better-auth", undefined, undefined, true), entered = pause(), release = pause();
    f.provider.resolveRequest.mockImplementation(() => {
      entered.done();
      return { result: release.promise.then(() => null), settled: release.promise };
    });
    const pending = f.send("api", { headers: cookieHeaders }); await entered.promise;
    try { f.state.configChanged = true; } finally { release.done(); }
    const reply = await pending.reply;
    expect(reply.status).toBe(503);
    expect(reply.body).toEqual(refusal("provider_session_unavailable", "unavailable", 503, "retry"));
    expect(reply.headers["retry-after"]).toBe("1"); expect(f.provider.resolveRequest).toHaveBeenCalledTimes(1);
  });

  it.each(["provider_failed", "provider_unavailable", "provider_disposed"] as const)("cookie resolution rejected by the provider with %s is unavailable, never an internal failure", async code => {
    const f = await fixture("better-auth", undefined, undefined, true);
    f.provider.resolveRequest.mockImplementation(() => ({ result: Promise.reject(new AuthenticationProviderError(code, "synthetic provider fault")), settled: Promise.resolve() }));
    const reply = await f.send("api", { headers: cookieHeaders }).reply;
    expect(reply.status).toBe(503);
    expect(reply.body).toEqual(refusal("provider_session_unavailable", "unavailable", 503, "retry"));
    expect(reply.headers["retry-after"]).toBe("1"); expect(f.provider.resolveRequest).toHaveBeenCalledTimes(1);
  });

  it.each(["invalid_credential", "success"] as const)("pre-body ineligibility never becomes a credential verdict when mint returns %s", async outcome => {
    const f = await fixture("better-auth", undefined, undefined, true);
    vi.spyOn(f.runtime, "providerSessionEligibility").mockReturnValueOnce("ineligible");
    if (outcome === "success") {
      // Controlled mint result: this branch must refuse even a returned context.
      const minted = await f.built.mint("api", { bearers: [], providerSession: { secret: "" }, legacySecret: false, browserHeaders: true }, f.session, {});
      expect(minted.ok).toBe(true);
      vi.spyOn(f.runtime, "mint").mockResolvedValueOnce(minted);
    }
    const mint = vi.spyOn(f.runtime, "mint"), resolve = vi.spyOn(f.runtime, "resolveSession"); let bodyReads = 0;
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
    const reply = await f.send("api", { slow: true, headers: cookieHeaders }).reply;
    expect(reply.status).toBe(503);
    expect(reply.body).toEqual(refusal("provider_session_unavailable", "unavailable", 503, "retry"));
    expect(reply.headers["retry-after"]).toBe("1"); expect(bodyReads).toBe(0); expect(resolve).not.toHaveBeenCalled();
    expect(f.provider.resolveRequest).not.toHaveBeenCalled();
    expect(mint).toHaveBeenCalledTimes(1);
    const minted = await mint.mock.results[0].value;
    expect(minted).toMatchObject(outcome === "success" ? { ok: true } : { ok: false, error: { reason: "invalid_credential" } });
  });

  it.each(["open", "token", "mixed"] as const)("ineligible cookie provider preserves the %s acceptance refusal", async mode => {
    const f = await fixture(mode === "mixed" ? "better-auth" : mode, undefined, undefined, true);
    f.state.providerState = "not_loaded";
    const headers = mode === "mixed" ? { ...cookieHeaders, Authorization: `Bearer ${f.agent}` } : cookieHeaders;
    const reply = await f.send("api", { slow: true, headers }).reply;
    expect(reply.status).toBe(401);
    expect(reply.body).toEqual(refusal(mode === "open" ? "credential_in_open_mode" : mode === "token" ? "credential_not_accepted_here" : "mixed_credentials"));
    expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  });

  it("retains initiating slots after disconnected public results until provider settled; drain joins that work", async () => {
    const f = await fixture("better-auth", undefined, undefined, true), release = pause(), entered = pause();
    let calls = 0;
    f.provider.resolveRequest.mockImplementation(() => { if (++calls === 12) entered.done(); return { result: Promise.resolve(null), settled: release.promise }; });
    const held = Array.from({ length: 12 }, () => f.send("api", { headers: cookieHeaders }));
    await entered.promise; await Promise.all(held.map(h => h.reply));
    try {
      expect((await f.send("api", { headers: cookieHeaders }).reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
      expect(f.runtime.requestBudget.active).toBe(12); expect(calls).toBe(12);
      let drained = false; const close = f.controller.close().then(() => { drained = true; });
      await new Promise<void>(r => setImmediate(r)); expect(drained).toBe(false);
      release.done(); await close; expect(f.runtime.requestBudget.active).toBe(0);
    } finally { release.done(); }
  });

  it("a cookie request that meets another one's provider work waits for it, before its body and its own provider work", async () => {
    const f = await fixture("better-auth", undefined, undefined, true), entered = pause(), release = pause(), waiting = pause();
    const wait = f.runtime.awaitProviderSessionEligibility;
    vi.spyOn(f.runtime, "awaitProviderSessionEligibility").mockImplementation(signal => { const answer = wait(signal); waiting.done(); return answer; });
    let reading = 0; f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") reading++; }));
    const borrow = f.store.authenticationProviderStorage().borrow(async () => { entered.done(); await release.promise; }); await entered.promise;
    try {
      const pending = f.send("api", { headers: cookieHeaders }); await waiting.promise;
      expect(reading).toBe(0); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
      release.done(); await borrow;
      const reply = await pending.reply;
      expect(reply.status).toBe(200); expect(reply.body.actor.kind).toBe("human"); expect(f.provider.resolveRequest).toHaveBeenCalledTimes(1);
    } finally { release.done(); await borrow; }
  });

  it("cookie admission contention that outlasts the bounded wait is retryable busy, never invalid credential", async () => {
    const f = await fixture("better-auth", undefined, undefined, true), entered = pause(), release = pause();
    const borrow = f.store.authenticationProviderStorage().borrow(async () => { entered.done(); await release.promise; }); await entered.promise;
    try {
      const reply = await f.send("api", { headers: cookieHeaders }).reply;
      expect(reply.body).toEqual(refusal("admission_refused", "busy", 503, "retry")); expect(reply.headers["retry-after"]).toBe("1");
      expect(f.provider.resolveRequest).not.toHaveBeenCalled();
    } finally { release.done(); await borrow; }
  });

  it.each(["maintenance", "configuration", "session", "grant", "deadline", "disconnect"])("cookie release recomputes after runner completion: %s", async change => {
    const f = await fixture("better-auth", undefined, undefined, true); if (!f.built.supported) throw new Error("supported fixture required");
    await f.store.admission.run(() => f.db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('human','reader','project','project-a',?)").run(iso(NOW)));
    const runner = f.built.runner, entered = pause(), release = pause(), real = runner.readRelease.bind(runner);
    vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
      if (operation.kind === "stream") throw new Error("read required");
      const prior = await runner.run(operation, context, raw); expect(prior.ok).toBe(true);
      entered.done(); await release.promise; return real(operation, context, raw, options);
    });
    const pending = f.send("api", { headers: cookieHeaders }); await entered.promise;
    if (change === "maintenance") f.state.maintenance = true;
    if (change === "configuration") f.state.configChanged = true;
    if (change === "session") f.world.store.sessions.delete(f.session.sessionId);
    if (change === "grant") await f.store.admission.run(() => f.db.prepare("DELETE FROM account_grants WHERE account_id='human'").run());
    if (change === "deadline") f.clock.offset = OPERATIONS_HTTP_LIMITS.deadlineMs + 1;
    if (change === "disconnect") { pending.call.destroy(); await new Promise<void>(r => setImmediate(r)); }
    release.done();
    if (change === "disconnect") await expect(pending.reply).rejects.toMatchObject({ code: "ECONNRESET" });
    else { const reply = await pending.reply; if (change === "grant") { expect(reply.status).toBe(200); expect(reply.body.projects).toEqual([]); } else { expect(reply.status).toBeGreaterThanOrEqual(400); expect(reply.body).not.toHaveProperty("actor"); } }
  });
});


describe("cookie conformance negative controls", () => {
  it("negative control: omitted origin guard fails cookie origin boundary with 200 versus 403", async () => {
    const f = await fixture("better-auth", undefined, undefined, true);
    // Deliberately erase the hostile origin before the mounted guard observes it.
    f.controller.server.prependOnceListener("request", req => { req.headers.origin = cookieHeaders.Origin; });
    const reply = await f.send("api", { headers: { ...cookieHeaders, Origin: "https://other.test" } }).reply;
    expect(reply.body.actor.kind).toBe("human");
    expectFailure(() => assertCookieOrigin(reply), "cookie origin boundary", 200, 403);
  });
  it("negative control: removing only required-Origin fails cookie required Origin boundary with 200 versus 403", async () => {
    const f = await fixture("better-auth", undefined, undefined, true);
    vi.spyOn(authenticationHttp, "authenticationRequestOrigin").mockImplementation(() => {});
    const headers = Object.fromEntries(Object.entries(cookieHeaders).filter(([name]) => name !== "Origin"));
    const reply = await f.send("api", { headers }).reply;
    expect(reply.body.actor.kind).toBe("human");
    expectFailure(() => assertCookieRequiredOrigin(reply), "cookie required Origin boundary", 200, 403);
  });
  it("negative control: early work settlement fails cookie capacity until settlement with 401 versus 503", async () => {
    const f = await fixture("better-auth", undefined, undefined, true), release = pause();
    const acquire = AuthenticationRequestBudget.prototype.acquire;
    vi.spyOn(AuthenticationRequestBudget.prototype, "acquire").mockImplementation(function (this: AuthenticationRequestBudget, kind) {
      const slot = acquire.call(this, kind);
      return slot && { responseFinished: slot.responseFinished, settle: (work: Promise<unknown>) => { void work.catch(() => undefined); return slot.settle(Promise.resolve()); } };
    });
    f.provider.resolveRequest.mockImplementation(() => ({ result: Promise.resolve(null), settled: release.promise }));
    try {
      for (let i = 0; i < 12; i++) expect((await f.send("api", { headers: cookieHeaders }).reply).status).toBe(401);
      const reply = await f.send("api", { headers: cookieHeaders }).reply;
      expectFailure(() => assertCookieCapacity(reply), "cookie capacity until settlement", 401, 503);
      expect(f.provider.resolveRequest).toHaveBeenCalledTimes(13);
    } finally { release.done(); }
  });
  it("negative control: premature buffered success fails cookie maintenance release with 200 versus 401", async () => {
    const f = await fixture("better-auth", undefined, undefined, true); if (!f.built.supported) throw new Error("supported fixture required");
    const runner = f.built.runner, entered = pause(), release = pause();
    vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
      if (operation.kind === "stream") throw new Error("read required");
      const prior = await runner.run(operation, context, raw); if (!prior.ok) throw new Error("successful control read required");
      entered.done(); await release.promise; options.commit(prior.value); return { status: "committed" };
    });
    const pending = f.send("api", { headers: cookieHeaders }); await entered.promise; f.state.maintenance = true; release.done();
    const reply = await pending.reply; expect(reply.body.actor.kind).toBe("human");
    expectFailure(() => assertCookieRelease(reply), "cookie maintenance release", 200, 401);
  });
});

describe("cookie cancellation ownership", () => {
  // Waits for the production request deadline while provider settlement is held.
  it("deadline aborts resolution and admission but retains real unsettled work and response drain", async () => {
    const f = await fixture("better-auth", undefined, undefined, true), release = pause();
    const cancelled = vi.fn();
    vi.spyOn(f.runtime, "resolveSession").mockImplementation((_headers, { signal } = {}) => ({
      result: new Promise((_resolve, reject) => signal!.addEventListener("abort", () => { cancelled(); reject(new Error("cancelled provider result")); }, { once: true })),
      settled: release.promise,
    }));
    try {
      const reply = await f.send("api", { headers: cookieHeaders }).reply;
      expect(reply.body).toEqual(refusal("request_timed_out", "unavailable", 503, "retry"));
      expect(reply.headers["retry-after"]).toBe("1"); expect(cancelled).toHaveBeenCalledOnce();
      expect(f.runtime.requestBudget.active).toBe(1);
    } finally { release.done(); }
  }, 15_000);
});

it("cookie disconnects abort twelve resolutions and retain all initiating slots until real work settles", async () => {
  const f = await fixture("better-auth", undefined, undefined, true), entered = pause(), aborted = pause(), release = pause();
  let calls = 0, cancellations = 0;
  vi.spyOn(f.runtime, "resolveSession").mockImplementation((_headers, { signal } = {}) => {
    if (++calls === 12) entered.done();
    const result = new Promise<null>((_resolve, reject) => signal!.addEventListener("abort", () => { if (++cancellations === 12) aborted.done(); reject(new Error("cancelled public result")); }, { once: true }));
    return { result, settled: release.promise };
  });
  const held = Array.from({ length: 12 }, () => f.send("api", { headers: cookieHeaders })); await entered.promise;
  try {
    for (const h of held) h.call.destroy(); await aborted.promise;
    for (const h of held) await expect(h.reply).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(f.runtime.requestBudget.active).toBe(12);
    const overflow = await f.send("api", { headers: cookieHeaders }).reply; assertCookieCapacity(overflow); expect(calls).toBe(12);
  } finally { release.done(); }
});

it.each([
  ['{"actor":{"kind":"installation"}}', "unexpected_input"],
  ['{"session":{"id":"spoof"}}', "unexpected_input"],
  ['{"x":1,"x":2}', "invalid_request"],
  ['[]', "invalid_request"],
  ['{"unterminated":', "invalid_request"],
])("cookie strict JSON and server-owned authority: %s", async (body, reason) => {
  const f = await fixture("better-auth", undefined, undefined, true);
  const reply = await f.send("api", { headers: cookieHeaders, body }).reply;
  expect(reply.body).toEqual(refusal(reason, "invalid_request", 400, "none")); expect(reply.body).not.toHaveProperty("actor");
  if (reason === "invalid_request") expect(f.provider.resolveRequest).not.toHaveBeenCalled();
});

it("cookie content type and byte ceiling refuse before provider work", async () => {
  const f = await fixture("better-auth", undefined, undefined, true);
  for (const type of ["text/plain", "application/json; charset=utf-8"]) expect((await f.send("api", { headers: { ...cookieHeaders, "Content-Type": type } }).reply).body.error.reason).toBe("invalid_request");
  const reply = await f.send("api", { headers: cookieHeaders, body: " ".repeat(65537) }).reply;
  expect(reply.body).toEqual(refusal("request_too_large", "payload_too_large", 413, "none")); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
});


it("cookie response completion retains the initiating slot after all provider work settled", async () => {
  const f = await fixture("better-auth", undefined, undefined, true), intercepted = pause();
  let finish!: () => void;
  f.controller.server.prependOnceListener("request", (_req, response) => {
    const end = response.end.bind(response);
    response.end = ((...args: Parameters<ServerResponse["end"]>) => { finish = () => { end(...args); }; intercepted.done(); return response; }) as ServerResponse["end"];
  });
  const pending = f.send("api", { headers: cookieHeaders }); await intercepted.promise;
  try {
    expect(f.runtime.requestBudget.active).toBe(1);
    expect(f.provider.resolveRequest).toHaveBeenCalledOnce();
    await f.provider.resolveRequest.mock.results[0].value.settled;
    expect(f.runtime.requestBudget.active).toBe(1);
  } finally { finish(); }
  expect((await pending.reply).status).toBe(200);
  await vi.waitFor(() => expect(f.runtime.requestBudget.active).toBe(0));
});

// The older worker transport suite uses plaintext loopback fixtures. This mount
// additionally exercises real TLS with a short-lived, locally generated certificate.
async function workerFixture(mode = "open", plain = false, fault?: "early_release", base?: Fixture) {
  const f = base ?? await fixture(mode);
  const key = join(f.root, "worker.key"), cert = join(f.root, "worker.crt");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore", timeout: 15_000 });
  const tls = { key: readFileSync(key), cert: readFileSync(cert) };
  const identity = new IdentityService(f.store), authenticate = vi.spyOn(identity, "authenticateBearer"), usage = vi.spyOn(f.store, "recordCredentialUsed");
  const poll = vi.fn(() => ({ version: 1, assignments: [], cancellations: [] })), report = vi.fn(() => ({ acceptedSequence: 1 }));
  const worker = createRemoteVerificationServer({ identity, controller: { poll, report } as unknown as RemoteVerificationController,
    admission: f.store.admission, ...(plain ? { allowLoopbackHttpFixture: true } : { tls }), operations: f.runtime });
  await new Promise<void>(r => worker.server.listen(0, "127.0.0.1", r));
  f.state.workerOpen = true;
  cleanups.push(() => { f.state.workerOpen = false; return worker.close(); });
  if (fault === "early_release") {
    // Deliberately broken owner: this replaces the worker request dispatcher
    // (peer/Origin routing and the closer's listener included) with one that
    // releases its slot on response close. It proves that the shared capacity
    // assertion detects early release; the production dispatcher is covered by
    // the positive test, not by this control.
    const adapter = createOperationsHttp({ runtime: f.runtime, listener: "worker", externallyOwned: true });
    worker.server.removeAllListeners("request"); let active = 0;
    worker.server.on("request", (req, res) => {
      if (active >= 32) { operationsFailure(res, { category: "busy", status: 503, reason: "listener_capacity", retry: "retry", effect: null }); return; }
      active++; res.once("close", () => { active--; }); void adapter.handle(req, res);
    });
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); });
  }
  const driver = createBoundaryDriver({ kind: "worker", server: worker.server, close: worker.close, ...(plain ? {} : { tls: { ca: tls.cert } }),
    legacyPath: "/remote-verification/v1/poll", acceptedCredentials: mode === "open" ? ["none"] : mode === "token" ? ["installation"] : mode === "better-auth" ? ["agent"] : [] });
  return { ...f, worker, driver, authenticate, usage, poll, report };
}

const workerGuard = (reply: Reply, reason: string) => {
  conform(`worker ${reason} boundary`, reply.status, 403);
  expect(reply.body).toEqual(refusal(reason, "forbidden", 403, "none"));
};

describe("body cancellation through mounted HTTP listeners", () => {
  async function target(listener: "api" | "worker") {
    if (listener === "worker") {
      const f = await workerFixture();
      return { driver: f.driver, stop: async () => { f.worker.stopOperations(); } };
    }
    const f = await fixture();
    return { driver: f.drivers.api, stop: () => f.controller.close() };
  }

  it.each(["api", "worker"] as const)("%s stop during a partial body returns the exact retryable cancellation", async listener => {
    const { driver, stop } = await target(listener);
    const received = pause();
    let end!: ReturnType<typeof vi.spyOn>;
    driver.server.prependOnceListener("request", (request, response) => {
      request.once("data", received.done); end = vi.spyOn(response, "end");
    });
    const pending = driver.send({ slow: true }); await received.promise;
    expect(pending.call.writableEnded).toBe(false);
    const closing = stop();
    const reply = await pending.reply;
    expect(reply.status).toBe(503); expect(reply.headers["retry-after"]).toBe("1");
    expect(reply.body).toEqual(refusal("request_cancelled", "unavailable", 503, "retry"));
    expect(end).toHaveBeenCalledOnce(); await closing;
  });

  it.each([
    ["api", "oversized"], ["api", "strict JSON"],
    ["worker", "oversized"], ["worker", "strict JSON"],
  ] as const)("%s preserves the examined %s refusal when stop also aborts the request", async (listener, kind) => {
    const { driver, stop } = await target(listener);
    let closing: Promise<void> | undefined;
    driver.server.prependOnceListener("request", request => {
      const cancel = () => { closing = stop(); };
      if (kind === "oversized") queueMicrotask(cancel);
      else request.once("end", () => queueMicrotask(cancel));
    });
    const oversized = kind === "oversized";
    const reply = await driver.send({ body: oversized ? JSON.stringify({ padding: "x".repeat(65536) }) : '{"x":1,"x":2}' }).reply;
    expect(reply.status).toBe(oversized ? 413 : 400);
    expect(reply.headers["retry-after"]).toBeUndefined();
    expect(reply.body).toEqual(oversized ? refusal("request_too_large", "payload_too_large", 413, "none") : refusal("invalid_request", "invalid_request", 400, "none"));
    await closing;
  });
});

describe("worker HTTPS boundary conformance", () => {
  it.each(["open", "token", "better-auth", "legacy"])("stored credential matrix in %s; protocol retains worker authentication", async mode => {
    const f = await workerFixture(mode);
    const rows = [
      [undefined, mode === "open" ? null : "credential_required"],
      [f.installation, mode === "token" ? null : mode === "open" ? "credential_in_open_mode" : "installation_token_in_account_mode"],
      [f.agent, mode === "better-auth" ? null : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here"],
      ...f.storedLegacy.map(row => [row.secret, mode === "better-auth" ? "invalid_credential" : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here"]),
      [f.unknownMachine, mode === "better-auth" ? "invalid_credential" : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here"],
      ["unknown", "unrecognized_credential"],
    ];
    for (const [secret, reason] of rows) {
      const reply = await f.driver.send({ headers: secret ? auth(secret) : undefined }).reply;
      if (mode !== "legacy" && reason === null) {
        expect(reply.status).toBe(200); expect(reply.body).toMatchObject({ mode, listener: "worker", actor: mode === "better-auth" ? { kind: "agent", accountId: "agent" } : { kind: "installation" } });
        expect(Object.keys(reply.body).sort()).toEqual(["actor", "freshLogin", "fullAuthority", "installationPermissions", "listener", "mode", "projects", "projectsTruncated"].sort());
        expect(reply.headers["cache-control"]).toBe("no-store");
      } else { expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal(mode === "legacy" ? "unknown_mode" : reason!)); }
    }
    const cookie = await f.driver.send({ slow: true, headers: { "Content-Type": "application/json", Cookie: "wtc.session=x" } }).reply;
    expect(cookie.status).toBe(401); expect(cookie.body).toEqual(refusal("provider_cookie_not_supported"));
    expect(f.authenticate).not.toHaveBeenCalled(); expect(f.usage).not.toHaveBeenCalled();
    expect(f.poll).not.toHaveBeenCalled(); expect(f.report).not.toHaveBeenCalled(); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
    await f.store.admission.run(() => {
      expect(f.store.getCredentialForAuthentication(f.credentialId)?.lastUsedAt).toBeNull();
      for (const row of f.storedLegacy) expect(f.store.getCredentialForAuthentication(row.secret.slice(4, 40))?.lastUsedAt).toBe(iso(NOW - 1000));
    });
    const headers = auth(f.storedLegacy[0].secret);
    expect((await f.driver.send({ path: f.driver.legacyPath, headers, body: '{"version":1,"workerId":"worker"}' }).reply).body).toEqual({ version: 1, assignments: [], cancellations: [] });
    expect((await f.driver.send({ path: "/remote-verification/v1/report", headers, body: JSON.stringify({ version: 1, workerId: "worker", report: { attemptId: "attempt", sequence: 1, phase: "running", localRunId: "run" } }) }).reply).body).toEqual({ version: 1, acceptedSequence: 1 });
    expect(f.authenticate).toHaveBeenCalledTimes(4); expect(f.poll).toHaveBeenCalledOnce(); expect(f.report).toHaveBeenCalledOnce(); expect(f.usage).toHaveBeenCalledTimes(4);
  });

  it.each(["open", "token", "better-auth"])("preserves mixed and duplicate credentials and refuses cookies before any work in %s", async mode => {
    const f = await workerFixture(mode), mint = vi.spyOn(f.runtime, "mint");
    for (const headers of [
      ["Host", "localhost", "Content-Type", "application/json", "Content-Length", "2", "Authorization", `Bearer ${f.installation}`, "Authorization", `Bearer ${f.installation}`],
      { ...auth(f.installation), "X-Worktree-Control-Token": f.installation },
      { ...auth(f.installation), "X-Worktree-Switcher-Token": f.installation },
    ]) { const reply = await f.driver.send({ headers }).reply; expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("mixed_credentials")); }
    mint.mockClear(); const admission = vi.spyOn(f.store.admission, "run"); let reads = 0;
    f.worker.server.prependListener("request", req => req.on("newListener", name => { if (name === "data") reads++; }));
    for (const mode of ["POST", "GET"]) { const reply = await f.driver.send({ method: mode, slow: true, headers: { ...auth(f.installation), Cookie: "wtc.session=x" } }).reply; expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("provider_cookie_not_supported")); }
    expect(reads).toBe(0); expect(mint).not.toHaveBeenCalled(); expect(admission).not.toHaveBeenCalled(); expect(f.runtime.requestBudget.active).toBe(0); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  });

  it("shares peer and Origin refusals with poll/report and keeps Fetch Metadata policy", async () => {
    const f = await workerFixture(), mint = vi.spyOn(f.runtime, "mint");
    for (const path of [route, f.driver.legacyPath, "/remote-verification/v1/report"]) {
      const reply = await f.driver.send({ path, headers: { "Content-Type": "application/json", Origin: "https://controller.test" } }).reply;
      if (path === route) workerGuard(reply, "origin_forbidden"); else expect(reply.body).toEqual({ error: "origin_forbidden" });
    }
    expect(mint).not.toHaveBeenCalled(); expect(f.authenticate).not.toHaveBeenCalled();
    expect((await f.driver.send({ headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" } }).reply).status).toBe(200);
    const plain = await workerFixture("open", true);
    plain.worker.server.prependListener("request", req => { Object.defineProperty(req.socket, "remoteAddress", { configurable: true, value: "192.0.2.1" }); });
    workerGuard(await plain.driver.send().reply, "loopback_fixture_only");
    expect((await plain.driver.send({ path: plain.driver.legacyPath }).reply).body).toEqual({ error: "loopback_fixture_only" }); expect(plain.authenticate).not.toHaveBeenCalled();
  });

  it("negative control: omitted Origin guard has the exact conformance failure", async () => {
    const f = await workerFixture();
    // One mutation: erase the hostile Origin before the shared guard sees it.
    f.worker.server.prependOnceListener("request", req => { delete req.headers.origin; });
    const reply = await f.driver.send({ headers: { "Content-Type": "application/json", Origin: "https://hostile.test" } }).reply;
    expectFailure(() => workerGuard(reply, "origin_forbidden"), "worker origin_forbidden boundary", 200, 403);
  });

  it("maintenance refusal shares the existing conformance assertion; provider configuration does not disable bearers", async () => {
    const f = await workerFixture(); assertMaintenance(await maintenanceObservation(f, f.driver));
    f.state.maintenance = false; f.state.configChanged = true;
    expect((await f.driver.send().reply).status).toBe(200); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  });

  it("raw aliases, methods, JSON and byte limits terminate before poll/report", async () => {
    const f = await workerFixture();
    for (const path of [route + "/", route + "?x=1", route.replace("session.", "session%2e"), "/api/operations/../session.describe", "/x/../api/operations/session.describe", "/api%2foperations/session.describe", "//api/operations/session.describe", "/mcp/operations"]) {
      for (const method of ["POST", "GET", "OPTIONS", "DELETE", "PATCH", "PUT", "HEAD", "TRACE"]) {
        const reply = await f.driver.send({ path, method }).reply; expect(reply.status).toBe(404);
        if (method !== "HEAD") expect(reply.body).toEqual(refusal("operation_not_found", "not_found", 404, "none"));
      }
    }
    for (const method of ["GET", "OPTIONS", "DELETE", "PATCH", "PUT", "HEAD", "TRACE"]) {
      const reply = await f.driver.send({ method }).reply; expect(reply.status).toBe(400);
      if (method !== "HEAD") expect(reply.body).toEqual(refusal("method_not_allowed", "invalid_request", 400, "none"));
      else expect(reply.body).toEqual({}); // HTTP HEAD has no body.
    }
    for (const body of ['{"x":1,"x":2}', '{} {}', '[]', 'null', '{"actor":"operator"}', '{"session":"spoof"}', '{"listener":"unix"}']) {
      expect((await f.driver.send({ body }).reply).body).toEqual(refusal(body.includes('"actor"') || body.includes('"session"') || body.includes('"listener"') ? "unexpected_input" : "invalid_request", "invalid_request", 400, "none"));
    }
    expect((await f.driver.send({ body: " ".repeat(65537) }).reply).body).toEqual(refusal("request_too_large", "payload_too_large", 413, "none"));
    expect((await f.driver.send({ headers: { "Content-Type": "text/plain" } }).reply).status).toBe(400);
    for (const header of ["Host", "Content-Type"]) {
      const reply = await f.driver.send({ headers: ["Content-Length", "2", "Content-Type", "application/json", header, "localhost", header, "localhost"] }).reply;
      expect(reply.status).toBe(400);
    }
    expect((await f.driver.send({ headers: { "Content-Type": "application/json", "X-Actor": "operator", "X-Session": "spoof", "X-Listener": "unix" } }).reply).body.actor.kind).toBe("installation");
    expect(f.authenticate).not.toHaveBeenCalled(); expect(f.poll).not.toHaveBeenCalled(); expect(f.report).not.toHaveBeenCalled();
  });

  it("Node CONNECT closes without dispatch; Upgrade uses the shared raw parser and legacy routing", async () => {
    const f = await workerFixture();
    const reply = await f.driver.wire(route, "GET", true); expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body)).toEqual(refusal("method_not_allowed", "invalid_request", 400, "none"));
    const legacy = await f.driver.wire(f.driver.legacyPath, "GET", true);
    expect(legacy).toEqual({ status: 405, body: JSON.stringify({ error: "method_not_allowed" }) });
    const socket = f.driver.connection();
    try {
      const bytes = await new Promise<string>((resolve, reject) => {
        const chunks: Buffer[] = [];
        socket.setTimeout(2000, () => { socket.destroy(); reject(new Error("CONNECT close timed out")); });
        socket.on("data", chunk => chunks.push(Buffer.from(chunk))); socket.on("error", reject);
        socket.on("close", () => resolve(Buffer.concat(chunks).toString()));
        socket.once("secureConnect", () => socket.write(`CONNECT ${route} HTTP/1.1\r\nHost: localhost\r\n\r\n`));
      });
      expect(bytes).toBe(""); expect(f.authenticate).not.toHaveBeenCalled(); expect(f.poll).not.toHaveBeenCalled(); expect(f.report).not.toHaveBeenCalled();
    } finally { socket.destroy(); }
  });

  it("real admission contention keeps its retryable public reason", async () => {
    const f = await workerFixture(), entered = pause(), release = pause();
    const borrowed = f.store.authenticationProviderStorage().borrow(async () => { entered.done(); await release.promise; }); await entered.promise;
    try { const reply = await f.driver.send().reply; expect(reply.body).toEqual(refusal("admission_refused", "busy", 503, "retry")); expect(reply.headers["retry-after"]).toBe("1"); expect(f.authenticate).not.toHaveBeenCalled(); }
    finally { release.done(); await borrowed; }
  });

  it("keeps production connection and request limits for both surfaces", async () => {
    const f = await workerFixture();
    expect(f.worker.server.maxConnections).toBe(32); expect(f.worker.server.requestTimeout).toBe(15000); expect(f.worker.server.headersTimeout).toBe(10000);
    const sockets = Array.from({ length: 32 }, () => f.driver.connection());
    try {
      await Promise.all(sockets.map(socket => new Promise<void>((resolve, reject) => { socket.once("secureConnect", resolve); socket.once("error", reject); })));
      await expect(f.driver.send().reply).rejects.toMatchObject({ code: "ECONNRESET" });
      await expect(f.driver.send({ path: f.driver.legacyPath }).reply).rejects.toMatchObject({ code: "ECONNRESET" });
    } finally { for (const socket of sockets) socket.destroy(); }
  });

  it("disconnect retains capacity until started work settles", async () => { const f = await workerFixture(); await disconnectedCapacity(f, f.driver, false); });
  it("negative control: early capacity release fails with 200 versus 503", async () => { const f = await workerFixture("open", false, "early_release"); await disconnectedCapacity(f, f.driver, true); });
  it("negative control: premature success fails the shared maintenance release assertion", async () => {
    const f = await workerFixture(); const reply = await bufferedRelease(f, f.driver, true);
    expectFailure(() => assertMaintenanceRelease(reply), "maintenance release status", 200, 401);
  });

  it.each(["maintenance", "credential", "grant", "deadline", "disconnect", "listener", "configuration"])("fresh release after runner completion rechecks %s", async change => {
    const f = await workerFixture("better-auth"); if (!f.built.supported) throw new Error("supported fixture"); await f.grant();
    const runner = f.built.runner, real = runner.readRelease.bind(runner), entered = pause(), release = pause();
    const commits: unknown[] = [], disconnected = pause();
    f.hooks.beforeMint = signal => signal?.addEventListener("abort", disconnected.done, { once: true });
    vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
      if (operation.kind === "stream") throw new Error("read required"); const prior = await runner.run(operation, context, raw); expect(prior.ok).toBe(true);
      entered.done(); await release.promise; return real(operation, context, raw, { ...options, commit(value) { commits.push(value); options.commit(value); } });
    });
    const pending = f.driver.send({ headers: auth(f.agent) }); await entered.promise;
    try {
      if (change === "maintenance") f.state.maintenance = true;
      if (change === "credential") await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.credentialId));
      if (change === "grant") await f.store.admission.run(() => f.db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run());
      if (change === "deadline") f.clock.offset = OPERATIONS_HTTP_LIMITS.deadlineMs + 1;
      if (change === "listener") f.state.workerOpen = false;
      if (change === "configuration") f.state.configChanged = true;
      if (change === "disconnect") { pending.call.destroy(); await disconnected.promise; }
    } finally { release.done(); }
    if (change === "disconnect") await expect(pending.reply).rejects.toMatchObject({ code: "ECONNRESET" });
    else {
      const reply = await pending.reply;
      if (change === "grant" || change === "configuration") { expect(reply.status).toBe(200); if (change === "grant") expect(reply.body.projects).toEqual([]); else expect(reply.body.projects).toHaveLength(1); }
      else { const reason = change === "credential" ? "credential_no_longer_valid" : change === "deadline" ? "release_timed_out" : "listener_closed";
        expect(reply.status).toBe(change === "deadline" ? 503 : 401); expect(reply.body).toEqual(refusal(reason, change === "deadline" ? "unavailable" : "unauthenticated", reply.status, change === "deadline" ? "retry" : "reauthenticate")); }
    }
    expect(commits).toHaveLength(change === "grant" || change === "configuration" ? 1 : 0);
  });

  // Waits for the production worker deadline with started work held.
  it("deadline cancels work held after mint, retains ownership, and shutdown joins work before SQLite and lock release", async () => {
    const f = await workerFixture(), entered = pause(), release = pause(), cancelled = pause();
    const lockPath = join(f.root, "controller.lock"), lock = acquireControllerLock(lockPath);
    cleanups.push(() => lock.release());
    f.hooks.beforeMint = signal => signal?.addEventListener("abort", cancelled.done, { once: true });
    f.hooks.afterMint = async () => { entered.done(); await release.promise; };
    const pending = f.driver.send(); await entered.promise;
    await cancelled.promise;
    const closed = vi.fn(), released = vi.fn(); let done = false;
    const shutdown = createControllerShutdown({ service: { closeAdmission() { f.state.stopping = true; }, async shutdown() { f.store.close(); closed(); } },
      stopping: f.worker.stopOperations, userSchedules: undefined, backups: { close() {} }, remoteVerification: f.worker, mcp: null,
      controller: f.controller, adminSocket: f.admin, controllerLock: { ...lock, release() { lock.release(); released(); } }, removeServiceAccess() {} });
    const draining = shutdown().then(() => { done = true; });
    await new Promise<void>(r => setImmediate(r)); expect(done).toBe(false); expect(closed).not.toHaveBeenCalled(); expect(released).not.toHaveBeenCalled(); expect(existsSync(lockPath)).toBe(true);
    await f.store.admission.run(() => expect(f.db.prepare("SELECT 1 AS present").get()).toEqual({ present: 1 }));
    release.done(); const reply = await pending.reply; expect(reply.status).toBeGreaterThanOrEqual(400); expect(reply.body).not.toHaveProperty("actor"); await draining; expect(released).toHaveBeenCalledOnce();
  }, 15_000);

  it("response completion retains capacity and the response ceiling commits one refusal", async () => {
    const f = await workerFixture(), reached = pause(); let finish!: () => void;
    f.worker.server.prependOnceListener("request", (_req, response) => {
      const end = response.end.bind(response);
      response.end = ((...args: Parameters<ServerResponse["end"]>) => { finish = () => { end(...args); }; reached.done(); return response; }) as ServerResponse["end"];
    });
    const pending = f.driver.send(); await reached.promise; let drained = false;
    const closing = f.worker.close().then(() => { drained = true; });
    await new Promise<void>(r => setImmediate(r)); expect(drained).toBe(false); finish(); await pending.reply; await closing;
    const oversized = await workerFixture(); if (!oversized.built.supported) throw new Error("supported fixture");
    vi.spyOn(oversized.built.runner, "readRelease").mockImplementation(async (_operation, _context, _raw, options) => {
      options.commit({ fixture: "x".repeat(OPERATIONS_HTTP_LIMITS.responseBytes) }); return { status: "committed" };
    });
    expect((await oversized.driver.send().reply).body).toEqual(refusal("response_too_large", "payload_too_large", 413, "none"));
  });

  it("without listener configuration no server or namespace is mounted", async () => {
    const f = await fixture();
    expect(createRemoteVerificationRuntime(null, {} as never)).toBeNull();
    // No operations option means no mount even when the protocol listener exists.
    const protocolOnly = createRemoteVerificationServer({ controller: {} as never, identity: new IdentityService(f.store), allowLoopbackHttpFixture: true });
    await new Promise<void>(r => protocolOnly.server.listen(0, "127.0.0.1", r)); cleanups.push(protocolOnly.close);
    const driver = createBoundaryDriver({ kind: "worker", server: protocolOnly.server, close: protocolOnly.close, legacyPath: "/remote-verification/v1/poll", acceptedCredentials: [] });
    expect((await driver.send().reply).body).toEqual({ error: "protocol_not_found" });
    const minted = f.built.supported ? await f.built.mint("worker", { bearers: [], providerSession: null, browserHeaders: false, legacySecret: false }, null, {}) : undefined;
    expect(minted).toMatchObject({ ok: false, error: { reason: "listener_closed" } });
  });
});

const mcpInitialize = { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "mounted-conformance", version: "1" } } };
const mcpNotification = { jsonrpc: "2.0", method: "notifications/initialized" };
const mcpList = { jsonrpc: "2.0", id: 7, method: "tools/list" };
const mcpCall = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "session_describe", arguments: {} } };
const mcpHeaders = (secret?: string) => ({ "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) });
const mcpError = (reply: Reply) => reply.body.error?.data ?? reply.body.error;
/** A coordination handle as `/mcp/operations` issues it; the first group is the session ID. */
const SESSION_SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
/** A refusal of a presented binding for a request with ID 7: a JSON-RPC error over HTTP 200 carrying the public error. */
const jsonRpcRefusal = (reason: string) => ({ jsonrpc: "2.0", id: 7, error: { code: -32000, message: reason, data: refusal(reason).error } });
/** The same refusal of an authenticated POST notification: an HTTP 409 operations envelope, exact reason, no retry, no effect. */
const notificationConflict = (reason: string) => refusal(reason, "conflict", 409, "none");

/**
 * `sessionLimits`: the legacy governor's own limits; the default keeps the
 * small 2/1 governor of the boundary cases, `{}` the production 64/32.
 */
async function mcpFixture(mode = "open", fault?: "early_release", base?: Fixture,
  setup: { sessionLimits?: Parameters<typeof createMcpControllerServer>[0]["sessionLimits"] } = {}) {
  const f = base ?? await fixture(mode);
  const identity = new IdentityService(f.store), authenticate = vi.spyOn(identity, "authenticateBearer"), usage = vi.spyOn(f.store, "recordCredentialUsed");
  const diagnostics: Record<string, unknown>[] = [];
  const mcpOptions = { service: { admission: f.store.admission, remoteVerificationEnabled: () => false } as unknown as ControlService,
    port: 0, accessToken: "synthetic-mcp-secret", authentication: f.oldAuthentication, identity, operations: f.runtime,
    onDiagnostic: (_message: string, details?: Record<string, unknown>) => { diagnostics.push({ message: _message, ...details }); },
    sessionLimits: setup.sessionLimits ?? { maxSessions: 2, maxSessionsPerCredential: 1 } };
  const mcp = createMcpControllerServer(mcpOptions);
  await new Promise<void>(r => mcp.server.listen(0, "127.0.0.1", r));
  mcpOptions.port = (mcp.server.address() as AddressInfo).port; f.state.mcpOpen = true;
  cleanups.push(() => { f.state.mcpOpen = false; return mcp.close(); });
  if (fault === "early_release") {
    // Replaces the complete MCP dispatcher (routing, shared Origin guard and
    // closer listener included) AND substitutes ownership around the real
    // adapter. Not a single mutation: recreating a stopped adapter per request
    // removes its aggregate owner; the broken outer owner releases on close.
    let active = 0; const owners: ReturnType<typeof createOperationsMcp>[] = [];
    mcp.server.removeAllListeners("request");
    mcp.server.on("request", (req, res) => {
      if (active >= 32) { operationsFailure(res, { category: "busy", status: 503, reason: "listener_capacity", retry: "retry", effect: null }); return; }
      active++; res.once("close", () => { active--; });
      const owner = createOperationsMcp({ runtime: f.runtime }); owners.push(owner); void owner.handle(req, res);
    });
    cleanups.push(async () => { owners.forEach(owner => owner.stop()); await Promise.all(owners.map(owner => owner.drain())); });
  }
  const driver = createBoundaryDriver({ kind: "mcp", server: mcp.server, close: mcp.close, legacyPath: "/mcp", acceptedCredentials: [] });
  const client = async (legacy = false, secret?: string) => {
    const client = new Client({ name: "mounted-conformance", version: "1" }); cleanups.push(() => client.close());
    try { await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${(mcp.server.address() as AddressInfo).port}${legacy ? "/mcp" : "/mcp/operations"}`), { requestInit: { headers: mcpHeaders(secret) } })); }
    catch (cause) { throw new Error(`MCP fixture diagnostics: ${JSON.stringify(diagnostics)}`, { cause }); }
    return client;
  };
  return { ...f, mcp, driver, identity, authenticate, usage, client, diagnostics };
}
type McpFixture = Awaited<ReturnType<typeof mcpFixture>>;

type SessionRow = { id: string; listener: string; accountId: string | null; credentialId: string | null; firstUsedAt: number | null; closedAt: number | null };
/** Every stored coordination session, read under core admission. */
const sessionRows = (f: Pick<Fixture, "store" | "db">) => f.store.admission.run(() => f.db.prepare(`SELECT id, listener, account_id AS accountId,
  credential_id AS credentialId, first_used_at AS firstUsedAt, closed_at AS closedAt FROM coordination_sessions ORDER BY created_at, id`).all() as SessionRow[]);
/** Live MCP bindings by owner (the account, or `installation`) at the runtime clock. */
const liveBindings = (f: Pick<Fixture, "store" | "db" | "clock">) => f.store.admission.run(() => Object.fromEntries((f.db.prepare(`SELECT account_id AS accountId, count(*) AS n
  FROM coordination_sessions WHERE listener='mcp' AND closed_at IS NULL AND expires_at > ? GROUP BY account_id ORDER BY account_id`)
  .all(Date.now() + f.clock.offset) as { accountId: string | null; n: number }[]).map(row => [row.accountId ?? "installation", row.n])));

/** A further active agent token: of a new agent account, or (`existing`) a second token of that account. */
async function agentToken(f: Pick<Fixture, "store">, accountId: string, existing = false): Promise<string> {
  const secret = token("wts");
  await f.store.admission.run(() => {
    if (!existing) f.store.savePrincipal({ id: accountId, kind: "agent", status: "active" }, "fixture");
    f.store.saveCredential({ id: secret.slice(4, 40), principalId: accountId, kind: "agent_token", label: "fixture", tokenPrefix: secret.slice(0, 40), verifierHash: hash(secret),
      status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
  });
  return secret;
}

/**
 * One initialize on either MCP endpoint. Legacy and new initializes share one
 * limiter (burst 8, 1/10 s per owner; 16, 1/5 s in all), read at the
 * operations runtime clock: `refill` advances that manual clock by 10 s first,
 * returning one attempt to every owner and two to the global bucket, so the
 * capacity bounds alone decide. Never while another request is in flight:
 * its deadline reads the same clock.
 */
const RATE_STEP_MS = 10_000;
function initializeOn(f: McpFixture, path: "/mcp" | "/mcp/operations", secret?: string, refill = true) {
  if (refill) f.clock.offset += RATE_STEP_MS;
  return f.driver.send({ path, headers: mcpHeaders(secret), body: JSON.stringify(mcpInitialize) }).reply;
}
/** A fresh `/mcp/operations` binding: the handle of a successful initialize and its session ID. */
async function openBinding(f: McpFixture, secret?: string, refill = true) {
  const reply = await initializeOn(f, "/mcp/operations", secret, refill);
  const handle = reply.headers["mcp-session-id"];
  // Never print a handle: the failure names the answer only.
  if (reply.status !== 200 || typeof handle !== "string" || !SESSION_SECRET.test(handle)) throw new Error(`initialize answered ${reply.status} without a handle: ${JSON.stringify(reply.body)}`);
  expect(reply.body).toMatchObject({ jsonrpc: "2.0", id: 7, result: { protocolVersion: expect.any(String) } });
  return { handle, sessionId: SESSION_SECRET.exec(handle)![1] };
}
/** A bound session_describe call: qualifying use of the presented binding. */
async function callWithBinding(f: McpFixture, handle: string, secret?: string) {
  const reply = await f.driver.send({ headers: { ...mcpHeaders(secret), "Mcp-Session-Id": handle }, body: JSON.stringify(mcpCall) }).reply;
  expect(reply.status).toBe(200); expect(reply.body.result.structuredContent.listener).toBe("mcp");
}
/** An opened binding in use: its 60-minute idle deadline outlasts every clock step of a case. */
async function usedBinding(f: McpFixture, secret?: string) {
  const opened = await openBinding(f, secret);
  await callWithBinding(f, opened.handle, secret);
  return opened;
}
/** A legacy `/mcp` session through the real initialize; its session ID. */
async function legacySession(f: McpFixture, secret?: string, refill = true): Promise<string> {
  const reply = await initializeOn(f, "/mcp", secret, refill);
  const id = reply.headers["mcp-session-id"];
  if (reply.status !== 200 || typeof id !== "string") throw new Error(`legacy initialize answered ${reply.status}: ${JSON.stringify(reply.body)}`);
  return id;
}
const legacyClose = (f: McpFixture, id: string, secret?: string) =>
  f.driver.send({ path: "/mcp", method: "DELETE", headers: { ...mcpHeaders(secret), "Mcp-Session-Id": id }, body: "" }).reply;
const bindingClose = (f: McpFixture, handle: string, secret?: string) =>
  f.driver.send({ method: "DELETE", headers: { ...mcpHeaders(secret), "Mcp-Session-Id": handle }, body: "" }).reply;
const legacyAdmitted = async (f: McpFixture) => (await f.mcp.diagnosticsSnapshot()).admission.admittedSessions;

type StoredSession = NonNullable<ReturnType<ReturnType<Fixture["store"]["coordinationSessions"]>["read"]>>;
/** A new, unused row with `row`'s binding (installation, policy, listener, actor and credential), created at `at`. */
const freshRow = (row: StoredSession, at: number): StoredSession => ({ ...row, id: randomUUID(), verifier: randomBytes(32).toString("hex"),
  createdAt: at, firstUsedAt: null, lastActivityAt: null, expiresAt: at + 120_000, closedAt: null, retainUntil: null });
/**
 * Bounded setup only: `count` more used bindings with the live `template`'s
 * binding, written by the real store port under core admission (its own
 * atomic bounds; no budget, limiter, SDK or socket). The shared budget counts
 * them as live rows, and its revocation reads their real credential.
 */
async function seedBindings(f: Pick<Fixture, "store" | "clock">, template: string, count: number) {
  await f.store.admission.run(() => {
    const port = f.store.coordinationSessions(), row = port.read(template);
    if (!row || row.closedAt !== null) throw new Error("seed template is not an open session");
    const at = Date.now() + f.clock.offset;
    for (let i = 0; i < count; i++) {
      const fresh = freshRow(row, at);
      port.create(fresh, at); port.use(fresh, at);
    }
  });
}
/** Whether the store's own bounds alone would admit another binding like `template`'s now. */
const storeAdmits = (f: Pick<Fixture, "store" | "clock">, template: string) => f.store.admission.run(() => {
  const port = f.store.coordinationSessions(), row = port.read(template);
  if (!row) throw new Error("capacity template is missing");
  const at = Date.now() + f.clock.offset;
  return port.capacity(freshRow(row, at), at);
});

/**
 * Wraps the fixture's mint without changing an answer: each presented lease
 * is recorded with its session and purpose, and `released` resolves once the
 * adapter gave it back (after the request's real settlement).
 */
function traceLeases(f: Fixture) {
  const real = f.runtime.mint;
  const leases: { sessionId: string | null; kind: string | undefined; released: Promise<void> }[] = [];
  vi.spyOn(f.runtime, "mint").mockImplementation(async (...args: Parameters<Fixture["runtime"]["mint"]>) => {
    const minted = await real(...args);
    if (!minted.ok || !minted.coordination) return minted;
    const lease = minted.coordination;
    let done!: () => void;
    const released = new Promise<void>(resolve => { done = resolve; });
    leases.push({ sessionId: lease.sessionId, kind: args[4]?.kind, released });
    return { ok: true as const, context: minted.context, coordination: Object.freeze({
      sessionId: lease.sessionId, generation: lease.generation, operatorBinding: lease.operatorBinding,
      activity: (signal?: AbortSignal) => lease.activity(signal),
      release: () => { lease.release(); done(); },
    }) };
  });
  return leases;
}

/** A legacy initialize the shared budget refused: 503 with its scope and retry guidance, nothing allocated. */
function expectLegacyRefused(reply: Reply, scope: "credential" | "global" | "rate") {
  expect(reply.status).toBe(503); expect(reply.headers["mcp-session-id"]).toBeUndefined();
  const retry = Number(reply.headers["retry-after"]);
  expect(reply.body.error.data).toEqual({ reason: scope === "rate" ? "rate-limited" : "admission-refused", scope, retryAfterSeconds: retry });
  if (scope === "rate") { expect(retry).toBeGreaterThanOrEqual(1); expect(retry).toBeLessThanOrEqual(10); } else expect(retry).toBe(60);
}
/** A `/mcp/operations` initialize the shared budget refused before the SDK: the HTTP envelope, no handle. */
function expectBindingRefused(reply: Reply, reason: "coordination_capacity" | "coordination_initialize_rate") {
  expect(reply.status).toBe(503); expect(reply.headers["mcp-session-id"]).toBeUndefined();
  expect(reply.body).toEqual(refusal(reason, "busy", 503, "retry"));
  const retry = Number(reply.headers["retry-after"]);
  if (reason === "coordination_initialize_rate") { expect(retry).toBeGreaterThanOrEqual(1); expect(retry).toBeLessThanOrEqual(10); } else expect(retry).toBe(60);
}
/**
 * Holds the first final release (the one with `expectedCanonical`) of a
 * bound call until `release`: accepted work whose qualifying use started.
 */
function holdFinalRelease(f: Fixture) {
  if (!f.built.supported) throw new Error("supported fixture");
  const runner = f.built.runner, real = runner.readRelease.bind(runner), entered = pause(), release = pause();
  let holding = true;
  vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
    if (holding && options.expectedCanonical !== undefined) { holding = false; entered.done(); await release.promise; }
    return real(operation, context, raw, options);
  });
  return { entered: entered.promise, release: release.done };
}

describe("MCP listener boundary conformance", () => {
  it.each(["open", "token", "better-auth", "legacy"])("stored matrix in %s on every method; unchanged legacy authentication", async mode => {
    const f = await mcpFixture(mode), mint = vi.spyOn(f.runtime, "mint");
    for (const message of [mcpInitialize, mcpNotification, mcpList, mcpCall]) {
      for (const row of ["none", "installation", "agent", "worker", "unknown-machine", "unknown", "header", "cookie"]) {
        const secret = row === "installation" ? f.installation : row === "agent" ? f.agent : row === "worker" ? f.storedLegacy[0].secret : row === "unknown-machine" ? f.unknownMachine : row === "unknown" ? "unrecognized" : undefined;
        const headers = { ...mcpHeaders(secret), ...(row === "header" ? { "X-Worktree-Control-Token": "synthetic-mcp-secret" } : {}), ...(row === "cookie" ? { Cookie: "wtc.session=x" } : {}) };
        const reply = await f.driver.send({ headers, body: JSON.stringify(message) }).reply;
        const accepted = mode === "open" && row === "none" || mode === "token" && row === "installation" || mode === "better-auth" && row === "agent";
        if (accepted) {
          expect(reply.status).toBe(message === mcpNotification ? 202 : 200);
          if (message === mcpCall) expect(reply.body.result.structuredContent).toMatchObject({ listener: "mcp", mode, actor: { kind: mode === "better-auth" ? "agent" : "installation" } });
          // D1c-2: only an accepted initialize opens a binding, delivered in Mcp-Session-Id; unbound requests carry none.
          if (message === mcpInitialize) expect(reply.headers["mcp-session-id"]).toMatch(SESSION_SECRET);
          else expect(reply.headers["mcp-session-id"]).toBeUndefined();
        } else {
          const reason = row === "cookie" ? "provider_cookie_not_supported" : mode === "legacy" ? "unknown_mode" : row === "header" ? "legacy_credential" : row === "unknown" ? "unrecognized_credential" : mode === "open" ? "credential_in_open_mode" : row === "none" ? "credential_required" : mode === "token" ? "credential_not_accepted_here" : row === "installation" ? "installation_token_in_account_mode" : "invalid_credential";
          expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal(reason)); expect(reply.headers["mcp-session-id"]).toBeUndefined();
        }
      }
    }
    expect(f.authenticate).not.toHaveBeenCalled(); expect(f.usage).not.toHaveBeenCalled();
    expect(f.oldAuthentication.authenticateInstallation).not.toHaveBeenCalled(); expect(f.oldAuthentication.anonymousInstallation).not.toHaveBeenCalled();
    expect(f.provider.resolveRequest).not.toHaveBeenCalled();
    await f.store.admission.run(() => {
      expect(f.store.getCredentialForAuthentication(f.credentialId)?.lastUsedAt).toBeNull();
      for (const row of f.storedLegacy) expect(f.store.getCredentialForAuthentication(row.secret.slice(4, 40))?.lastUsedAt).toBe(iso(NOW - 1000));
    });
    if (f.built.supported) {
      // Every MCP operation is a tool except exactly the three coordination operations, which initialize, ping and DELETE carry.
      const coordination = ["coordination.close", "coordination.open", "coordination.renew"], served = f.built.registry.idsOn("mcp");
      expect(served.filter(id => id.startsWith("coordination."))).toEqual(coordination);
      expect(OPERATIONS_MCP_TOOLS.map(tool => tool.operation)).toEqual(served.filter(id => !coordination.includes(id)));
      expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.name.startsWith("coordination") || tool.operation.startsWith("coordination."))).toEqual([]);
      // The registry's streams are the two waits, served on API, unix and MCP and on neither the worker nor an offline
      // context, and the event stream, served on the API alone. Its tool project_wait follows project_status in the catalogue and is offered to every caller (no M†).
      const registry = f.built.registry, tools = OPERATIONS_MCP_TOOLS.map(tool => tool.name), wait = OPERATIONS_MCP_TOOLS.find(tool => tool.name === "project_wait");
      expect(registry.ids().filter(id => registry.get(id)?.kind === "stream")).toEqual(["events.subscribe", "project.wait", "test_run.wait"]);
      expect(listenerKinds.filter(listener => registry.availableOn("events.subscribe", listener))).toEqual(["api"]);
      expect(listenerKinds.filter(listener => registry.availableOn("test_run.wait", listener))).toEqual(["api", "mcp", "unix"]);
      expect(listenerKinds.filter(listener => registry.availableOn("project.wait", listener))).toEqual(["api", "mcp", "unix"]);
      expect(tools.slice(tools.indexOf("project_status"), tools.indexOf("project_status") + 2)).toEqual(["project_status", "project_wait"]);
      expect(wait?.operation).toBe("project.wait"); expect(wait?.fullAuthorityOnly).toBeUndefined();
      // D3-2b and D3-2c, against the independent fixture: the Knowledge operations served on MCP and their tools.
      checkKnowledgeExpectations();
      expect(served.filter(id => id.startsWith("knowledge."))).toEqual(EXPECTED_KNOWLEDGE_IDS);
      expect(OPERATIONS_MCP_TOOLS.filter(tool => tool.operation.startsWith("knowledge.")).map(tool => tool.name)).toEqual(EXPECTED_KNOWLEDGE_TOOLS);
    }
    const calls = mint.mock.calls.length;
    const legacy = await f.client(true, mode === "legacy" ? "synthetic-mcp-secret" : mode === "token" ? f.installation : mode === "better-auth" ? f.agent : undefined);
    // Legacy authentication is unchanged: every mode's session initializes on /mcp and answers the still-live ping.
    expect(await legacy.ping()).toEqual({});
    // D3-3b: /mcp registers no Knowledge tool. The content tools, thread creation, the project reads (D3-2b), the five
    // attachment tools (D3-2c) and the last three project lifecycle tools (D3-3b) left it with no alias; their replacements
    // are the /mcp/operations tools above, project_status/project_list and the project and registration mutations.
    // D3-8a and D3-9: without remote verification no /mcp session has a tool or a resource. For the better-auth agent a
    // tool call is an unknown method, as its resources are; every other mode answers empty lists and unknown names.
    const legacyTools = mode === "better-auth" ? [] : (await legacy.listTools()).tools.map(tool => tool.name);
    if (mode === "better-auth") await expect(legacy.listTools()).rejects.toMatchObject({ code: -32601 });
    else expect(legacyTools).toEqual([]);
    const refusedOnLegacy = async (name: string, args: Record<string, unknown>) => {
      expect(legacyTools, name).not.toContain(name);
      if (mode === "better-auth") await expect(legacy.callTool({ name, arguments: args }), name).rejects.toMatchObject({ code: -32601 });
      else expect(await legacy.callTool({ name, arguments: args }), name).toMatchObject({ isError: true, content: [{ type: "text", text: `MCP error -32602: Tool ${name} not found` }] });
    };
    expect(RETIRED_LEGACY_KNOWLEDGE_OPERATIONS).toHaveLength(37);
    for (const name of RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.map(operation => `knowledge_${operation}`)) await refusedOnLegacy(name, { projectId: "project-a" });
    // D3-1e: the identity and project reads left /mcp in every mode, with no alias; their replacements live on /mcp/operations only.
    for (const name of ["get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees"]) await refusedOnLegacy(name, {});
    for (const name of ["wait_for_status_change", "get_test_queue", "run_test", "get_test_run", "get_test_run_status",
      "get_test_run_logs", "cancel_test_run", "get_test_run_summary", "list_test_runs", "compare_test_runs", "get_test_metrics",
      "get_runtime_logs", "get_project_storage", "get_server_capacity", "configure_godot_web", "get_web_export_status", "rebuild_web_export", "dev_vault"]) {
      await refusedOnLegacy(name, {});
    }
    const retiredUris = ["worktree-switcher://capacity", "worktree-switcher://tests/queue", "worktree-switcher://projects", "worktree-switcher://projects/project-a/status", "worktree-switcher://projects/project-a/worktrees"];
    if (mode === "better-auth") {
      // An agent principal registers no legacy resource at all.
      await expect(legacy.listResources()).rejects.toMatchObject({ code: -32601 });
      for (const uri of retiredUris) await expect(legacy.readResource({ uri })).rejects.toMatchObject({ code: -32601 });
    } else {
      expect((await legacy.listResources()).resources).toEqual([]);
      expect((await legacy.listResourceTemplates()).resourceTemplates).toEqual([]);
      for (const uri of retiredUris) await expect(legacy.readResource({ uri })).rejects.toMatchObject({ code: -32602, message: expect.stringContaining(`Resource ${uri} not found`) });
    }
    expect(mint).toHaveBeenCalledTimes(calls);
    if (mode === "token") {
      // A token-mode `wts_` agent credential is refused on /mcp/operations without any legacy verifier or usage write,
      // so a scoped agent that lost the legacy reads has no replacement there.
      for (const secret of [f.agent, f.unknownMachine]) {
        const reply = await f.driver.send({ headers: mcpHeaders(secret), body: JSON.stringify(mcpList) }).reply;
        expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("credential_not_accepted_here"));
      }
      expect(f.authenticate).not.toHaveBeenCalledWith(f.agent);
    }
  });

  it.each(["open", "token", "better-auth"])("%s SDK client keeps the initialize handle, presents it on every later request and closes it with DELETE", async mode => {
    const f = await mcpFixture(mode), mint = vi.spyOn(f.runtime, "mint");
    const client = await f.client(false, mode === "token" ? f.installation : mode === "better-auth" ? f.agent : undefined);
    const transport = client.transport as StreamableHTTPClientTransport, handle = transport.sessionId;
    expect(handle).toMatch(SESSION_SECRET);
    const sessionId = SESSION_SECRET.exec(handle!)![1];
    // M†: account, provider account, token, role and approval tools for the full-authority installation of open and token mode only.
    // D3-3b: the six project and registration mutations beside the project reads, none M†, for every caller.
    // D3-3c: project_wait right after project_status, likewise for every caller.
    const projectTools = ["project_archive", "project_create", "project_list", "project_restore", "project_status", "project_wait", "project_worktrees",
      "registration_attach", "registration_detach", "registration_move"];
    // D3-5: the three claim tools and five runtime tools for every caller; no forced release or stop on MCP.
    const claimTools = ["claim_acquire", "claim_release", "claim_renew"];
    const runtimeTools = ["runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch"];
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(mode === "better-auth"
      ? [...CAPACITY_TOOLS, ...claimTools, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_AGENT_TOOLS, ...PROFILE_TOOLS, ...projectTools, ...runtimeTools, ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_ACCOUNT_TOOLS]
      : ["account_create", "account_disable", "account_enroll", "account_get", "account_list", "account_recover", "account_token_issue", "account_token_revoke", "admin_role_grant", "admin_role_revoke",
      ...CAPACITY_TOOLS, ...claimTools, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, ...EXPECTED_KNOWLEDGE_TOOLS, ...PROFILE_TOOLS, ...projectTools, "role_grant", "role_list", "role_revoke", ...runtimeTools, ...RUNTIME_LOGS_TOOLS, "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS, ...USER_BACKUP_TOOLS, ...VAULT_TOOLS]);
    expect((await client.callTool({ name: "session_describe", arguments: {} })).structuredContent).toMatchObject({ listener: "mcp", mode });
    // The pinned SDK sent initialize unbound (an open), then the handle with notifications/initialized, the listing and the
    // call; its GET for a stream was answered 405 before any mint.
    const presentations = mint.mock.calls.map(call => call[4]);
    expect(presentations[0]).toEqual({ kind: "open" });
    expect(presentations.length).toBeGreaterThanOrEqual(4);
    expect(presentations.slice(1).every(presentation => presentation?.kind === "active" && presentation.secret === handle)).toBe(true);
    // The handle authenticated the call as qualifying use of the one stored binding.
    expect(await sessionRows(f)).toEqual([expect.objectContaining({ id: sessionId, listener: "mcp", firstUsedAt: expect.any(Number), closedAt: null })]);
    await transport.terminateSession();
    expect(transport.sessionId).toBeUndefined();
    expect(mint.mock.calls.at(-1)?.[4]).toEqual({ kind: "close", secret: handle });
    expect(await sessionRows(f)).toEqual([expect.objectContaining({ id: sessionId, closedAt: expect.any(Number) })]);
    // Without a handle the same client is unbound again.
    expect((await client.callTool({ name: "session_describe", arguments: {} })).structuredContent).toMatchObject({ listener: "mcp", mode });
    expect(mint.mock.calls.at(-1)).toHaveLength(4);
    expect(f.authenticate).not.toHaveBeenCalled(); expect(f.usage).not.toHaveBeenCalled();
  });

  it.each(["open", "token", "better-auth", "legacy"])("%s mixed and duplicate raw credentials, cookie preflight and no provider/budget work", async mode => {
    const f = await mcpFixture(mode), mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run"), budget = vi.spyOn(AuthenticationRequestBudget.prototype, "acquire");
    const carriers = [
      { headers: ["Authorization", `Bearer ${f.agent}`, "Authorization", `Bearer ${f.agent}`], reason: "mixed_credentials" },
      ...["X-Worktree-Control-Token", "X-Worktree-Switcher-Token", "x-WoRkTrEe-CoNtRoL-tOkEn", "x-WoRkTrEe-SwItChEr-ToKeN"].flatMap(name => [
        { headers: [name, ""], reason: "legacy_credential" },
        { headers: [name, f.installation, name, f.agent], reason: "mixed_credentials" },
        { headers: [name, f.installation, "Authorization", `Bearer ${f.agent}`], reason: "mixed_credentials" },
        { headers: ["Authorization", `Bearer ${f.agent}`, name, f.installation], reason: "mixed_credentials" },
      ]),
      { headers: ["X-Worktree-Control-Token", f.installation, "X-Worktree-Switcher-Token", f.agent], reason: "mixed_credentials" },
    ];
    for (const { headers, reason } of carriers) {
      const reply = await f.driver.send({ body: JSON.stringify(mcpCall), headers: ["Host", "localhost", "Content-Length", String(Buffer.byteLength(JSON.stringify(mcpCall))), "Content-Type", "application/json", "Accept", "application/json, text/event-stream", ...headers] }).reply;
      expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal(mode === "legacy" ? "unknown_mode" : reason));
    }
    mint.mockClear(); admission.mockClear();
    let reads = 0; f.mcp.server.prependListener("request", req => req.on("newListener", name => { if (name === "data") reads++; }));
    for (const method of ["POST", "DELETE"]) expect((await f.driver.send({ method, slow: true, path: "/mcp/operations/%2e", headers: { Cookie: "wtc.session=x" } }).reply).body).toEqual(refusal("provider_cookie_not_supported"));
    expect(reads).toBe(0); expect(mint).not.toHaveBeenCalled(); expect(admission).not.toHaveBeenCalled(); expect(budget).not.toHaveBeenCalled(); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  });

  it("shared Origin guard and independent canonical rule; Host grants no authority", async () => {
    const f = await mcpFixture(), port = (f.mcp.server.address() as AddressInfo).port;
    for (const path of ["/mcp", "/mcp/operations", "/mcp/operations/"]) for (const origin of ["http://attacker.invalid", `https://localhost:${port}`, `http://localhost:${port + 1}`]) {
      const reply = await f.driver.send({ path, headers: { ...mcpHeaders(), Origin: origin }, body: JSON.stringify(mcpInitialize) }).reply;
      expect(reply.status).toBe(403);
      expect(path === "/mcp" ? reply.body.error.message : reply.body.error.reason).toBe(path === "/mcp" ? "The request origin was rejected." : "origin_forbidden");
    }
    for (const origin of [undefined, `http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]) for (const path of ["/mcp", "/mcp/operations"]) {
      // Both initializes share one limiter (D1c-2): the runtime clock refills it, so only the origin rule decides here.
      f.clock.offset += 10_000;
      const reply = await f.driver.send({ path, headers: { ...mcpHeaders(), Host: "arbitrary.invalid", ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(mcpInitialize) }).reply;
      // Legacy reaches session admission (one retained session per credential).
      expect(path === "/mcp" ? [200, 503] : [200]).toContain(reply.status);
    }
    for (const origin of [`http://localhost:${port}/path`, `http://user@localhost:${port}`, `http://localhost:${port}?q=1`, `http://localhost:${port}#fragment`, ""]) {
      const reply = await f.driver.send({ headers: { ...mcpHeaders(), Origin: origin }, body: JSON.stringify(mcpInitialize) }).reply;
      expect(reply.body).toEqual(refusal("origin_forbidden", "forbidden", 403, "none"));
      const legacy = await f.driver.send({ path: "/mcp", headers: { ...mcpHeaders(), Origin: origin }, body: JSON.stringify(mcpInitialize) }).reply;
      expect(legacy.status).toBe(503); // shared guard allowed it; legacy session owner refused.
    }
  });

  it("negative control: omitted shared Origin guard fails exactly 404 versus 403", async () => {
    const f = await mcpFixture(), owner = createOperationsMcp({ runtime: f.runtime });
    // Replaces the complete production dispatcher and closer request hook with
    // direct adapter dispatch. Its own Origin check stays intact, but aliases
    // are refused before that check. This isolates the shared guard's outcome.
    f.mcp.server.removeAllListeners("request"); f.mcp.server.on("request", (req, res) => { void owner.handle(req, res); });
    cleanups.push(async () => { owner.stop(); await owner.drain(); });
    const reply = await f.driver.send({ path: "/mcp/operations/", headers: { ...mcpHeaders(), Origin: "http://attacker.invalid" } }).reply;
    expectFailure(() => conform("MCP shared Origin boundary", reply.status, 403), "MCP shared Origin boundary", 404, 403);
  });

  it("raw aliases, reserved HTTP namespace, methods and batches are terminal", async () => {
    const f = await mcpFixture(), legacy = f.authenticate;
    for (const path of ["/api/operations/session.describe", "/mcp/operations/", "/mcp/operations?x", "/mcp//operations", "/mcp/%6fperations", "/x/../mcp/operations", "/mcp/operations/%2e"]) for (const method of ["GET", "POST", "PUT", "DELETE", "OPTIONS", "HEAD"]) {
      const reply = await f.driver.send({ path, method }).reply; expect(reply.status).toBe(404);
      if (method !== "HEAD") expect(reply.body).toEqual(refusal("operation_not_found", "not_found", 404, "none"));
    }
    for (const method of ["GET", "PUT", "PATCH", "OPTIONS", "HEAD"]) {
      const reply = await f.driver.send({ method }).reply; expect(reply.status).toBe(405); expect(reply.headers.allow).toBe("POST, DELETE");
      if (method !== "HEAD") expect(reply.body.error.reason).toBe("method_not_allowed");
    }
    // DELETE is the close method (D1c-2): without a handle it closes nothing and is no method refusal.
    const deleted = await f.driver.send({ method: "DELETE" }).reply;
    expect(deleted.status).toBe(401); expect(deleted.body).toEqual(refusal("invalid_coordination_presentation")); expect(deleted.headers.allow).toBeUndefined();
    expect((await f.driver.send({ body: JSON.stringify([mcpCall]) }).reply).body.error.reason).toBe("invalid_request");
    expect(legacy).not.toHaveBeenCalled(); expect(f.oldAuthentication.anonymousInstallation).not.toHaveBeenCalled();
    const worker = await workerFixture("open", true);
    for (const driver of [f.drivers.api, f.drivers.unix, worker.driver]) for (const method of ["POST", "GET", "DELETE", "PUT", "HEAD", "OPTIONS"]) {
      const reply = await driver.send({ path: "/mcp/operations", method }).reply; expect(reply.status).toBe(404);
      if (method !== "HEAD") expect(reply.body.error.reason).toBe("operation_not_found");
    }
  });

  it("maintenance and pinned configuration reuse shared refusal and bearer eligibility", async () => {
    const f = await mcpFixture(); assertMaintenance(await maintenanceObservation(f, f.driver));
    f.state.maintenance = false; f.state.configChanged = true;
    expect((await f.driver.send().reply).body.result.structuredContent.actor.kind).toBe("installation");
  });

  it("real admission contention and aborted admission preserve exact reasons", async () => {
    const f = await mcpFixture(), entered = pause(), release = pause();
    const held = f.store.authenticationProviderStorage().borrow(async () => { entered.done(); await release.promise; }); await entered.promise;
    try {
      const reply = await f.driver.send().reply; expect(reply.status).toBe(503); expect(reply.body.error.reason).toBe("admission_refused"); expect(reply.headers["retry-after"]).toBe("1");
      const reached = pause(), cancelled = pause();
      f.hooks.beforeMint = signal => { signal?.addEventListener("abort", cancelled.done, { once: true }); reached.done(); };
      const pending = f.driver.send(); await reached.promise; pending.call.destroy(); await cancelled.promise;
      await expect(pending.reply).rejects.toMatchObject({ code: "ECONNRESET" });
    } finally { release.done(); await held; }
  });

  it("disconnect retains all 32 slots and cookies bypass saturation without work", async () => {
    const f = await mcpFixture(); await disconnectedCapacity(f, f.driver, false);
    expect(f.authenticate).not.toHaveBeenCalled();
  });
  it("negative control: early release admits request 33 while work remains pending", async () => {
    const f = await mcpFixture("open", "early_release"); await disconnectedCapacity(f, f.driver, true);
  });

  it.each(["maintenance", "credential", "grant", "deadline", "disconnect", "stop", "listener", "configuration"])("post-SDK-buffer release rechecks %s", async change => {
    const f = await mcpFixture("better-auth"); if (!f.built.supported) throw new Error("supported fixture"); await f.grant();
    const runner = f.built.runner, real = runner.readRelease.bind(runner), entered = pause(), release = pause(), disconnected = pause(); let writes = 0;
    f.hooks.beforeMint = signal => signal?.addEventListener("abort", disconnected.done, { once: true });
    vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
      if (options.expectedCanonical !== undefined) {
        entered.done(); await release.promise;
        return real(operation, context, raw, { ...options, commit(dto) { writes++; options.commit(dto); } });
      }
      return real(operation, context, raw, options);
    });
    const pending = f.driver.send({ headers: mcpHeaders(f.agent) }); await entered.promise;
    try {
      if (change === "maintenance") f.state.maintenance = true;
      if (change === "credential") await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.credentialId));
      if (change === "grant") await f.store.admission.run(() => f.db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run());
      if (change === "deadline") f.clock.offset = OPERATIONS_HTTP_LIMITS.deadlineMs + 1;
      if (change === "disconnect") { pending.call.destroy(); await disconnected.promise; }
      if (change === "stop") f.mcp.stopOperations();
      if (change === "listener") f.state.mcpOpen = false;
      if (change === "configuration") f.state.configChanged = true;
    } finally { release.done(); }
    if (change === "disconnect") await expect(pending.reply).rejects.toMatchObject({ code: "ECONNRESET" });
    else {
      const reply = await pending.reply;
      if (change === "configuration") expect(reply.body.result.structuredContent.actor.kind).toBe("agent");
      else {
        expect(reply.status).toBe(200); expect(reply.body).not.toHaveProperty("result");
        expect(mcpError(reply).reason).toBe(change === "maintenance" || change === "listener" ? "listener_closed" : change === "credential" ? "credential_no_longer_valid" : change === "grant" ? "release_payload_changed" : change === "deadline" ? "release_timed_out" : "request_cancelled");
      }
    }
    expect(writes).toBe(change === "configuration" ? 1 : 0);
  });

  it("negative control: premature SDK success fails exactly with stale result true versus false", async () => {
    const f = await mcpFixture(); if (!f.built.supported) throw new Error("supported fixture");
    const runner = f.built.runner, real = runner.readRelease.bind(runner), entered = pause(), release = pause();
    vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
      if (options.expectedCanonical !== undefined) {
        // Replace only the final release with a direct stale SDK-buffer commit.
        entered.done(); await release.promise; options.commit({}); return { status: "committed" };
      }
      return real(operation, context, raw, options);
    });
    const pending = f.driver.send(); await entered.promise; f.state.maintenance = true; release.done();
    const reply = await pending.reply; expect(reply.status).toBe(200);
    expectFailure(() => conform("MCP stale successful payload", !!reply.body.result, false), "MCP stale successful payload", true, false);
  });

  it.each(["policy", "shutdown", "policy then shutdown"])("%s close joins pending owners before SQLite/lock release; repeated cleanup", async kind => {
    const f = await mcpFixture(), entered = pause(), release = pause(), cancelled = pause();
    f.hooks.beforeMint = signal => signal?.addEventListener("abort", cancelled.done, { once: true });
    f.hooks.afterMint = async () => { entered.done(); await release.promise; };
    const lockPath = join(f.root, "mcp.lock"), lock = acquireControllerLock(lockPath); cleanups.push(() => lock.release());
    const pending = f.driver.send(); await entered.promise;
    const closed = vi.fn(), unlocked = vi.fn();
    const shutdown = createControllerShutdown({ service: { closeAdmission() { f.state.stopping = true; }, async shutdown() { closed(); f.store.close(); } },
      stopping: f.mcp.stopOperations, userSchedules: undefined, backups: { close() {} }, remoteVerification: null, mcp: f.mcp,
      controller: f.controller, adminSocket: f.admin, controllerLock: { ...lock, release() { unlocked(); lock.release(); } }, removeServiceAccess() {} });
    let done = false;
    const policy = kind !== "shutdown" ? f.mcp.closeSessions() : Promise.resolve();
    const drain = (kind === "policy" ? policy : Promise.all([policy, shutdown()])).then(() => { done = true; }); await cancelled.promise;
    try {
      await new Promise<void>(r => setImmediate(r)); expect(done).toBe(false); expect(closed).not.toHaveBeenCalled(); expect(unlocked).not.toHaveBeenCalled(); expect(existsSync(lockPath)).toBe(true);
      await f.store.admission.run(() => expect(f.db.prepare("SELECT 1 AS present").get()).toEqual({ present: 1 }));
      if (kind === "policy") expect((await f.driver.send().reply).body.error.reason).toBe("listener_capacity");
    } finally { release.done(); }
    expect((await pending.reply).body.error.reason).toBe("request_cancelled"); await drain;
    if (kind === "policy") {
      expect((await f.driver.send().reply).body.result.structuredContent.listener).toBe("mcp");
      await f.mcp.closeSessions(); await f.mcp.closeSessions();
    } else { expect(unlocked).toHaveBeenCalledOnce(); await shutdown(); }
    await f.mcp.close(); await f.mcp.close();
  });

  it("policy close recovers after drain independently of legacy failure and retries", async () => {
    const f = await mcpFixture(), entered = pause(), release = pause(), cancelled = pause(), legacyEntered = pause(), legacyRelease = pause();
    const { McpRuntime } = await import("@/server/transports/mcp/mcp-runtime");
    expect((await f.driver.send({ path: "/mcp", body: JSON.stringify(mcpInitialize) }).reply).status).toBe(200);
    const failure = new Error("synthetic legacy policy failure");
    const legacyClose = vi.spyOn(McpRuntime.prototype, "close").mockImplementationOnce(async reason => {
      expect(reason).toBe("authentication-policy"); legacyEntered.done(); await legacyRelease.promise; throw failure;
    });
    f.hooks.beforeMint = signal => signal?.addEventListener("abort", cancelled.done, { once: true });
    f.hooks.afterMint = async () => { entered.done(); await release.promise; };
    const pending = f.driver.send(); await entered.promise;
    const policy = f.mcp.closeSessions(), rejected = expect(policy).rejects.toBe(failure);
    expect(f.mcp.closeSessions()).toBe(policy);
    await Promise.all([cancelled.promise, legacyEntered.promise]);
    try {
      const during = await f.driver.send().reply;
      expect(during.status).toBe(503); expect(during.headers["retry-after"]).toBe("1");
      expect(during.body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
    } finally { release.done(); }
    try {
      expect((await pending.reply).body.error.reason).toBe("request_cancelled");
      // Policy close is still waiting for legacy, but the drained owner can be replaced.
      await expect.poll(async () => (await f.driver.send().reply).body.result?.structuredContent.listener).toBe("mcp");
      expect(f.mcp.closeSessions()).toBe(policy); expect(legacyClose).toHaveBeenCalledTimes(1);
    } finally { legacyRelease.done(); }
    await rejected;
    expect((await f.driver.send().reply).body.result.structuredContent.listener).toBe("mcp");
    await expect(f.mcp.closeSessions()).resolves.toBeUndefined();
    expect(legacyClose.mock.calls).toEqual([["authentication-policy"], ["authentication-policy"]]);
    expect((await f.driver.send().reply).body.result.structuredContent.listener).toBe("mcp");
  });

  it("policy close joins drain when legacy fails first before allowing a retry", async () => {
    const f = await mcpFixture(), entered = pause(), release = pause(), cancelled = pause();
    const { McpRuntime } = await import("@/server/transports/mcp/mcp-runtime");
    expect((await f.driver.send({ path: "/mcp", body: JSON.stringify(mcpInitialize) }).reply).status).toBe(200);
    const failure = new Error("synthetic early policy failure"), legacyClose = vi.spyOn(McpRuntime.prototype, "close").mockRejectedValueOnce(failure);
    f.hooks.beforeMint = signal => signal?.addEventListener("abort", cancelled.done, { once: true });
    f.hooks.afterMint = async () => { entered.done(); await release.promise; };
    const pending = f.driver.send(); await entered.promise;
    const policy = f.mcp.closeSessions(), rejected = expect(policy).rejects.toBe(failure); let settled = false;
    void policy.then(() => { settled = true; }, () => { settled = true; });
    await cancelled.promise;
    try {
      await new Promise<void>(r => setImmediate(r)); expect(settled).toBe(false);
      expect(f.mcp.closeSessions()).toBe(policy); expect(legacyClose).toHaveBeenCalledTimes(1);
      expect((await f.driver.send().reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
    } finally { release.done(); }
    await pending.reply; await rejected;
    expect((await f.driver.send().reply).body.result.structuredContent.listener).toBe("mcp");
    await f.mcp.closeSessions(); expect(legacyClose).toHaveBeenCalledTimes(2);
  });

  it.each(["runtime construction", "runtime close"])("legacy %s failure propagates without closing the listener; policy remains retryable", async fault => {
    const f = await fixture(), legacyModule = await import("@/server/transports/mcp/mcp-runtime"), failure = new Error(`synthetic ${fault} failure`);
    if (fault === "runtime construction") {
      vi.spyOn(legacyModule, "McpRuntime").mockImplementationOnce(class extends legacyModule.McpRuntime {
        constructor(...args: ConstructorParameters<typeof legacyModule.McpRuntime>) { super(...args); throw failure; }
      });
    }
    const mcp = createMcpControllerServer({ service: { admission: f.store.admission, remoteVerificationEnabled: () => false } as unknown as ControlService,
      port: 0, accessToken: "synthetic", authentication: f.oldAuthentication, operations: f.runtime });
    await new Promise<void>(r => mcp.server.listen(0, "127.0.0.1", r)); f.state.mcpOpen = true;
    // A failed legacy shutdown deliberately leaves the listener open. Dispose
    // this synthetic listener explicitly; the production closer must not do so.
    cleanups.push(async () => { f.state.mcpOpen = false; await new Promise<void>((resolve, reject) => mcp.server.close(error => error ? reject(error) : resolve())); });
    const driver = createBoundaryDriver({ kind: "mcp", server: mcp.server, close: mcp.close, legacyPath: "/mcp", acceptedCredentials: [] });
    expect((await driver.send({ path: "/mcp", body: JSON.stringify(mcpInitialize) }).reply).status).toBe(fault === "runtime construction" ? 500 : 200);
    const legacyClose = fault === "runtime close" ? vi.spyOn(legacyModule.McpRuntime.prototype, "close").mockRejectedValue(failure) : undefined;
    const firstPolicy = mcp.closeSessions(); await expect(firstPolicy).rejects.toBe(failure);
    expect((await driver.send().reply).body.result.structuredContent.listener).toBe("mcp");
    const secondPolicy = mcp.closeSessions(); expect(secondPolicy).not.toBe(firstPolicy); await expect(secondPolicy).rejects.toBe(failure);
    expect((await driver.send().reply).body.result.structuredContent.listener).toBe("mcp");
    const listenerClose = vi.spyOn(mcp.server, "close");
    const shutdown = mcp.close(); expect(mcp.close()).toBe(shutdown); await expect(shutdown).rejects.toBe(failure);
    expect(listenerClose).not.toHaveBeenCalled(); expect(mcp.server.listening).toBe(true);
    expect((await driver.send().reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
    expect(legacyClose?.mock.calls).toEqual(fault === "runtime close" ? [["authentication-policy"], ["authentication-policy"], []] : undefined);
    if (legacyClose) { legacyClose.mockRestore(); await mcp.closeSessions(); }
  });

  it("shutdown closes legacy runtime before listener and shares one completion", async () => {
    const f = await mcpFixture(), entered = pause(), release = pause(), { McpRuntime } = await import("@/server/transports/mcp/mcp-runtime");
    expect((await f.driver.send({ path: "/mcp", body: JSON.stringify(mcpInitialize) }).reply).status).toBe(200);
    const original = McpRuntime.prototype.close, listenerClose = vi.spyOn(f.mcp.server, "close");
    const legacyClose = vi.spyOn(McpRuntime.prototype, "close").mockImplementationOnce(async function (this: InstanceType<typeof McpRuntime>, reason) {
      expect(reason).toBeUndefined(); expect(f.mcp.server.listening).toBe(true); entered.done(); await release.promise;
      expect(f.mcp.server.listening).toBe(true); await original.call(this, reason);
    });
    const shutdown = f.mcp.close(); expect(f.mcp.close()).toBe(shutdown); await entered.promise;
    try {
      expect(listenerClose).not.toHaveBeenCalled();
      expect((await f.driver.send().reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
    } finally { release.done(); }
    await shutdown; expect(f.mcp.server.listening).toBe(false); expect(listenerClose).toHaveBeenCalledOnce();
    await f.mcp.close(); expect(legacyClose).toHaveBeenCalledOnce();
    const adapterModule = await import("@/server/transports/operations-mcp"), replacement = vi.spyOn(adapterModule, "createOperationsMcp");
    await expect(f.mcp.closeSessions()).resolves.toBeUndefined();
    expect(replacement).not.toHaveBeenCalled();
  });

  it.each(["stopOperations", "close"])("%s during policy close prevents owner replacement", async action => {
    const f = await mcpFixture(), policyEntered = pause(), policyRelease = pause(), shutdownRelease = pause(), { McpRuntime } = await import("@/server/transports/mcp/mcp-runtime");
    expect((await f.driver.send({ path: "/mcp", body: JSON.stringify(mcpInitialize) }).reply).status).toBe(200);
    const original = McpRuntime.prototype.close;
    vi.spyOn(McpRuntime.prototype, "close").mockImplementation(async function (this: InstanceType<typeof McpRuntime>, reason) {
      if (reason === "authentication-policy") { policyEntered.done(); await policyRelease.promise; }
      else await shutdownRelease.promise;
      await original.call(this, reason);
    });
    const policy = f.mcp.closeSessions(); await policyEntered.promise;
    const shutdown = action === "close" ? f.mcp.close() : (f.mcp.stopOperations(), Promise.resolve());
    try {
      policyRelease.done(); await policy;
      expect(f.mcp.server.listening).toBe(true);
      expect((await f.driver.send().reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
    } finally { policyRelease.done(); shutdownRelease.done(); }
    await shutdown;
    await expect(f.mcp.closeSessions()).resolves.toBeUndefined();
    if (action === "stopOperations") expect((await f.driver.send().reply).body).toEqual(refusal("listener_capacity", "busy", 503, "retry"));
  });

  it("forged, foreign and second-token handles never bind or fall back to unbound; credential failures keep 401", async () => {
    const f = await mcpFixture("better-auth"), other = await agentToken(f, "other"), second = await agentToken(f, "agent", true);
    const own = await openBinding(f, f.agent, false);
    // Well-formed, but naming no stored session.
    const unknown = `wcs_${randomUUID()}_${randomBytes(32).toString("hex")}`;
    const send = (secret: string | undefined, handle: string, message: object = mcpCall) =>
      f.driver.send({ headers: { ...mcpHeaders(secret), "Mcp-Session-Id": handle, "Last-Event-ID": "forged" }, body: JSON.stringify(message) }).reply;
    // Concurrent distinct principals with identical request IDs and the same malformed handle: each refused alone, never unbound.
    const replies = await Promise.all([f.agent, other].map(secret => send(secret, "forged")));
    for (const reply of replies) {
      expect(reply.status).toBe(200); expect(reply.body).toEqual(jsonRpcRefusal("invalid_coordination_presentation"));
      expect(reply.headers["mcp-session-id"]).toBeUndefined();
    }
    // An unknown session, another account's session, and the same account's session under its second token.
    for (const [secret, handle] of [[f.agent, unknown], [other, own.handle], [second, own.handle]] as const) {
      const reply = await send(secret, handle);
      expect(reply.status).toBe(200); expect(reply.body).toEqual(jsonRpcRefusal("invalid_coordination_session"));
      expect(reply.headers["mcp-session-id"]).toBeUndefined();
    }
    // Without a request ID the verified caller's refusal is an HTTP 409 conflict: no 401 reauthorization, no 404 resend.
    expect(await send(other, own.handle, mcpNotification)).toMatchObject({ status: 409, body: notificationConflict("invalid_coordination_session") });
    expect(await send(f.agent, unknown, mcpNotification)).toMatchObject({ status: 409, body: notificationConflict("invalid_coordination_session") });
    // A credential failure beside a well-formed handle keeps its authentication answer and status.
    for (const [secret, reason] of [[undefined, "credential_required"], ["unrecognized", "unrecognized_credential"], [f.installation, "installation_token_in_account_mode"]] as const) {
      const reply = await send(secret, own.handle);
      expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal(reason));
      // A notification is no exception: a missing or wrong credential is never answered as a binding conflict.
      expect(await send(secret, own.handle, mcpNotification)).toMatchObject({ status: 401, body: refusal(reason) });
    }
    // Nothing above touched the binding: its own caller presents it, and only that use is recorded.
    expect((await sessionRows(f))).toEqual([expect.objectContaining({ id: own.sessionId, accountId: "agent", firstUsedAt: null, closedAt: null })]);
    expect((await send(f.agent, own.handle)).body.result.structuredContent.actor.accountId).toBe("agent");
    expect((await sessionRows(f))).toEqual([expect.objectContaining({ id: own.sessionId, accountId: "agent", firstUsedAt: expect.any(Number), closedAt: null })]);
    // Positive isolation: concurrent distinct principals with identical RPC IDs, each presenting its own handle, are
    // each answered bound as their own actor, with no handle echoed and only their own session used.
    const theirs = await openBinding(f, other);
    const bound = await Promise.all(([[f.agent, own.handle], [other, theirs.handle]] as const).map(([secret, handle]) => send(secret, handle)));
    expect(bound.map(reply => reply.status)).toEqual([200, 200]);
    expect(bound.map(reply => reply.body.id)).toEqual([7, 7]);
    expect(bound.map(reply => reply.body.result.structuredContent.listener)).toEqual(["mcp", "mcp"]);
    expect(bound.map(reply => reply.body.result.structuredContent.actor.accountId)).toEqual(["agent", "other"]);
    expect(bound.every(reply => reply.headers["mcp-session-id"] === undefined)).toBe(true);
    expect((await sessionRows(f)).map(row => [row.id, row.accountId, row.firstUsedAt === null, row.closedAt]).sort()).toEqual([
      [own.sessionId, "agent", false, null], [theirs.sessionId, "other", false, null]].sort());
  });

  it("a malformed handle answers the credential's own 401 first and a JSON-RPC refusal only to a verified caller, with no SDK, handle, budget or row", async () => {
    const f = await mcpFixture("better-auth"), revokedToken = await agentToken(f, "revoked-agent");
    await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(revokedToken.slice(4, 40)));
    const mint = vi.spyOn(f.runtime, "mint"), connect = vi.spyOn(McpSdkServer.prototype, "connect");
    const ticket = vi.spyOn(CoordinationBudget.prototype, "request"), sessions = vi.spyOn(f.store, "coordinationSessions");
    // Each passes the header grammar but not the presentation grammar; the last is the caller's own bearer as a handle.
    const handles = ["forged", `wcs_${randomUUID()}_short`, f.agent];
    // Missing, malformed, revoked, shaped with the stored ID but a wrong secret, shaped and unknown, and refused by acceptance.
    const credentials = [[undefined, "credential_required"], ["unrecognized", "unrecognized_credential"], [revokedToken, "invalid_credential"],
      [token("wts", f.credentialId), "invalid_credential"], [f.unknownMachine, "invalid_credential"], [f.installation, "installation_token_in_account_mode"]] as const;
    const send = (secret: string | undefined, handle: string, method: "POST" | "DELETE", message: object | undefined) =>
      f.driver.send({ method, headers: { ...mcpHeaders(secret), "Mcp-Session-Id": handle }, body: message === undefined ? "" : JSON.stringify(message) }).reply;
    for (const handle of handles) {
      for (const [secret, reason] of credentials) {
        for (const [method, message] of [["POST", mcpCall], ["POST", mcpNotification], ["DELETE", undefined]] as const) {
          const reply = await send(secret, handle, method, message);
          expect(reply.status, `${method} ${reason}`).toBe(401); expect(reply.body, `${method} ${reason}`).toEqual(refusal(reason));
          expect(reply.headers["mcp-session-id"]).toBeUndefined();
        }
      }
      // The verified caller learns of the presentation: with a valid RPC ID over HTTP 200, without one as an HTTP 409
      // conflict; DELETE keeps the HTTP envelope at its own status.
      const call = await send(f.agent, handle, "POST", mcpCall);
      expect(call.status).toBe(200); expect(call.body).toEqual(jsonRpcRefusal("invalid_coordination_presentation"));
      expect(call.headers["mcp-session-id"]).toBeUndefined();
      expect(await send(f.agent, handle, "POST", mcpNotification)).toMatchObject({ status: 409, body: notificationConflict("invalid_coordination_presentation") });
      expect(await send(f.agent, handle, "DELETE", undefined)).toMatchObject({ status: 401, body: refusal("invalid_coordination_presentation") });
    }
    // Every refusal above reached mint once with its presentation, and nothing past it: no SDK pair, no ticket, no session port.
    expect(mint).toHaveBeenCalledTimes(handles.length * (credentials.length + 1) * 3);
    expect(new Set(mint.mock.calls.map(args => args[4]?.kind))).toEqual(new Set(["active", "close"]));
    expect(connect).not.toHaveBeenCalled(); expect(ticket).not.toHaveBeenCalled(); expect(sessions).not.toHaveBeenCalled();
    expect(await sessionRows(f)).toEqual([]);
    expect(f.authenticate).not.toHaveBeenCalled(); expect(f.usage).not.toHaveBeenCalled();
    await f.store.admission.run(() => expect(f.store.getCredentialForAuthentication(f.credentialId)?.lastUsedAt).toBeNull());
    // Header-level faults stay before the body and mint whatever the credential: the presentation refusal, never a credential one.
    mint.mockClear();
    const body = JSON.stringify(mcpCall);
    for (const fault of [["Mcp-Session-Id", "forged", "Mcp-Session-Id", "forged"], ["Mcp-Session-Id", "a b"], ["Mcp-Session-Id", "x".repeat(257)], ["Coordination-Session", "forged"]]) {
      for (const [secret] of credentials) {
        const headers = ["Host", "localhost", "Content-Type", "application/json", "Accept", "application/json, text/event-stream", "Content-Length", String(Buffer.byteLength(body)),
          ...(secret ? ["Authorization", `Bearer ${secret}`] : []), ...fault];
        const reply = await f.driver.send({ headers, body }).reply;
        expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("invalid_coordination_presentation"));
      }
    }
    for (const [secret] of credentials) {
      const initialize = await f.driver.send({ headers: { ...mcpHeaders(secret), "Mcp-Session-Id": "forged" }, body: JSON.stringify(mcpInitialize) }).reply;
      expect(initialize.status).toBe(401); expect(initialize.body).toEqual(refusal("invalid_coordination_presentation"));
    }
    expect(mint).not.toHaveBeenCalled(); expect(connect).not.toHaveBeenCalled(); expect(sessions).not.toHaveBeenCalled();
    // A well-formed handle still takes the single presented mint: the caller's real binding answers, its use recorded once.
    const own = await openBinding(f, f.agent, false);
    mint.mockClear();
    await callWithBinding(f, own.handle, f.agent);
    expect(mint.mock.calls.map(args => args[4])).toEqual([{ kind: "active", secret: own.handle }]);
    expect(await sessionRows(f)).toEqual([expect.objectContaining({ id: own.sessionId, firstUsedAt: expect.any(Number), closedAt: null })]);
  });

  it.each([["open", "credential_in_open_mode"], ["token", "credential_required"]] as const)("%s mode checks the credential before a malformed handle too", async (mode, reason) => {
    const f = await mcpFixture(mode), connect = vi.spyOn(McpSdkServer.prototype, "connect");
    // The bearer each mode refuses, then the one it accepts (open mode accepts none).
    const refusedSecret = mode === "open" ? f.agent : undefined, accepted = mode === "token" ? f.installation : undefined;
    const send = (secret: string | undefined) => f.driver.send({ headers: { ...mcpHeaders(secret), "Mcp-Session-Id": "forged" }, body: JSON.stringify(mcpCall) }).reply;
    expect(await send(refusedSecret)).toMatchObject({ status: 401, body: refusal(reason) });
    expect(await send("unrecognized")).toMatchObject({ status: 401, body: refusal("unrecognized_credential") });
    const verified = await send(accepted);
    expect(verified.status).toBe(200); expect(verified.body).toEqual(jsonRpcRefusal("invalid_coordination_presentation"));
    expect(connect).not.toHaveBeenCalled(); expect(await sessionRows(f)).toEqual([]);
  });

  it("refuses repeated, malformed and cross-surface handles before the body or mint, and an initialize that carries a handle before mint", async () => {
    const f = await mcpFixture(), mint = vi.spyOn(f.runtime, "mint");
    let reads = 0; f.mcp.server.prependListener("request", req => req.on("newListener", name => { if (name === "data") reads++; }));
    const valid = `wcs_${randomUUID()}_${randomBytes(32).toString("hex")}`;
    const faults = [
      ["Mcp-Session-Id", valid, "Mcp-Session-Id", valid],
      ["Mcp-Session-Id", valid, "mcp-session-id", `wcs_${randomUUID()}_${randomBytes(32).toString("hex")}`],
      ["Mcp-Session-Id", ""],
      ["Mcp-Session-Id", "a b"],
      ["Mcp-Session-Id", "x".repeat(257)],
      ["Coordination-Session", valid],
      ["Mcp-Session-Id", valid, "Coordination-Session", valid],
      ["Mcp-Session-Id", valid, "Coordination-Operator", "operator"],
    ];
    // A notification body too: a header-level fault precedes the body, so it is never a binding conflict.
    for (const fault of faults) for (const [method, message] of [["POST", mcpCall], ["POST", mcpNotification], ["DELETE", undefined]] as const) {
      const body = message === undefined ? "" : JSON.stringify(message);
      const headers = ["Host", "localhost", "Content-Type", "application/json", "Accept", "application/json, text/event-stream", "Content-Length", String(Buffer.byteLength(body)), ...fault];
      const reply = await f.driver.send({ method, headers, body }).reply;
      expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("invalid_coordination_presentation"));
      expect(reply.headers["mcp-session-id"]).toBeUndefined();
    }
    expect(reads).toBe(0); expect(mint).not.toHaveBeenCalled();
    // An initialize starts an independent binding: a supplied handle is invalid, never resumed or ignored.
    const initialize = await f.driver.send({ headers: { ...mcpHeaders(), "Mcp-Session-Id": valid }, body: JSON.stringify(mcpInitialize) }).reply;
    expect(initialize.status).toBe(401); expect(initialize.body).toEqual(refusal("invalid_coordination_presentation"));
    expect(initialize.headers["mcp-session-id"]).toBeUndefined();
    expect(mint).not.toHaveBeenCalled(); expect(await sessionRows(f)).toEqual([]);
  });

  it("DELETE closes only the caller's presented binding with an empty 200, repeatably; the closed handle binds nothing", async () => {
    const f = await mcpFixture("better-auth"), other = await agentToken(f, "other"), mint = vi.spyOn(f.runtime, "mint");
    const { handle, sessionId } = await openBinding(f, f.agent, false);
    // A DELETE body needs its own framing: Node's client sends a DELETE unchunked, so without Content-Length the server reads no body.
    const remove = (secret: string | undefined, extra: Record<string, string> = { "Mcp-Session-Id": handle }, body = "") =>
      f.driver.send({ method: "DELETE", headers: { ...mcpHeaders(secret), ...extra, ...(body ? { "Content-Length": String(Buffer.byteLength(body)) } : {}) }, body }).reply;
    const stored = async () => (await sessionRows(f)).find(row => row.id === sessionId);
    // Refusals close nothing: no handle, a body, another account, an unknown credential.
    expect(await remove(f.agent, {})).toMatchObject({ status: 401, body: refusal("invalid_coordination_presentation") });
    const beforeBody = mint.mock.calls.length;
    const withBody = await remove(f.agent, undefined, "{}");
    expect(withBody.status).toBe(413); expect(withBody.body.error.reason).toBe("request_too_large");
    expect(mint).toHaveBeenCalledTimes(beforeBody); expect((await stored())?.closedAt).toBeNull();
    expect(await remove(other)).toMatchObject({ status: 401, body: refusal("invalid_coordination_session") });
    expect(await remove("unrecognized")).toMatchObject({ status: 401, body: refusal("unrecognized_credential") });
    expect((await stored())?.closedAt).toBeNull();
    // GET and every other method answer 405 with the handle too, before any mint.
    const minted = mint.mock.calls.length;
    for (const method of ["GET", "PUT", "PATCH", "OPTIONS", "HEAD"]) {
      const reply = await f.driver.send({ method, headers: { ...mcpHeaders(f.agent), "Mcp-Session-Id": handle }, body: "" }).reply;
      expect(reply.status).toBe(405); expect(reply.headers.allow).toBe("POST, DELETE");
    }
    expect(mint).toHaveBeenCalledTimes(minted);
    // The caller's close is an empty 200; a repeat answers the same from the retained receipt and changes nothing.
    const closed = await remove(f.agent);
    expect(closed.status).toBe(200); expect(closed.body).toEqual({}); expect(closed.headers["content-length"]).toBe("0");
    expect(closed.headers["cache-control"]).toBe("no-store"); expect(closed.headers["content-type"]).toBeUndefined();
    const closedAt = (await stored())?.closedAt;
    expect(closedAt).toEqual(expect.any(Number));
    const repeated = await remove(f.agent);
    expect(repeated.status).toBe(200); expect(repeated.body).toEqual({}); expect(repeated.headers["content-length"]).toBe("0");
    expect((await stored())?.closedAt).toBe(closedAt);
    expect(mint.mock.calls.slice(minted).map(call => call[4])).toEqual([{ kind: "close", secret: handle }, { kind: "close", secret: handle }]);
    // The closed handle binds nothing and never falls back to an unbound answer.
    const bound = (message: object) => f.driver.send({ headers: { ...mcpHeaders(f.agent), "Mcp-Session-Id": handle }, body: JSON.stringify(message) }).reply;
    const call = await bound(mcpCall);
    expect(call.status).toBe(200); expect(call.body).toEqual(jsonRpcRefusal("coordination_session_not_live"));
    expect(await bound(mcpNotification)).toMatchObject({ status: 409, body: notificationConflict("coordination_session_not_live") });
    // Without a handle the caller is unbound as before.
    expect((await f.driver.send({ headers: mcpHeaders(f.agent), body: JSON.stringify(mcpCall) }).reply).body.result.structuredContent.actor.accountId).toBe("agent");
  });

  it("legacy session capacity is independent; Node connection/request defaults cover both surfaces", async () => {
    const f = await mcpFixture();
    const client = await f.client(true); expect((await client.listTools()).tools).toEqual([]);
    const refused = await f.driver.send({ path: "/mcp", body: JSON.stringify(mcpInitialize) }).reply;
    expect(refused.status).toBe(503); expect(refused.body.error.data).toEqual({ reason: "admission-refused", scope: "credential", limit: 1 });
    expect((await f.driver.send().reply).status).toBe(200);
    expect(f.mcp.server.maxConnections).toBeUndefined(); expect(f.mcp.server.maxRequestsPerSocket).toBe(0);
    expect(f.mcp.server.requestTimeout).toBe(300_000); expect(f.mcp.server.headersTimeout).toBe(60_000);
    // No custom connection ceiling: keep 33 actual sockets open alongside both
    // surfaces, unlike the worker's capped listener. No new counter is added.
    const sockets = Array.from({ length: 33 }, () => f.driver.connection());
    try {
      await Promise.all(sockets.map(socket => new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); })));
      await expect.poll(() => connectionCount(f.mcp.server)).toBeGreaterThanOrEqual(33);
      expect((await f.driver.send().reply).status).toBe(200);
    } finally { sockets.forEach(socket => socket.destroy()); }
  });

  it("listener absent refuses mint and no namespace is mounted; late mounting is forbidden", async () => {
    const f = await mcpFixture(); f.state.mcpOpen = false;
    expect((await f.driver.send().reply).body.error.reason).toBe("listener_closed");
    expect(() => f.mcp.mountOperations(f.runtime)).toThrow("mcp_operations_already_configured");
    const noMount = createMcpControllerServer({ service: {} as ControlService, port: 0, accessToken: "synthetic" });
    await new Promise<void>(r => noMount.server.listen(0, "127.0.0.1", r)); cleanups.push(noMount.close);
    const driver = createBoundaryDriver({ kind: "mcp", server: noMount.server, legacyPath: "/mcp", close: noMount.close, acceptedCredentials: [] });
    expect((await driver.send().reply).body.error.message).toBe("MCP endpoint not found.");
    expect(() => noMount.mountOperations(f.runtime)).toThrow("mcp_operations_already_configured");
    await noMount.close(); await expect(noMount.closeSessions()).resolves.toBeUndefined();
    expect(() => noMount.mountOperations(f.runtime)).toThrow("mcp_operations_already_configured");
  });
});

// Waits for the production operations deadline on 32 pending requests.
it("MCP deadline retains capacity until real work settles; legacy requests retain independent admission", async () => {
  const f = await mcpFixture(), entered = pause(), cancelled = pause(), release = pause(); let started = 0, aborted = 0;
  f.hooks.beforeMint = signal => signal?.addEventListener("abort", () => { if (++aborted === 32) cancelled.done(); }, { once: true });
  f.hooks.afterMint = async () => { if (++started === 32) entered.done(); await release.promise; };
  const pending = Array.from({ length: 32 }, () => f.driver.send()); await entered.promise;
  try {
    expect((await f.driver.send().reply).body.error.reason).toBe("listener_capacity");
    // Session capacity and request capacity are different owners.
    const legacy = await f.client(true); expect((await legacy.listTools()).tools).toEqual([]);
    await cancelled.promise;
    expect((await f.driver.send().reply).body.error.reason).toBe("listener_capacity");
    f.mcp.stopOperations();
  } finally { release.done(); }
  for (const request of pending) {
    const reply = await request.reply; expect(reply.body.error.reason).toBe("request_cancelled"); expect(reply.status).toBe(503); expect(reply.headers["retry-after"]).toBe("1");
  }
  await f.mcp.close();
}, 30_000);

it("MCP body/DTO ceilings and Node completion retain the production owner", async () => {
  const f = await mcpFixture(), mint = vi.spyOn(f.runtime, "mint");
  const tooLarge = await f.driver.send({ body: JSON.stringify({ value: "x".repeat(65536) }) }).reply;
  expect(tooLarge.body.error.reason).toBe("request_too_large"); expect(tooLarge.status).toBe(413); expect(mint).not.toHaveBeenCalled();
  const completions: (() => void)[] = [], reached = pause();
  const hook = (_req: IncomingMessage, response: ServerResponse) => {
    const original = response.end.bind(response);
    vi.spyOn(response, "end").mockImplementation((...args: Parameters<ServerResponse["end"]>) => {
      completions.push(() => { original(...args); }); if (completions.length === 32) reached.done(); return response;
    });
  };
  f.mcp.server.prependListener("request", hook);
  const pending = Array.from({ length: 32 }, () => f.driver.send()); await reached.promise;
  f.mcp.server.off("request", hook);
  try { expect((await f.driver.send().reply).body.error.reason).toBe("listener_capacity"); }
  finally { completions.forEach(finish => finish()); }
  expect((await Promise.all(pending.map(p => p.reply))).every(reply => reply.status === 200)).toBe(true);
  if (!f.built.supported) throw new Error("supported fixture");
  vi.spyOn(f.built.runner, "readRelease").mockImplementation(async (_operation, _context, _raw, options) => {
    options.commit({ value: "x".repeat(OPERATIONS_HTTP_LIMITS.responseBytes) }); return { status: "committed" };
  });
  const oversized = await f.driver.send().reply; expect(oversized.status).toBe(413); expect(oversized.body.error.reason).toBe("response_too_large");
});

it("MCP initialize opens only through coordination.open's fresh release; maintenance after the SDK buffer writes no handle or session", async () => {
  const f = await mcpFixture(); if (!f.built.supported) throw new Error("supported fixture");
  const runner = f.built.runner, real = runner.mutationRelease.bind(runner), entered = pause(), release = pause(); let commits = 0;
  vi.spyOn(runner, "mutationRelease").mockImplementation(async (operation, context, raw, options) => {
    if (operation.id !== "coordination.open") return real(operation, context, raw, options);
    entered.done(); await release.promise;
    return real(operation, context, raw, { ...options, commit(value) { commits++; options.commit(value); } });
  });
  const pending = f.driver.send({ body: JSON.stringify(mcpInitialize) }); await entered.promise;
  f.state.maintenance = true; release.done(); const reply = await pending.reply;
  // coordination.open is a mutation release: its first phase's revalidation throws the closed listener before the
  // policy passed, and `refuseIn` repeats the policy, which returns `release_not_eligible` unwritten. Only read and
  // query releases keep a boundary `listener_closed` over a lost eligibility (`afterPolicy`).
  expect(reply.status).toBe(200); expect(mcpError(reply).reason).toBe("release_not_eligible");
  expect(reply.body).not.toHaveProperty("result"); expect(reply.headers["mcp-session-id"]).toBeUndefined(); expect(commits).toBe(0);
  expect(JSON.stringify(reply)).not.toContain("wcs_");
  f.state.maintenance = false; expect(await sessionRows(f)).toEqual([]);
});

it.each([mcpNotification, mcpList, mcpCall])("MCP full witness gates post-buffer release for $method", async message => {
  const f = await mcpFixture(); if (!f.built.supported) throw new Error("supported fixture");
  const runner = f.built.runner, real = runner.readRelease.bind(runner), entered = pause(), release = pause(); let commits = 0;
  vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
    if (options.expectedCanonical === undefined) return real(operation, context, raw, options);
    entered.done(); await release.promise;
    return real(operation, context, raw, { ...options, commit(dto) { commits++; options.commit(dto); } });
  });
  const pending = f.driver.send({ body: JSON.stringify(message) }); await entered.promise;
  f.state.maintenance = true; release.done(); const reply = await pending.reply;
  expect(reply.status).toBe(message === mcpNotification ? 401 : 200); expect(mcpError(reply).reason).toBe("listener_closed");
  expect(reply.body).not.toHaveProperty("result"); expect(commits).toBe(0);
});

it("MCP security headers, raw singleton refusals and Node protocol ownership", async () => {
  const f = await mcpFixture(), mint = vi.spyOn(f.runtime, "mint");
  for (const name of ["Host", "Origin", "Accept", "Mcp-Protocol-Version", "Content-Type"]) {
    const value = name === "Origin" ? `http://localhost:${(f.mcp.server.address() as AddressInfo).port}` : name === "Host" ? "localhost" : name === "Accept" ? "application/json, text/event-stream" : name === "Content-Type" ? "application/json" : "2025-03-26";
    const headers = ["Content-Length", String(Buffer.byteLength(JSON.stringify(mcpCall))),
      ...(name === "Host" ? [] : ["Host", "localhost"]), ...(name === "Content-Type" ? [] : ["Content-Type", "application/json"]), name, value, name, value];
    const reply = await f.driver.send({ headers }).reply;
    // The shared neighbour guard observes Node's joined Origin first.
    expect(reply.status).toBe(name === "Origin" ? 403 : 400);
    expect(reply.body.error.reason).toBe(name === "Origin" ? "origin_forbidden" : "invalid_request");
  }
  expect(mint).not.toHaveBeenCalled();
  const reply = await f.driver.send().reply;
  expect(reply.headers["cache-control"]).toBe("no-store"); expect(reply.headers["x-content-type-options"]).toBe("nosniff");
  expect(reply.headers["content-type"]).toBe("application/json; charset=utf-8"); expect(reply.headers["content-security-policy"]).toBe("default-src 'none'; frame-ancestors 'none'");
  expect(f.mcp.server.listenerCount("connect")).toBe(0); expect(f.mcp.server.listenerCount("upgrade")).toBe(0);
  for (const path of ["/mcp", "/mcp/operations", "/mcp/operations/"]) await expect(f.driver.wire(path, "CONNECT")).rejects.toMatchObject({ code: "ECONNRESET" });
  const upgrade = await f.driver.wire("/mcp/operations/", "GET", true); expect(upgrade.status).toBe(404);
});


it.each(["open", "token", "better-auth", "legacy"])("MCP %s legacy secret headers never promote stored tokens on any method", async mode => {
  const f = await mcpFixture(mode);
  for (const message of [mcpInitialize, mcpNotification, mcpList, mcpCall]) {
    for (const name of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
      for (const secret of [f.installation, f.agent, ...f.storedLegacy.map(row => row.secret)]) {
        const reply = await f.driver.send({ body: JSON.stringify(message), headers: { ...mcpHeaders(), [name]: secret } }).reply;
        expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal(mode === "legacy" ? "unknown_mode" : "legacy_credential"));
      }
    }
  }
  expect(f.authenticate).not.toHaveBeenCalled(); expect(f.usage).not.toHaveBeenCalled();
  expect(f.oldAuthentication.authenticateInstallation).not.toHaveBeenCalled(); expect(f.oldAuthentication.anonymousInstallation).not.toHaveBeenCalled();
});

/**
 * D1c-2 shared MCP budget through the real composition: one
 * buildOperationsRuntime over a real SQLite store, both endpoints mounted on
 * one real listener (legacy `/mcp` with the production 64/32 governor, and
 * `/mcp/operations`), real initializes on each. Some used bindings are seeded
 * through the store's own port to bound the number of SDK pairs; every
 * decision is the budget's at a real initialize. The limiter is refilled only
 * by the manual runtime clock (`initializeOn`), never by sleeping.
 */
describe("D1c-2 mixed legacy and operations MCP budget", () => {
  it("better-auth: 32 per account across its tokens and 64 in all, counted across both endpoints; a close on either frees the other", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} }), leases = traceLeases(f);
    const a1 = f.agent, a2 = await agentToken(f, "agent", true), b = await agentToken(f, "acct-b"), c = await agentToken(f, "acct-c"), d = await agentToken(f, "acct-d");
    const templates = { a1: await usedBinding(f, a1), a2: await usedBinding(f, a2), b: await usedBinding(f, b), c: await usedBinding(f, c) };
    for (const template of Object.values(templates)) await seedBindings(f, template.sessionId, 5);
    expect(await liveBindings(f)).toEqual({ "acct-b": 6, "acct-c": 6, agent: 12 });
    // The account reaches 32 with 20 legacy sessions over its two tokens beside its 12 bindings.
    for (let i = 0; i < 10; i++) { await legacySession(f, a1); await legacySession(f, a2); }
    for (const secret of [a1, a2]) {
      expectLegacyRefused(await initializeOn(f, "/mcp", secret), "credential");
      expectBindingRefused(await initializeOn(f, "/mcp/operations", secret), "coordination_capacity");
    }
    // Neither endpoint's own bound refused it: the governor holds 10 per token of its 64/32, the store 12 bindings of its 32.
    expect((await f.mcp.diagnosticsSnapshot()).admission).toMatchObject({ admittedSessions: 20, largestCredentialSessions: 10, limit: 64, perCredentialLimit: 32 });
    expect(await storeAdmits(f, templates.a2.sessionId)).toBe(true);
    // Other accounts are unaffected until the pool holds 64: 40 legacy sessions and 24 bindings.
    const bLegacy: string[] = [];
    for (let i = 0; i < 14; i++) bLegacy.push(await legacySession(f, b));
    for (let i = 0; i < 6; i++) await legacySession(f, c);
    expect(await legacyAdmitted(f)).toBe(40);
    expect(await liveBindings(f)).toEqual({ "acct-b": 6, "acct-c": 6, agent: 12 });
    for (const secret of [b, c, d]) {
      expectLegacyRefused(await initializeOn(f, "/mcp", secret), "global");
      expectBindingRefused(await initializeOn(f, "/mcp/operations", secret), "coordination_capacity");
    }
    expect(await storeAdmits(f, templates.c.sessionId)).toBe(true);
    // A legacy close frees a binding's slot once its session settled...
    expect((await legacyClose(f, bLegacy[0], b)).status).toBe(200);
    await expect.poll(() => legacyAdmitted(f)).toBe(39);
    const fresh = await openBinding(f, d);
    expectLegacyRefused(await initializeOn(f, "/mcp", d), "global");
    // ...and a binding's close frees a legacy slot once the close settled.
    const from = leases.length;
    expect((await bindingClose(f, fresh.handle, d)).status).toBe(200);
    expect(leases.slice(from).map(lease => [lease.kind, lease.sessionId])).toEqual([["close", fresh.sessionId]]);
    await Promise.all(leases.slice(from).map(lease => lease.released));
    await legacySession(f, d);
    expectBindingRefused(await initializeOn(f, "/mcp/operations", c), "coordination_capacity");
    expect(await legacyAdmitted(f)).toBe(40);
  });

  it("token mode: the installation's 32 span both endpoints and every credential; a closed binding keeps its slot while accepted work on it runs", async () => {
    const f = await mcpFixture("token", undefined, undefined, { sessionLimits: {} }), leases = traceLeases(f);
    const template = await usedBinding(f, f.installation), held = await usedBinding(f, f.installation);
    await seedBindings(f, template.sessionId, 14);
    // Legacy admits the installation token and, as the same installation owner, a token-mode agent token.
    for (let i = 0; i < 8; i++) { await legacySession(f, f.installation); await legacySession(f, f.agent); }
    expect(await liveBindings(f)).toEqual({ installation: 16 });
    expect(await legacyAdmitted(f)).toBe(16);
    for (const secret of [f.installation, f.agent]) expectLegacyRefused(await initializeOn(f, "/mcp", secret), "credential");
    expectBindingRefused(await initializeOn(f, "/mcp/operations", f.installation), "coordination_capacity");
    expect(await storeAdmits(f, template.sessionId)).toBe(true);
    // Refill once; the clock stays still until the held call settled, since its deadline reads the same clock.
    f.clock.offset += 8 * RATE_STEP_MS;
    const hold = holdFinalRelease(f), from = leases.length;
    const pending = f.driver.send({ headers: { ...mcpHeaders(f.installation), "Mcp-Session-Id": held.handle }, body: JSON.stringify(mcpCall) });
    await hold.entered;
    const heldLease = leases.slice(from).find(lease => lease.sessionId === held.sessionId && lease.kind === "active");
    if (!heldLease) throw new Error("held call has no lease");
    try {
      // Its own holder closes the session while that call is accepted work.
      const closing = leases.length, closed = await bindingClose(f, held.handle, f.installation);
      expect(closed.status).toBe(200); expect(closed.headers["content-length"]).toBe("0");
      await Promise.all(leases.slice(closing).map(lease => lease.released));
      expect((await sessionRows(f)).find(row => row.id === held.sessionId)?.closedAt).toEqual(expect.any(Number));
      // 15 live bindings and 16 legacy sessions; the closed binding still counts while the call runs.
      expect(await liveBindings(f)).toEqual({ installation: 15 });
      expect(await storeAdmits(f, template.sessionId)).toBe(true);
      expectBindingRefused(await initializeOn(f, "/mcp/operations", f.installation, false), "coordination_capacity");
      expectLegacyRefused(await initializeOn(f, "/mcp", f.agent, false), "credential");
    } finally { hold.release(); }
    const answered = await pending.reply;
    expect(answered.status).toBe(200); expect(answered.body).not.toHaveProperty("result");
    expect(mcpError(answered).reason).toBe("coordination_session_not_live");
    await heldLease.released;
    // Only after that settlement does the slot return.
    const successor = await openBinding(f, f.installation, false);
    expectLegacyRefused(await initializeOn(f, "/mcp", f.installation, false), "credential");
    const closing = leases.length;
    expect((await bindingClose(f, successor.handle, f.installation)).status).toBe(200);
    await Promise.all(leases.slice(closing).map(lease => lease.released));
    await legacySession(f, f.agent, false);
    expect(await legacyAdmitted(f)).toBe(17);
  });

  it("better-auth revocation frees the revoked token's slots for its replacement, held work keeps its own until settlement, another account is untouched", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} }), leases = traceLeases(f);
    const replacementToken = await agentToken(f, "agent", true), b = await agentToken(f, "acct-b");
    const replacement = await usedBinding(f, replacementToken), template = await usedBinding(f, f.agent), held = await usedBinding(f, f.agent);
    const control = await usedBinding(f, b);
    await seedBindings(f, template.sessionId, 21);
    for (let i = 0; i < 8; i++) await legacySession(f, f.agent);
    // The account is full at rotation: 1 + 23 bindings and 8 legacy sessions over its two tokens.
    expect(await liveBindings(f)).toEqual({ "acct-b": 1, agent: 24 });
    expectBindingRefused(await initializeOn(f, "/mcp/operations", replacementToken), "coordination_capacity");
    expectLegacyRefused(await initializeOn(f, "/mcp", replacementToken), "credential");
    await legacySession(f, b);
    f.clock.offset += 8 * RATE_STEP_MS;
    const hold = holdFinalRelease(f), from = leases.length;
    const pending = f.driver.send({ headers: { ...mcpHeaders(f.agent), "Mcp-Session-Id": held.handle }, body: JSON.stringify(mcpCall) });
    await hold.entered;
    const heldLease = leases.slice(from).find(lease => lease.sessionId === held.sessionId && lease.kind === "active");
    if (!heldLease) throw new Error("held call has no lease");
    try {
      await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.credentialId));
      // The pool's next admission proves the revocation: the token's 23 bindings are deleted, its 8 legacy sessions drain,
      // and the replacement token opens at once.
      await openBinding(f, replacementToken, false);
      expect(await liveBindings(f)).toEqual({ "acct-b": 1, agent: 2 });
      expect((await sessionRows(f)).filter(row => row.credentialId === f.credentialId)).toEqual([]);
      await expect.poll(() => legacyAdmitted(f)).toBe(1);
      expect((await f.mcp.diagnosticsSnapshot()).closeReasons["authentication-policy"]).toBe(8);
      // 31 bindings of the replacement token and the held call's deleted binding fill the account again.
      await seedBindings(f, replacement.sessionId, 29);
      expect(await liveBindings(f)).toEqual({ "acct-b": 1, agent: 31 });
      expect(await storeAdmits(f, replacement.sessionId)).toBe(true);
      expectBindingRefused(await initializeOn(f, "/mcp/operations", replacementToken, false), "coordination_capacity");
      expectLegacyRefused(await initializeOn(f, "/mcp", replacementToken, false), "credential");
    } finally { hold.release(); }
    const answered = await pending.reply;
    expect(answered.status).toBe(200); expect(answered.body).not.toHaveProperty("result");
    expect(mcpError(answered).reason).toBe("credential_no_longer_valid");
    await heldLease.released;
    await openBinding(f, replacementToken, false);
    expectBindingRefused(await initializeOn(f, "/mcp/operations", replacementToken, false), "coordination_capacity");
    // The revoked token is a credential failure even with its old handle; the other account keeps its binding and session.
    expect(await f.driver.send({ headers: { ...mcpHeaders(f.agent), "Mcp-Session-Id": template.handle }, body: JSON.stringify(mcpCall) }).reply)
      .toMatchObject({ status: 401, body: refusal("invalid_credential") });
    await callWithBinding(f, control.handle, b);
    expect(await legacyAdmitted(f)).toBe(1);
  });

  it("one initialize limiter for both endpoints; storage contention and rate are retryable 503s, credential failures stay 401", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} });
    const b = await agentToken(f, "acct-b"), c = await agentToken(f, "acct-c");
    // Legacy initializes spend the account's burst: its binding is rate refused, another account's is not.
    for (let i = 0; i < 8; i++) await legacySession(f, f.agent, false);
    expectBindingRefused(await initializeOn(f, "/mcp/operations", f.agent, false), "coordination_initialize_rate");
    await openBinding(f, b, false);
    expect(await liveBindings(f)).toEqual({ "acct-b": 1 });
    // And the reverse: bindings spend the burst a legacy initialize needs.
    f.clock.offset += 8 * RATE_STEP_MS;
    const opened = [];
    for (let i = 0; i < 8; i++) opened.push(await openBinding(f, c, false));
    expectLegacyRefused(await initializeOn(f, "/mcp", c, false), "rate");
    await legacySession(f, b, false);
    expect(await legacyAdmitted(f)).toBe(9);
    expect(await liveBindings(f)).toEqual({ "acct-b": 1, "acct-c": 8 });
    // Storage contention: every path is a retryable 503, never a credential or coordination refusal.
    const entered = pause(), release = pause();
    const borrowed = f.store.authenticationProviderStorage().borrow(async () => { entered.done(); await release.promise; }); await entered.promise;
    try {
      const busy = { error: { category: "busy", status: 503, reason: "admission_refused", retry: "retry" } };
      const opening = await initializeOn(f, "/mcp/operations", b, false);
      expect(opening).toMatchObject({ status: 503, body: busy }); expect(opening.headers["retry-after"]).toBe("1"); expect(opening.headers["mcp-session-id"]).toBeUndefined();
      const bound = await f.driver.send({ headers: { ...mcpHeaders(c), "Mcp-Session-Id": opened[0].handle }, body: JSON.stringify(mcpCall) }).reply;
      expect(bound).toMatchObject({ status: 503, body: busy }); expect(bound.headers["retry-after"]).toBe("1");
      const legacy = await initializeOn(f, "/mcp", b, false);
      expect(legacy.status).toBe(503); expect(legacy.headers["retry-after"]).toBe("1"); expect(legacy.headers["mcp-session-id"]).toBeUndefined();
      expect(legacy.body).toEqual({ jsonrpc: "2.0", error: { code: -32000, message: "The controller database is unavailable; retry the request." }, id: null });
    } finally { release.done(); await borrowed; }
    expect(await liveBindings(f)).toEqual({ "acct-b": 1, "acct-c": 8 });
    expect(await legacyAdmitted(f)).toBe(9);
    // Credential failures keep 401 on both endpoints.
    const unknown = await initializeOn(f, "/mcp/operations", "unrecognized", false);
    expect(unknown.status).toBe(401); expect(unknown.body).toEqual(refusal("unrecognized_credential"));
    const legacyUnknown = await initializeOn(f, "/mcp", "unrecognized", false);
    expect(legacyUnknown.status).toBe(401); expect(legacyUnknown.headers["mcp-session-id"]).toBeUndefined();
    await callWithBinding(f, opened[0].handle, c);
  });
});

/**
 * D1c-3 shared MCP capacity diagnostics through the same real composition as
 * the D1c-2 cases: `mcp.coordination` of the mounted server's snapshot, read
 * through the operations runtime's `coordinationDiagnostics()`. Every count
 * is checked against a real decision of the budget at a real initialize on
 * either endpoint, and, once nothing is held, against the stored live rows
 * and the legacy governor. The limiter is refilled only by the manual
 * runtime clock, never while a request is in flight; nothing sleeps.
 */
type Coordination = McpCoordinationDiagnostics;
/** The snapshot's shared budget; fails unless it was read, and checks the slot identity of every reading. */
async function coordination(f: McpFixture): Promise<Coordination> {
  const read = (await f.mcp.diagnosticsSnapshot()).coordination;
  if (!read) throw new Error(`coordination diagnostics were ${read === null ? "unavailable" : "absent"}`);
  expect(read.slots).toBe(read.legacy + read.pending + read.live + read.draining);
  expect(read.largestOwnerSlots).toBeLessThanOrEqual(read.slots);
  expect(read.unused).toBeLessThanOrEqual(read.live);
  return read;
}
const slotsOf = ({ slots, largestOwnerSlots, legacy, pending, live, unused, draining }: Coordination) => ({ slots, largestOwnerSlots, legacy, pending, live, unused, draining });
/**
 * A reading with the fields real elapsed time moves normalized: the instant
 * and the age of the oldest unused binding. Whether an unused binding has an
 * age (null or not) is still compared.
 */
const stable = (read: Coordination) => ({ ...read, observedAt: "<instant>", oldestUnusedSeconds: read.oldestUnusedSeconds === null ? null : "<age>" });
/**
 * Every stored machine credential read (the revocation question reads them
 * through one cached reader per budget, so a spy on the store's factory would
 * see none): the reader's own prototype method.
 */
const credentialReads = (f: Pick<Fixture, "store">) =>
  vi.spyOn(Object.getPrototypeOf(f.store.machineCredentialReader()) as { credential(id: string): unknown }, "credential");
const attemptsSince = (from: Coordination, to: Coordination) => ({
  admitted: to.attempts.admitted - from.attempts.admitted, rateRefused: to.attempts.rateRefused - from.attempts.rateRefused,
  ownerRefused: to.attempts.ownerRefused - from.attempts.ownerRefused, globalRefused: to.attempts.globalRefused - from.attempts.globalRefused,
});
/** With nothing held: the read equals the stored live rows and the legacy governor's admitted sessions. */
async function converged(f: McpFixture): Promise<Coordination> {
  const read = await coordination(f), live = Object.values(await liveBindings(f)).reduce((sum, n) => sum + n, 0);
  expect({ live: read.live, legacy: read.legacy, pending: read.pending, draining: read.draining }).toEqual({ live, legacy: await legacyAdmitted(f), pending: 0, draining: 0 });
  return read;
}

type Contender = { path: "/mcp" | "/mcp/operations"; secret: string };
/**
 * Every contender's initialize at once, after one full refill of every
 * bucket; the clock then stays still until all of them answered. Which one
 * reaches core admission first is not assumed.
 */
async function raceForLastPlace(f: McpFixture, contenders: Contender[]) {
  f.clock.offset += 8 * RATE_STEP_MS;
  const replies = await Promise.all(contenders.map(contender => initializeOn(f, contender.path, contender.secret, false)));
  return contenders.map((contender, i) => ({ ...contender, reply: replies[i] }));
}
/** Exactly one contender won, on either path; every other has its path's refusal at `scope`. Never prints a handle. */
function oneWinner(results: Awaited<ReturnType<typeof raceForLastPlace>>, scope: "credential" | "global") {
  const winners = results.filter(result => result.reply.status === 200);
  if (winners.length !== 1) throw new Error(`expected one winner, got ${winners.length}: ${results.map(result => `${result.path} ${result.reply.status}`).join(", ")}`);
  for (const result of results) {
    if (result === winners[0]) {
      const id = result.reply.headers["mcp-session-id"];
      expect(typeof id === "string" && (result.path === "/mcp" || SESSION_SECRET.test(id))).toBe(true);
    } else if (result.path === "/mcp") expectLegacyRefused(result.reply, scope);
    else expectBindingRefused(result.reply, "coordination_capacity");
  }
  return winners[0];
}

/**
 * Holds the first `coordination.open` mutation release before it runs: its
 * initialize was admitted at mint and its durable row is not created yet.
 */
function holdOpenCreate(f: Fixture) {
  if (!f.built.supported) throw new Error("supported fixture");
  const runner = f.built.runner, real = runner.mutationRelease.bind(runner), entered = pause(), release = pause();
  let holding = true;
  vi.spyOn(runner, "mutationRelease").mockImplementation(async (operation, context, raw, options) => {
    if (holding && operation.id === "coordination.open") { holding = false; entered.done(); await release.promise; }
    return real(operation, context, raw, options);
  });
  return { entered: entered.promise, release: release.done };
}
/**
 * Defers the budget release of the first successful lease of `kind`: the
 * adapter's call after the request's real settlement is `requested`;
 * `release` hands it to the real lease and resolves once it ran.
 */
function holdLeaseRelease(f: Fixture, kind: "open" | "active" | "close") {
  const real = f.runtime.mint, requested = pause(), gate = pause(), released = pause();
  let holding = true;
  vi.spyOn(f.runtime, "mint").mockImplementation(async (...args: Parameters<Fixture["runtime"]["mint"]>) => {
    const minted = await real(...args);
    if (!holding || !minted.ok || !minted.coordination || args[4]?.kind !== kind) return minted;
    holding = false;
    const lease = minted.coordination;
    return { ok: true as const, context: minted.context, coordination: Object.freeze({
      sessionId: lease.sessionId, generation: lease.generation, operatorBinding: lease.operatorBinding,
      activity: (signal?: AbortSignal) => lease.activity(signal),
      release: () => { requested.done(); void gate.promise.then(() => { lease.release(); released.done(); }); },
    }) };
  });
  return { requested: requested.promise, release: () => { gate.done(); return released.promise; } };
}
/** A bound session_describe call on `handle` whose final release waits for `hold`, with the lease its mint took. */
async function heldCall(f: McpFixture, leases: ReturnType<typeof traceLeases>, held: { handle: string; sessionId: string }, secret?: string) {
  const hold = holdFinalRelease(f), from = leases.length;
  const pending = f.driver.send({ headers: { ...mcpHeaders(secret), "Mcp-Session-Id": held.handle }, body: JSON.stringify(mcpCall) });
  await hold.entered;
  const lease = leases.slice(from).find(candidate => candidate.sessionId === held.sessionId && candidate.kind === "active");
  if (!lease) { hold.release(); throw new Error("held call has no lease"); }
  return { pending, lease, release: hold.release };
}

describe("D1c-3 shared MCP capacity diagnostics", () => {
  it("one winner of the last owner place across both paths and two tokens, whichever reaches admission first; diagnostics before and after", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} });
    const a2 = await agentToken(f, "agent", true), b = await agentToken(f, "acct-b");
    const template = await usedBinding(f, f.agent);
    await seedBindings(f, template.sessionId, 29);
    await legacySession(f, a2);
    const before = await converged(f);
    expect(slotsOf(before)).toEqual({ slots: 31, largestOwnerSlots: 31, legacy: 1, pending: 0, live: 30, unused: 0, draining: 0 });
    expect(before).toMatchObject({ limit: 64, ownerLimit: 32, oldestUnusedSeconds: null });
    const results = await raceForLastPlace(f, [
      { path: "/mcp", secret: f.agent }, { path: "/mcp/operations", secret: f.agent },
      { path: "/mcp", secret: a2 }, { path: "/mcp/operations", secret: a2 },
    ]);
    const winner = oneWinner(results, "credential"), legacyWon = winner.path === "/mcp";
    const after = await converged(f);
    expect(slotsOf(after)).toEqual({ slots: 32, largestOwnerSlots: 32, legacy: legacyWon ? 2 : 1, pending: 0, live: legacyWon ? 30 : 31, unused: legacyWon ? 0 : 1, draining: 0 });
    expect(attemptsSince(before, after)).toEqual({ admitted: 1, rateRefused: 0, ownerRefused: 3, globalRefused: 0 });
    // The shared budget refused, not the store's own bounds or the governor's per-credential limit.
    expect(await storeAdmits(f, template.sessionId)).toBe(true);
    expect((await f.mcp.diagnosticsSnapshot()).admission).toMatchObject({ largestCredentialSessions: legacyWon && winner.secret === a2 ? 2 : 1, perCredentialLimit: 32 });
    // The place stays taken on both paths; another account still opens.
    expectLegacyRefused(await initializeOn(f, "/mcp", f.agent, false), "credential");
    expectBindingRefused(await initializeOn(f, "/mcp/operations", a2, false), "coordination_capacity");
    await openBinding(f, b, false);
    const control = await converged(f);
    expect(slotsOf(control)).toMatchObject({ slots: 33, largestOwnerSlots: 32 });
    expect(attemptsSince(after, control)).toEqual({ admitted: 1, rateRefused: 0, ownerRefused: 2, globalRefused: 0 });
  });

  it("one winner of the last pool place across both paths and two accounts with room; every further owner meets the global bound", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} });
    const b = await agentToken(f, "acct-b"), c = await agentToken(f, "acct-c"), d = await agentToken(f, "acct-d");
    const full = await usedBinding(f, f.agent), near = await usedBinding(f, b);
    await seedBindings(f, full.sessionId, 30); await seedBindings(f, near.sessionId, 29);
    await legacySession(f, f.agent); await legacySession(f, b);
    const before = await converged(f);
    expect(slotsOf(before)).toEqual({ slots: 63, largestOwnerSlots: 32, legacy: 2, pending: 0, live: 61, unused: 0, draining: 0 });
    const results = await raceForLastPlace(f, [
      { path: "/mcp/operations", secret: c }, { path: "/mcp", secret: c },
      { path: "/mcp/operations", secret: d }, { path: "/mcp", secret: d },
    ]);
    const winner = oneWinner(results, "global"), legacyWon = winner.path === "/mcp";
    const after = await converged(f);
    expect(slotsOf(after)).toEqual({ slots: 64, largestOwnerSlots: 32, legacy: legacyWon ? 3 : 2, pending: 0, live: legacyWon ? 61 : 62, unused: legacyWon ? 0 : 1, draining: 0 });
    expect(attemptsSince(before, after)).toEqual({ admitted: 1, rateRefused: 0, ownerRefused: 0, globalRefused: 3 });
    expect(await storeAdmits(f, near.sessionId)).toBe(true);
    // An owner below its own bound meets the pool's on both paths.
    expectLegacyRefused(await initializeOn(f, "/mcp", b, false), "global");
    expectBindingRefused(await initializeOn(f, "/mcp/operations", b, false), "coordination_capacity");
    const refused = await converged(f);
    expect(slotsOf(refused)).toEqual(slotsOf(after));
    expect(attemptsSince(after, refused)).toEqual({ admitted: 0, rateRefused: 0, ownerRefused: 0, globalRefused: 2 });
  });

  it("negative control: without the shared legacy admission all four contenders win the last owner place and the read counts no legacy session", async () => {
    const base = await fixture("better-auth");
    // One mutation: the legacy runtime no longer reaches the shared budget; the operations path keeps it.
    expect(typeof (base.runtime as { legacyCoordination?: unknown }).legacyCoordination).toBe("function");
    Reflect.deleteProperty(base.runtime, "legacyCoordination");
    expect("legacyCoordination" in base.runtime).toBe(false);
    const f = await mcpFixture("better-auth", undefined, base, { sessionLimits: {} });
    const a2 = await agentToken(f, "agent", true), template = await usedBinding(f, f.agent);
    await seedBindings(f, template.sessionId, 29);
    await legacySession(f, a2);
    const before = await coordination(f);
    expect(slotsOf(before)).toEqual({ slots: 30, largestOwnerSlots: 30, legacy: 0, pending: 0, live: 30, unused: 0, draining: 0 });
    const results = await raceForLastPlace(f, [
      { path: "/mcp", secret: f.agent }, { path: "/mcp/operations", secret: f.agent },
      { path: "/mcp", secret: a2 }, { path: "/mcp/operations", secret: a2 },
    ]);
    expect(() => oneWinner(results, "credential")).toThrow("expected one winner, got 4");
    // 35 logical sessions for one account, of which the read sees only the bindings.
    expect(await legacyAdmitted(f)).toBe(3);
    expect(slotsOf(await coordination(f))).toEqual({ slots: 32, largestOwnerSlots: 32, legacy: 0, pending: 0, live: 32, unused: 2, draining: 0 });
  });

  it("an admitted initialize held before its durable create holds the last owner place once: replacements are refused while it is pending, creation moves it to live", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} });
    const a2 = await agentToken(f, "agent", true), template = await usedBinding(f, f.agent);
    await seedBindings(f, template.sessionId, 29);
    await legacySession(f, a2);
    const before = await converged(f);
    expect(slotsOf(before)).toEqual({ slots: 31, largestOwnerSlots: 31, legacy: 1, pending: 0, live: 30, unused: 0, draining: 0 });
    const create = holdOpenCreate(f), lease = holdLeaseRelease(f, "open");
    f.clock.offset += 8 * RATE_STEP_MS;
    const opening = initializeOn(f, "/mcp/operations", a2, false);
    let refused!: Coordination;
    try {
      await create.entered;
      const held = await coordination(f);
      // The reservation is the place; no durable row exists for it yet.
      expect(slotsOf(held)).toEqual({ slots: 32, largestOwnerSlots: 32, legacy: 1, pending: 1, live: 30, unused: 0, draining: 0 });
      expect(attemptsSince(before, held)).toEqual({ admitted: 1, rateRefused: 0, ownerRefused: 0, globalRefused: 0 });
      expect(await liveBindings(f)).toEqual({ agent: 30 });
      for (const secret of [f.agent, a2]) {
        expectBindingRefused(await initializeOn(f, "/mcp/operations", secret, false), "coordination_capacity");
        expectLegacyRefused(await initializeOn(f, "/mcp", secret, false), "credential");
      }
      refused = await coordination(f);
      expect(slotsOf(refused)).toEqual(slotsOf(held));
      expect(attemptsSince(held, refused)).toEqual({ admitted: 0, rateRefused: 0, ownerRefused: 4, globalRefused: 0 });
      expect(await storeAdmits(f, template.sessionId)).toBe(true);
      expect(await legacyAdmitted(f)).toBe(1);
    } finally { create.release(); }
    const opened = await opening;
    expect(opened.status).toBe(200); expect(SESSION_SECRET.test(String(opened.headers["mcp-session-id"]))).toBe(true);
    await lease.requested;
    try {
      // Created: the stored row and the ticket's pin of it are one place, and the reservation is gone.
      const created = await coordination(f);
      expect(slotsOf(created)).toEqual({ slots: 32, largestOwnerSlots: 32, legacy: 1, pending: 0, live: 31, unused: 1, draining: 0 });
      expect(created.oldestUnusedSeconds).toEqual(expect.any(Number));
      expect(created.oldestUnusedSeconds).toBeLessThan(created.firstUseSeconds);
      // The create's recheck is no decision.
      expect(created.attempts).toEqual(refused.attempts);
      expect(await liveBindings(f)).toEqual({ agent: 31 });
    } finally { await lease.release(); }
    const settled = await converged(f);
    expect(slotsOf(settled)).toEqual({ slots: 32, largestOwnerSlots: 32, legacy: 1, pending: 0, live: 31, unused: 1, draining: 0 });
    expectBindingRefused(await initializeOn(f, "/mcp/operations", f.agent, false), "coordination_capacity");
  });

  it("a close during held accepted work keeps the binding's one place as draining until the work settles", async () => {
    const f = await mcpFixture("token", undefined, undefined, { sessionLimits: {} }), leases = traceLeases(f);
    const other = await usedBinding(f, f.installation), held = await usedBinding(f, f.installation);
    await legacySession(f, f.agent);
    const before = await converged(f);
    // Token mode: one installation owner across both endpoints and every credential.
    expect(slotsOf(before)).toEqual({ slots: 3, largestOwnerSlots: 3, legacy: 1, pending: 0, live: 2, unused: 0, draining: 0 });
    const call = await heldCall(f, leases, held, f.installation);
    try {
      // The held call's pin of a live row adds no place.
      expect(slotsOf(await coordination(f))).toEqual(slotsOf(before));
      const closing = leases.length, closed = await bindingClose(f, held.handle, f.installation);
      expect(closed.status).toBe(200);
      await Promise.all(leases.slice(closing).map(lease => lease.released));
      expect(await liveBindings(f)).toEqual({ installation: 1 });
      expect(slotsOf(await coordination(f))).toEqual({ slots: 3, largestOwnerSlots: 3, legacy: 1, pending: 0, live: 1, unused: 0, draining: 1 });
    } finally { call.release(); }
    const answered = await call.pending.reply;
    expect(answered.status).toBe(200); expect(mcpError(answered).reason).toBe("coordination_session_not_live");
    await call.lease.released;
    const settled = await converged(f);
    expect(slotsOf(settled)).toEqual({ slots: 2, largestOwnerSlots: 2, legacy: 1, pending: 0, live: 1, unused: 0, draining: 0 });
    await callWithBinding(f, other.handle, f.installation);
  });

  it("revocation alone changes no count; the next admission deletes the rows, held work keeps one draining place until settlement, then the counts converge", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} }), leases = traceLeases(f);
    const replacementToken = await agentToken(f, "agent", true);
    const template = await usedBinding(f, f.agent), held = await usedBinding(f, f.agent);
    await seedBindings(f, template.sessionId, 3);
    await legacySession(f, f.agent);
    const before = await converged(f);
    expect(slotsOf(before)).toEqual({ slots: 6, largestOwnerSlots: 6, legacy: 1, pending: 0, live: 5, unused: 0, draining: 0 });
    f.clock.offset += 8 * RATE_STEP_MS;
    const call = await heldCall(f, leases, held, f.agent);
    try {
      await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.credentialId));
      const rows = await sessionRows(f), reader = credentialReads(f);
      // The read asks no revocation question: the revoked token's rows and legacy session keep their places.
      const unchecked = await coordination(f);
      expect(stable(await coordination(f))).toEqual(stable(unchecked));
      expect(slotsOf(unchecked)).toEqual(slotsOf(before));
      expect(attemptsSince(before, unchecked)).toEqual({ admitted: 0, rateRefused: 0, ownerRefused: 0, globalRefused: 0 });
      expect(reader).not.toHaveBeenCalled();
      expect(await sessionRows(f)).toEqual(rows);
      expect(await legacyAdmitted(f)).toBe(1);
      expect((await f.mcp.diagnosticsSnapshot()).closeReasons["authentication-policy"]).toBe(0);
      // The pool's next admission proves it: the five rows are deleted and the legacy session drains.
      await openBinding(f, replacementToken, false);
      expect(reader).toHaveBeenCalled();
      expect(await liveBindings(f)).toEqual({ agent: 1 });
      expect((await sessionRows(f)).filter(row => row.credentialId === f.credentialId)).toEqual([]);
      await expect.poll(() => legacyAdmitted(f)).toBe(0);
      // The held call's deleted row stays counted once, as draining.
      expect(slotsOf(await coordination(f))).toEqual({ slots: 2, largestOwnerSlots: 2, legacy: 0, pending: 0, live: 1, unused: 1, draining: 1 });
    } finally { call.release(); }
    const answered = await call.pending.reply;
    expect(answered.status).toBe(200); expect(mcpError(answered).reason).toBe("credential_no_longer_valid");
    await call.lease.released;
    const settled = await converged(f);
    expect(slotsOf(settled)).toEqual({ slots: 1, largestOwnerSlots: 1, legacy: 0, pending: 0, live: 1, unused: 1, draining: 0 });
    expect(attemptsSince(before, settled)).toEqual({ admitted: 1, rateRefused: 0, ownerRefused: 0, globalRefused: 0 });
  });

  it("counts each initial decision once on both paths, never a recheck or a read; reads change no row, limiter, usage or session; maintenance answers null", async () => {
    const f = await mcpFixture("better-auth", undefined, undefined, { sessionLimits: {} });
    const b = await agentToken(f, "acct-b");
    const start = await coordination(f);
    expect(start).toMatchObject({ slots: 0, limit: 64, ownerLimit: 32, largestOwnerSlots: 0, legacy: 0, pending: 0, live: 0, unused: 0, draining: 0,
      oldestUnusedSeconds: null, firstUseSeconds: 120,
      limiter: { trackedOwners: 0, maxOwners: 256, ownerBurst: 8, ownerRefillMs: 10_000, globalBurst: 16, globalRefillMs: 5_000 },
      attempts: { admitted: 0, rateRefused: 0, ownerRefused: 0, globalRefused: 0 } });
    // The account's burst of eight, spent on both paths at one clock reading; each binding is one decision, not initialize plus create.
    for (let i = 0; i < 4; i++) { await legacySession(f, f.agent, false); await openBinding(f, f.agent, false); }
    const spent = await coordination(f);
    expect(attemptsSince(start, spent)).toEqual({ admitted: 8, rateRefused: 0, ownerRefused: 0, globalRefused: 0 });
    expectBindingRefused(await initializeOn(f, "/mcp/operations", f.agent, false), "coordination_initialize_rate");
    expectLegacyRefused(await initializeOn(f, "/mcp", f.agent, false), "rate");
    await openBinding(f, b, false); await legacySession(f, b, false);
    const decided = await converged(f);
    expect(attemptsSince(spent, decided)).toEqual({ admitted: 2, rateRefused: 2, ownerRefused: 0, globalRefused: 0 });
    expect(slotsOf(decided)).toEqual({ slots: 10, largestOwnerSlots: 8, legacy: 5, pending: 0, live: 5, unused: 5, draining: 0 });
    expect(decided.limiter.trackedOwners).toBe(2);
    // Unused bindings age with the runtime clock and stay live before their first-use deadline.
    f.clock.offset += 30_000;
    const aged = await coordination(f);
    expect(slotsOf(aged)).toEqual(slotsOf(decided));
    expect(aged.oldestUnusedSeconds).toBeGreaterThanOrEqual(30); expect(aged.oldestUnusedSeconds).toBeLessThan(aged.firstUseSeconds);
    // Reads are side-effect free: equal observations, no row, usage, revocation read, legacy session or limiter change.
    const rows = await sessionRows(f), sessions = (await f.mcp.diagnosticsSnapshot()).admission, reader = credentialReads(f);
    f.usage.mockClear();
    const reads = [await coordination(f), await coordination(f), await coordination(f)];
    for (const read of reads) {
      expect(stable(read)).toEqual(stable(aged));
      expect(read.oldestUnusedSeconds).toBeGreaterThanOrEqual(aged.oldestUnusedSeconds!); expect(read.oldestUnusedSeconds).toBeLessThan(read.firstUseSeconds);
    }
    expect(reader).not.toHaveBeenCalled(); expect(f.usage).not.toHaveBeenCalled();
    expect(await sessionRows(f)).toEqual(rows);
    expect((await f.mcp.diagnosticsSnapshot()).admission).toEqual(sessions);
    // Maintenance: the read is unavailable, not zero, and records nothing.
    f.state.maintenance = true;
    try { expect((await f.mcp.diagnosticsSnapshot()).coordination).toBeNull(); } finally { f.state.maintenance = false; }
    expect(stable(await coordination(f))).toEqual(stable(aged));
    // The limiter was charged by decisions only: the account's bucket regained three attempts in 30 s, and no read spent one.
    for (let i = 0; i < 3; i++) await openBinding(f, f.agent, false);
    expectBindingRefused(await initializeOn(f, "/mcp/operations", f.agent, false), "coordination_initialize_rate");
    expect(attemptsSince(aged, await coordination(f))).toEqual({ admitted: 3, rateRefused: 1, ownerRefused: 0, globalRefused: 0 });
  });
});

describe("D1a-10 real Node listener expiry", () => {
  // Waits for real Node header and request expiry, including 15-second worker expiry.
  it.each(["worker", "mcp"] as const)("%s production timeouts remain documented; real slow headers and request expiry refuse before mint", async listener => {
    // Keep the worker's production timeouts. Only MCP's minute-scale values
    // are shortened in the fixture. Keep Node's real parser, scanner and sockets;
    // the shorter scan interval avoids Node's default 30-second scan quantization.
    const http = nodeHttp.createServer, https = nodeHttps.createServer;
    vi.spyOn(nodeHttp, "createServer").mockImplementation((options, callback) =>
      http({ ...(typeof options === "object" ? options : {}), connectionsCheckingInterval: 25 }, typeof options === "function" ? options : callback));
    vi.spyOn(nodeHttps, "createServer").mockImplementation((options, callback) =>
      https({ ...options, connectionsCheckingInterval: 25 }, callback));
    const f = listener === "worker" ? await workerFixture() : await mcpFixture();
    const server = f.driver.server;
    expect([server.headersTimeout, server.requestTimeout]).toEqual(listener === "worker" ? [10_000, 15_000] : [60_000, 300_000]);
    if (listener === "mcp") { server.headersTimeout = 200; server.requestTimeout = 400; }
    const mint = vi.spyOn(f.runtime, "mint");
    for (const phase of ["headers", "body"] as const) {
      const socket = f.driver.connection(); cleanups.push(() => { socket.destroy(); });
      let bytes = "";
      const started = performance.now();
      await new Promise<void>((resolve, reject) => {
        socket.setTimeout(server.requestTimeout + 5000, () => { socket.destroy(); reject(new Error("Node timeout fixture did not expire")); });
        socket.on("data", chunk => { bytes += chunk.toString(); }); socket.on("error", reject); socket.once("end", () => resolve());
        socket.once(listener === "worker" ? "secureConnect" : "connect", () => {
          const target = listener === "worker" ? operationRoute : "/mcp/operations";
          const remainingHeaders = "Content-Type: application/json\r\nAccept: application/json, text/event-stream\r\nContent-Length: 100\r\n";
          socket.write(`POST ${target} HTTP/1.1\r\nHost: localhost\r\n`);
          if (listener === "worker" && phase === "body") {
            // Let eight seconds of the real 15-second request lifetime elapse
            // in headers (below the real 10-second header timeout). The Node
            // total then wins before the adapter's 10-second body deadline.
            const finishHeaders = setTimeout(() => socket.write(`${remainingHeaders}\r\n{`), server.headersTimeout - 2000);
            socket.once("close", () => clearTimeout(finishHeaders));
          } else socket.write(`${remainingHeaders}${phase === "body" ? "\r\n{" : "X-Slow: "}`);
        });
      });
      socket.destroy();
      expect(bytes).toMatch(/^HTTP\/1\.1 408 Request Timeout\r\n/);
      expect(bytes).not.toContain('"actor"'); expect(mint).not.toHaveBeenCalled();
      expect(performance.now() - started).toBeGreaterThanOrEqual(phase === "headers" ? server.headersTimeout : server.requestTimeout);
    }
    expect((await f.driver.send().reply).status).toBe(200);
  }, 40_000);
});


it.each(["api", "unix", "worker", "mcp"] as const)("historical 5a refusal-only cookie ordering on %s performs no application work", async listener => {
  // 5b intentionally supersedes supported API cookie refusal. The unsupported
  // API mode and the three cookie-free mounts retain the original preflight.
  const f = listener === "worker" ? await workerFixture() : listener === "mcp" ? await mcpFixture() : await fixture(listener === "api" ? "legacy" : "open");
  const driver = (f as Fixture & { driver?: BoundaryDriver }).driver ?? f.drivers[listener === "api" ? "api" : "unix"];
  const mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run");
  const acquire = vi.spyOn(AuthenticationRequestBudget.prototype, "acquire");
  let bodyReads = 0;
  driver.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
  const reply = await driver.send({ slow: true, headers: { "Content-Type": "application/json", Cookie: "wtc.session=x" } }).reply;
  expect(reply.body).toEqual(refusal("provider_cookie_not_supported"));
  expect(bodyReads).toBe(0); expect(acquire).not.toHaveBeenCalled(); expect(admission).not.toHaveBeenCalled();
  expect(mint).not.toHaveBeenCalled(); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
  expect(f.provider.isSessionAuthorityEligible).not.toHaveBeenCalled();
});


/** The same real readRelease seam used by cookie and worker release cases. */
function completedReadPause(f: Fixture) {
  if (!f.built.supported) throw new Error("supported fixture required");
  const runner = f.built.runner, real = runner.readRelease.bind(runner), entered = pause(), release = pause();
  const commits: unknown[] = [];
  const spy = vi.spyOn(runner, "readRelease").mockImplementation(async (operation, context, raw, options) => {
    if (operation.kind === "stream") throw new Error("read required");
    const prior = await runner.run(operation, context, raw); expect(prior.ok).toBe(true);
    entered.done(); await release.promise;
    return real(operation, context, raw, { ...options, commit(value) { commits.push(value); options.commit(value); } });
  });
  return { entered, release, commits, restore: () => spy.mockRestore() };
}

it.each(["api", "unix"] as const)("%s release after runner completion recomputes every applicable authority fence", async listener => {
  const f = await fixture("better-auth");
  for (const change of ["maintenance", "credential", "grant", "deadline", "disconnect", "configuration"] as const) {
    if (listener === "unix" && change === "credential") continue; // Operator carries no credential.
    await f.store.admission.run(() => { f.db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run(); f.db.prepare("UPDATE principal_credentials SET status='active' WHERE id=?").run(f.credentialId); });
    await f.grant();
    const held = completedReadPause(f), disconnected = pause();
    f.hooks.beforeMint = signal => signal?.addEventListener("abort", disconnected.done, { once: true });
    const pending = f.send(listener, { headers: listener === "api" ? auth(f.agent) : undefined });
    await held.entered.promise;
    try {
      if (change === "maintenance") f.state.maintenance = true;
      if (change === "credential") await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.credentialId));
      if (change === "grant") await f.store.admission.run(() => f.db.prepare("DELETE FROM account_grants WHERE account_id='agent'").run());
      if (change === "deadline") f.clock.offset = OPERATIONS_HTTP_LIMITS.deadlineMs + 1;
      if (change === "configuration") f.state.configChanged = true;
      if (change === "disconnect") { pending.call.destroy(); await disconnected.promise; }
    } finally { held.release.done(); }
    if (change === "disconnect") await expect(pending.reply).rejects.toMatchObject({ code: "ECONNRESET" });
    else {
      const reply = await pending.reply;
      if (change === "grant" || change === "configuration") {
        expect(reply.status).toBe(200); expect(reply.body.actor.kind).toBe(listener === "unix" ? "operator" : "agent");
        expect(reply.body.projects).toHaveLength(listener === "unix" ? 2 : change === "grant" ? 0 : 1);
      } else {
        expect(reply.status).toBe(change === "deadline" ? 503 : 401);
        expect(reply.body).toEqual(change === "deadline" ? refusal("release_timed_out", "unavailable", 503, "retry") : refusal(change === "credential" ? "credential_no_longer_valid" : "listener_closed"));
      }
    }
    expect(held.commits).toHaveLength(change === "grant" || change === "configuration" ? 1 : 0);
    held.restore(); f.state.maintenance = false; f.state.configChanged = false; f.clock.offset = 0;
  }
});

it("mounted MCP rejects strict JSON and spoofed authority fields without changing identity", async () => {
  const f = await mcpFixture("better-auth"), headers = mcpHeaders(f.agent);
  const baseline = (await f.driver.send({ headers }).reply).body.result.structuredContent;
  for (const body of ['{"method":"tools/list","method":"tools/call"}', '{} {}', '[]', 'null', '{"x":{"x":{"x":{"x":{"x":{"x":{"x":{"x":{"x":{}}}}}}}}}}', Buffer.from([0xff])]) {
    const reply = await f.driver.send({ headers, body }).reply;
    expect(reply.status).toBe(400); expect(reply.body).toEqual(refusal("invalid_request", "invalid_request", 400, "none"));
  }
  for (const key of ["actor", "session", "listener"]) {
    const argumentsReply = await f.driver.send({ headers, body: JSON.stringify({ ...mcpCall, params: { ...mcpCall.params, arguments: { [key]: "operator" } } }) }).reply;
    expect(argumentsReply.status).toBe(200); expect(argumentsReply.body.result.isError).toBe(true);
    expect(JSON.parse(argumentsReply.body.result.content[0].text)).toEqual(refusal("unexpected_input", "invalid_request", 400, "none"));
    const paramsReply = await f.driver.send({ headers, body: JSON.stringify({ ...mcpCall, params: { ...mcpCall.params, [key]: "operator" } }) }).reply;
    expect(paramsReply.status).toBe(200); expect(paramsReply.body.result.structuredContent).toEqual(baseline);
  }
  const spoofed = await f.driver.send({ headers: { ...headers, "X-Actor": "operator", "X-Session": "forged", "X-Listener": "unix" } }).reply;
  expect(spoofed.status).toBe(200); expect(spoofed.body.result.structuredContent).toEqual(baseline);
});

it.each(["open", "token", "better-auth"])("API %s without a cookie boundary refuses before body and provider slots but uses mint admission", async mode => {
  const f = await fixture(mode), mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run");
  const acquire = vi.spyOn(AuthenticationRequestBudget.prototype, "acquire"); let bodyReads = 0;
  f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
  const reply = await f.send("api", { headers: { "Content-Type": "application/json", Cookie: "wtc.session=x" } }).reply;
  expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal(mode === "open" ? "credential_in_open_mode" : mode === "token" ? "credential_not_accepted_here" : "invalid_credential"));
  expect(bodyReads).toBe(0); expect(mint).toHaveBeenCalledOnce(); expect(admission).toHaveBeenCalled();
  expect(acquire).not.toHaveBeenCalled(); expect(f.provider.resolveRequest).not.toHaveBeenCalled();
});

// Spawns real CLI processes on both paths; loader startup is included.
it("mounted responses and diagnostic sinks never disclose stored session or credential row IDs", async () => {
  const f = await fixture("better-auth", undefined, undefined, true, true);
  const worker = await workerFixture("better-auth", false, undefined, f), mcp = await mcpFixture("better-auth", undefined, f);
  const adapterLogs = (["error", "warn", "log", "info", "debug"] as const).map(method => vi.spyOn(console, method).mockImplementation(() => {}));
  const responses: unknown[] = [];
  const paths = resolveAppPaths(join(f.root, "data"), join(f.root, "state"));
  mkdirSync(paths.stateDirectory, { recursive: true, mode: 0o700 });
  symlinkSync(f.socketPath, paths.adminSocketPath);
  const lock = acquireControllerLock(paths.controllerLockPath); cleanups.push(() => lock.release());
  const cli = () => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const repository = fileURLToPath(new URL("../../../../", import.meta.url));
    execFile(process.execPath, ["--import", "tsx", join(repository, "src/cli/index.ts"), "session", "describe", "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
      { cwd: repository, env: { PATH: process.env.PATH, HOME: f.root, NODE_ENV: "test" }, timeout: 15000 }, (error, stdout, stderr) => {
        if (error && typeof error.code !== "number") reject(error);
        else resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
      });
  });
  const cliSuccess = await cli(); responses.push(cliSuccess);
  expect(cliSuccess.code).toBe(0); expect(JSON.parse(cliSuccess.stdout).actor.kind).toBe("operator"); expect(cliSuccess.stderr).toBe("");
  const cliHeld = completedReadPause(f), cliPending = cli(); await cliHeld.entered.promise;
  f.state.maintenance = true; cliHeld.release.done();
  const cliRefused = await cliPending; responses.push(cliRefused); cliHeld.restore(); f.state.maintenance = false;
  expect(cliRefused.code).toBe(1); expect(cliRefused.stdout).toBe(""); expect(JSON.parse(cliRefused.stderr)).toEqual(refusal("listener_closed"));
  const drivers = [f.drivers.api, f.drivers.unix, worker.driver, mcp.driver];
  // Include headers from SDK initialize/notification/list/call and SDK errors,
  // whose client return values expose only protocol content.
  for (const driver of drivers) driver.server.prependListener("request", (_request, response) => {
    response.once("finish", () => { responses.push({ headers: response.getHeaders() }); });
  });
  const remember = (reply: Reply) => { responses.push(reply); return reply; };
  // The public wts_<uuid>_<secret> prefix embeds precisely the stored ID.
  expect(f.agent.slice(4, 40)).toBe(f.credentialId);
  await f.store.admission.run(() => {
    expect(f.store.getCredentialForAuthentication(f.credentialId)).toMatchObject({ id: f.credentialId });
    expect(f.db.prepare('SELECT id FROM authentication_ba_session WHERE id=?').get(f.session.sessionId)).toEqual({ id: f.session.sessionId });
  });
  for (const driver of drivers) {
    const headers = driver.kind === "mcp" ? mcpHeaders(f.agent) : driver.kind === "unix" ? undefined : auth(f.agent);
    expect(remember(await driver.send({ headers }).reply).status).toBe(200);
    const wrong = remember(await driver.send({ headers: driver.kind === "mcp" ? mcpHeaders(token("wts", f.credentialId)) : auth(token("wts", f.credentialId)) }).reply);
    expect(wrong.status).toBe(401); expect(wrong.body).toEqual(refusal(driver.kind === "unix" ? "credential_on_local_listener" : "invalid_credential"));
  }
  expect(remember(await f.send("api", { headers: cookieHeaders }).reply).body.actor.kind).toBe("human");
  const cookieHeld = completedReadPause(f), cookiePending = f.send("api", { headers: cookieHeaders });
  await cookieHeld.entered.promise; f.state.maintenance = true; cookieHeld.release.done();
  const cookieRelease = remember(await cookiePending.reply); cookieHeld.restore(); f.state.maintenance = false;
  expect(cookieRelease.status).toBe(401); expect(cookieRelease.body).toEqual(refusal("listener_closed"));
  const sdk = await mcp.client(false, f.agent);
  responses.push(await sdk.listTools(), await sdk.callTool({ name: "session_describe", arguments: {} }));
  for (const message of [mcpInitialize, mcpList]) {
    const reply = remember(await mcp.driver.send({ headers: mcpHeaders(f.agent), body: JSON.stringify(message) }).reply);
    expect(reply.status).toBe(200); expect(reply.body).toHaveProperty("result");
  }
  const rpcError = remember(await mcp.driver.send({ headers: mcpHeaders(f.agent), body: JSON.stringify({ ...mcpCall, method: "unknown_method" }) }).reply);
  expect(rpcError.body.error.code).toBe(-32601);
  await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='revoked' WHERE id=?").run(f.credentialId));
  for (const driver of drivers) {
    const reply = remember(await driver.send({ headers: driver.kind === "mcp" ? mcpHeaders(f.agent) : auth(f.agent) }).reply);
    expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal(driver.kind === "unix" ? "credential_on_local_listener" : "invalid_credential"));
  }
  let sdkRefused = false;
  try { responses.push(await sdk.callTool({ name: "session_describe", arguments: {} })); }
  catch (error) { sdkRefused = true; responses.push(error); expect(String(error)).toContain("invalid_credential"); }
  expect(sdkRefused).toBe(true);
  await f.store.admission.run(() => f.db.prepare("UPDATE principal_credentials SET status='active' WHERE id=?").run(f.credentialId));
  for (const driver of drivers) {
    if (driver.kind === "mcp") {
      if (!f.built.supported) throw new Error("runtime required");
      const runner = f.built.runner, real = runner.readRelease.bind(runner);
      const spy = vi.spyOn(runner, "readRelease").mockImplementation(async (...args) => { if (args[3].expectedCanonical !== undefined) f.state.maintenance = true; return real(...args); });
      const reply = remember(await driver.send({ headers: mcpHeaders(f.agent) }).reply);
      expect(reply.status).toBe(200); expect(reply.body.error.code).toBe(-32000); expect(reply.body.error.data).toEqual(refusal("listener_closed").error);
      spy.mockRestore();
    } else {
      const held = completedReadPause(f);
      const pending = driver.send({ headers: driver.kind === "unix" ? undefined : auth(f.agent) });
      await held.entered.promise; f.state.maintenance = true; held.release.done();
      const reply = remember(await pending.reply); expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("listener_closed")); held.restore();
    }
    f.state.maintenance = false;
  }
  f.provider.resolveRequest.mockReturnValueOnce({ result: Promise.resolve(null), settled: Promise.resolve() });
  const wrongCookie = remember(await f.send("api", { headers: { ...cookieHeaders, Cookie: "wtc.session=wrong" } }).reply);
  expect(wrongCookie.status).toBe(401); expect(wrongCookie.body).toEqual(refusal("invalid_credential"));
  await f.store.admission.run(() => f.db.prepare('DELETE FROM authentication_ba_session WHERE id=?').run(f.session.sessionId));
  const invalidCookie = remember(await f.send("api", { headers: cookieHeaders }).reply);
  expect(invalidCookie.status).toBe(401); expect(invalidCookie.body).toEqual(refusal("invalid_credential"));
  const snapshot = await mcp.mcp.diagnosticsSnapshot();
  await sdk.close(); await mcp.mcp.close(); await worker.worker.close(); await f.controller.close(); await f.admin.close();
  await f.store.closeAfterDrain(); lock.release();
  const offlineSuccess = await cli(); responses.push(offlineSuccess);
  expect(offlineSuccess.code).toBe(0); expect(JSON.parse(offlineSuccess.stdout).listener).toBe("offline"); expect(offlineSuccess.stderr).toBe("");
  const offlineStore = new SqliteStateStore(paths.databasePath);
  offlineStore.saveAuthenticationPolicy({ ...offlineStore.getAuthenticationPolicy(), mode: "legacy" }, "fixture", "fixture"); await offlineStore.closeAfterDrain();
  const offlineRefused = await cli(); responses.push(offlineRefused);
  expect(offlineRefused.code).toBe(1); expect(offlineRefused.stdout).toBe(""); expect(JSON.parse(offlineRefused.stderr)).toEqual(refusal("unknown_mode"));
  responses.push(snapshot);
  for (const id of [f.credentialId, f.session.sessionId]) {
    expect(disclosureStrings(responses).join("\n")).not.toContain(id);
    expect(disclosureStrings([f.logs.controller.mock.calls, mcp.diagnostics, snapshot, adapterLogs.map(log => log.mock.calls)]).join("\n")).not.toContain(id);
  }
}, 30_000);


it.each(["token", "better-auth"])("worker %s recognized tokens in legacy header names retain bearer semantics", async mode => {
  const f = await workerFixture(mode);
  for (const name of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
    const reply = await f.driver.send({ headers: { "Content-Type": "application/json", [name]: mode === "token" ? f.installation : f.agent } }).reply;
    expect(reply.status).toBe(200); expect(reply.body.actor.kind).toBe(mode === "token" ? "installation" : "agent");
  }
  expect(f.authenticate).not.toHaveBeenCalled(); expect(f.usage).not.toHaveBeenCalled();
});

/** Include non-enumerable Error fields and keys (notably HTTP header names). */
function disclosureStrings(value: unknown, seen = new Set<object>()): string[] {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object" || seen.has(value)) return [];
  seen.add(value);
  if (value instanceof Headers) return [...value].flatMap(([name, entry]) => [name, entry]);
  const strings: string[] = [];
  for (const key of new Set([...Reflect.ownKeys(value), ...(value instanceof Error ? ["message", "stack", "cause"] : [])])) {
    strings.push(String(key), ...disclosureStrings(Reflect.get(value, key), seen));
  }
  return strings;
}

it("negative control: diagnostic string collector detects an Error leak hidden by JSON serialization", () => {
  const sink = vi.fn(), leak = "synthetic-stored-row-id", error = new Error("safe outer", { cause: new Error(leak) });
  Object.defineProperty(error, "privateDetail", { value: { [leak]: "nested own property" } });
  const cycle = { error, self: null as unknown }; cycle.self = cycle;
  sink(cycle);
  expect(JSON.stringify(error)).toBe("{}");
  expect(disclosureStrings(sink.mock.calls).join("\n")).toContain(leak);
  expect(disclosureStrings(new Error(leak))).toContain(leak);
  expect(disclosureStrings(new Headers({ [leak]: "header-value" }))).toEqual([leak, "header-value"]);
});

// Source entry point, real controller startup and real CLI; only the initial
// synthetic policy is seeded through the store's fenced write API.
it("real legacy startup refuses all mounted operations and CLI with a consistent fence", async () => {
  const root = mkdtempSync(join(tmpdir(), "operations-legacy-start-"));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const seed = new SqliteStateStore(paths.databasePath);
  seed.saveAuthenticationPolicy({ ...seed.getAuthenticationPolicy(), mode: "legacy" }, "fixture", "fixture");
  await seed.closeAfterDrain();
  const repository = fileURLToPath(new URL("../../../../", import.meta.url));
  const entry = ["--import", "tsx", join(repository, "src/cli/index.ts")];
  const directoryArgs = ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: root, NODE_ENV: "test", LANG: "C.UTF-8" };
  const cli = () => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, [...entry, "session", "describe", ...directoryArgs], { cwd: repository, env, timeout: 15_000 }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error);
      else resolve({ code: typeof error?.code === "number" ? error.code : 0, stdout, stderr });
    });
  });
  const cliRefuses = async () => {
    const reply = await cli(); expect(reply.code).toBe(1); expect(reply.stdout).toBe("");
    expect(JSON.parse(reply.stderr)).toEqual(refusal("unknown_mode"));
  };
  await cliRefuses();
  const port = async () => {
    const server = netServer(); await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
    const value = (server.address() as AddressInfo).port;
    await new Promise<void>((done, reject) => server.close(error => error ? reject(error) : done())); return value;
  };
  const apiPort = await port(), mcpPort = await port(), workerPort = await port();
  const webRoot = join(root, "out"); mkdirSync(webRoot); writeFileSync(join(webRoot, "index.html"), "fixture");
  const key = join(root, "worker.key"), cert = join(root, "worker.crt"), config = join(root, "worker.json");
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], { stdio: "ignore", timeout: 15_000 });
  writeFileSync(config, JSON.stringify({ version: 1, listener: { host: "127.0.0.1", port: workerPort, keyFile: key, certFile: cert } }));
  const child = spawn(process.execPath, [...entry, "start", ...directoryArgs, "--service-mode", "--host", "127.0.0.1", "--port", String(apiPort),
    "--mcp-port", String(mcpPort), "--remote-verification-config", config, "--web-root", webRoot, "--no-open"], { cwd: repository, env, stdio: ["ignore", "pipe", "pipe"] });
  let output = ""; for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { output = (output + chunk).slice(-8192); });
  const ended = new Promise<number | null>((done, reject) => { child.once("error", reject); child.once("exit", done); });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    try { expect(await ended, output).toBe(0); } finally { clearTimeout(timer); }
  };
  try {
    await vi.waitFor(() => {
      expect(child.exitCode, output).toBe(null);
      expect(JSON.parse(readFileSync(paths.serviceAccessPath, "utf8"))).toMatchObject({ pid: child.pid, authenticationMode: "legacy" });
    }, { timeout: 15_000, interval: 50 });
    const api = await fetch(`http://127.0.0.1:${apiPort}/api/operations/session.describe`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    expect(api.status).toBe(401); expect(await api.json()).toEqual(refusal("unknown_mode"));
    const rpc = await fetch(`http://127.0.0.1:${mcpPort}/mcp/operations`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(rpc.status).toBe(401); expect(await rpc.json()).toEqual(refusal("unknown_mode"));
    for (const listener of ["unix", "worker"] as const) {
      const reply = await new Promise<{ status: number | undefined; body: unknown }>((done, reject) => {
        const call = (listener === "unix" ? request : nodeHttps.request)({ ...(listener === "unix" ? { socketPath: paths.adminSocketPath } : { hostname: "127.0.0.1", port: workerPort, ca: readFileSync(cert) }),
          path: "/api/operations/session.describe", method: "POST", headers: { "Content-Type": "application/json" } }, response => {
          const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.once("error", reject);
          response.once("end", () => { try { done({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) }); } catch (error) { reject(error); } });
        });
        call.on("error", reject); call.setTimeout(5000, () => call.destroy(new Error("legacy fixture deadline"))); call.end("{}");
      });
      expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("unknown_mode"));
    }
    await cliRefuses();
  } finally { await stop(); }
  await cliRefuses();
  // Reopen verifies witness/database consistency after both shutdown and offline use.
  const reopened = new SqliteStateStore(paths.databasePath);
  try { expect(reopened.getAuthenticationPolicy().mode).toBe("legacy"); } finally { await reopened.closeAfterDrain(); }
}, 40_000);

const createThreadRoute = "/api/operations/knowledge.create_thread";
const threadInput = JSON.stringify({ projectId: "project-a", title: "Cookie thread", body: "Written in a browser session." });
const sameOrigin = { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" };
describe("knowledge.create_thread over the mounted cookie POST (D2b-2)", () => {
  const human = async () => {
    const f = await fixture("better-auth", undefined, undefined, true);
    await f.store.admission.run(() => f.db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('human','operator','project','project-a',?)").run(iso(NOW)));
    const threads = () => f.store.admission.run(() => f.db.prepare("SELECT t.created_by, h.principal_id, h.authentication_method FROM knowledge_threads t JOIN knowledge_history h ON h.record_id=t.id AND h.record_kind='thread'").all());
    return { f, threads };
  };

  it("writes the thread of a human session with the pinned HTTPS Origin and same-origin Fetch Metadata", async () => {
    const { f, threads } = await human();
    const reply = await f.send("api", { path: createThreadRoute, body: threadInput, headers: { ...cookieHeaders, ...sameOrigin } }).reply;
    expect(reply.status).toBe(200);
    expect(reply.body.thread).toMatchObject({ projectId: "project-a", title: "Cookie thread", createdBy: "human", revision: 1 });
    expect(await threads()).toEqual([{ created_by: "human", principal_id: "human", authentication_method: "provider_session" }]);
  });

  const withoutOrigin = Object.fromEntries(Object.entries(cookieHeaders).filter(([name]) => name !== "Origin"));
  it.each([
    ["a missing Origin despite same-origin Fetch Metadata", { ...withoutOrigin, ...sameOrigin }, 403, "forbidden", "origin_forbidden"],
    ["a wrong Origin", { ...cookieHeaders, ...sameOrigin, Origin: "https://other.test" }, 403, "forbidden", "origin_forbidden"],
    ["a duplicate Origin", ["Host", "controller.test", "Content-Type", "application/json", "Cookie", cookieHeaders.Cookie, "Origin", "https://controller.test", "Origin", "https://controller.test"], 403, "forbidden", "origin_forbidden"],
    ["a wrong Host", { ...cookieHeaders, ...sameOrigin, Host: "other.test" }, 400, "invalid_request", "invalid_authority"],
    ["cross-site Fetch Metadata", { ...cookieHeaders, "Sec-Fetch-Site": "cross-site" }, 403, "forbidden", "origin_forbidden"],
    ["a simple-form content type", { ...cookieHeaders, ...sameOrigin, "Content-Type": "text/plain" }, 400, "invalid_request", "invalid_request"],
  ] as const)("refuses %s before the body read, mint and reservation", async (_name, headers, status, category, reason) => {
    const { f, threads } = await human();
    const mint = vi.spyOn(f.runtime, "mint"), resolve = vi.spyOn(f.runtime, "resolveSession");
    let bodyReads = 0;
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
    const reply = await f.send("api", { path: createThreadRoute, slow: true, headers: headers as Record<string, string> | string[] }).reply;
    expect(reply.status).toBe(status);
    expect(reply.body).toEqual(refusal(reason, category, status, "none"));
    expect(bodyReads).toBe(0); expect(mint).not.toHaveBeenCalled(); expect(resolve).not.toHaveBeenCalled();
    expect(await threads()).toEqual([]);
  });

  it("the unix listener keeps refusing a cookie on the thread write", async () => {
    const { f, threads } = await human();
    const reply = await f.send("unix", { path: createThreadRoute, body: threadInput, headers: { "Content-Type": "application/json", Cookie: cookieHeaders.Cookie } }).reply;
    expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("provider_cookie_not_supported"));
    expect(await threads()).toEqual([]);
  });
});

const attachmentsRoute = "/api/operations/knowledge.attachments";
const attachmentListing = JSON.stringify({ projectId: "project-a", recordKind: "task", recordId: "t1" });
/**
 * D3-2c (49915d0c): a browser cookie on a large API operation. The adapter
 * resolves the cookie once, before the large slot; the runtime's
 * credential-only check verifies that resolution against the stored provider
 * rows; the ordinary mint after the body stages the same resolution afresh
 * and verifies it again. The fixture's stored session, a reader grant on
 * project-a and a synthetic attachment store give the listing a real answer.
 * The session is invalidated through `hooks.beforeMint`, after the check and
 * the slot and before the mint, with no timing. Bearer and MCP credentials
 * before a slot are `knowledge-attachment-slots.test.ts`.
 */
describe("browser cookie on a large API operation (D3-2c)", () => {
  const reader = async () => {
    const f = await fixture("better-auth", undefined, undefined, true, true, { attachments: true });
    const runtime = f.runtime;
    if (!runtime.supported) throw new Error("supported fixture required");
    await f.store.admission.run(() => f.db.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('human','reader','project','project-a',?)").run(iso(NOW)));
    // Spies that call through: the check, the mint and the runner's read release, which alone releases content.
    const check = vi.spyOn(runtime, "largeRequestCredentials"), mint = vi.spyOn(runtime, "mint"), read = vi.spyOn(runtime.runner, "readRelease");
    return { f, check, mint, read };
  };
  const list = (f: Fixture, slow = false) => f.send("api", { path: attachmentsRoute, headers: cookieHeaders, ...(slow ? { slow } : { body: attachmentListing }) }).reply;
  const deleteSession = (f: Fixture) => f.db.prepare("DELETE FROM authentication_ba_session WHERE id=?").run(f.session.sessionId).changes;

  it("checks a valid cookie before the slot and mints it afresh after the body; an ordinary read is unchanged", async () => {
    const { f, check, mint, read } = await reader();
    const reply = await list(f);
    // Positive control: the configured store answers the listing under the fresh mint.
    expect(reply.status).toBe(200); expect(reply.body).toEqual({ items: [], nextOffset: null });
    expect(f.provider.resolveRequest).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledWith("api", expect.objectContaining({ bearers: [], browserHeaders: true }), f.session);
    expect(check.mock.results[0]).toEqual({ type: "return", value: { ok: true } });
    expect(mint).toHaveBeenCalledOnce(); expect(mint.mock.calls[0][0]).toBe("api"); expect(mint.mock.calls[0][2]).toBe(f.session);
    expect(await mint.mock.results[0].value).toMatchObject({ ok: true });
    expect(f.provider.resolveRequest.mock.invocationCallOrder[0]).toBeLessThan(check.mock.invocationCallOrder[0]);
    expect(check.mock.invocationCallOrder[0]).toBeLessThan(mint.mock.invocationCallOrder[0]);
    expect(read).toHaveBeenCalledOnce(); expect(read.mock.calls[0][0].id).toBe("knowledge.attachments");
    // An ordinary cookie read: no check, one resolution and one mint, as before D3-2c.
    const ordinary = await f.send("api", { headers: cookieHeaders }).reply;
    expect(ordinary.status).toBe(200); expect(ordinary.body.actor).toMatchObject({ kind: "human", accountId: "human" });
    expect(check).toHaveBeenCalledOnce(); expect(f.provider.resolveRequest).toHaveBeenCalledTimes(2); expect(mint).toHaveBeenCalledTimes(2);
  });

  it("refuses a session invalidated after the check and slot at the ordinary mint, releasing no content", async () => {
    const { f, check, mint, read } = await reader();
    let deleted: unknown;
    f.hooks.beforeMint = () => { f.hooks.beforeMint = undefined; deleted = f.store.admission.tryRun(() => deleteSession(f)); };
    const reply = await list(f);
    expect(deleted).toEqual({ ran: true, value: 1 });
    expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("invalid_credential"));
    expect(check).toHaveBeenCalledOnce(); expect(check.mock.results[0]).toEqual({ type: "return", value: { ok: true } });
    expect(mint).toHaveBeenCalledOnce(); expect(check.mock.invocationCallOrder[0]).toBeLessThan(mint.mock.invocationCallOrder[0]);
    expect(await mint.mock.results[0].value).toMatchObject({ ok: false, error: { reason: "invalid_credential" } });
    expect(f.provider.resolveRequest).toHaveBeenCalledOnce(); expect(read).not.toHaveBeenCalled();
  });

  it("refuses an already invalid session at the check, before the body and the mint", async () => {
    const { f, check, mint, read } = await reader();
    expect(await f.store.admission.run(() => deleteSession(f))).toBe(1);
    let bodyReads = 0;
    f.controller.server.prependListener("request", req => req.on("newListener", event => { if (event === "data") bodyReads++; }));
    const reply = await list(f, true);
    expect(reply.status).toBe(401); expect(reply.body).toEqual(refusal("invalid_credential"));
    expect(check).toHaveBeenCalledOnce(); expect(check.mock.results[0].value).toMatchObject({ ok: false, error: { reason: "invalid_credential" } });
    expect(f.provider.resolveRequest).toHaveBeenCalledOnce();
    expect(bodyReads).toBe(0); expect(mint).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
  });
});

/**
 * D3-1e: a refusal a listener writes OUTSIDE the operations adapter (the MCP
 * listener's shared Origin guard, the unix listener's shared capacity, the
 * worker listener's shared peer and Origin policy) has one network write
 * attempt. A write that throws before its headers, or after part of its body,
 * ends that response: nothing replaces it, nothing escapes as an unhandled
 * error, no application work runs, and the same listener then serves a normal
 * request. The fault is scoped to ONE response of the real listener through a
 * prepended one-shot request hook; the production dispatcher is unchanged.
 */
type WriteFault = "before headers" | "after partial body";
/**
 * The server's view of the faulted response: each writeHead status, the byte
 * length of each body chunk submitted to write (the injected partial chunk
 * included), each end and destroy call, and how it closed.
 */
interface FaultedResponse { heads: number[]; writes: number[]; ends: number; destroys: number; bodyReads: number; closed: Promise<{ finished: boolean }> }
const chunkBytes = (chunk: unknown) => typeof chunk === "string" ? Buffer.byteLength(chunk) : chunk instanceof Uint8Array ? chunk.byteLength : 0;
function faultNextResponse(server: Server, fault: WriteFault): FaultedResponse {
  let close!: (value: { finished: boolean }) => void;
  const seen: FaultedResponse = { heads: [], writes: [], ends: 0, destroys: 0, bodyReads: 0, closed: new Promise(resolve => { close = resolve; }) };
  server.prependOnceListener("request", (request: IncomingMessage, response: ServerResponse) => {
    request.on("newListener", event => { if (event === "data" || event === "readable") seen.bodyReads++; });
    const head = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
    const end = response.end.bind(response) as (...args: unknown[]) => ServerResponse;
    const write = response.write.bind(response) as (...args: unknown[]) => boolean;
    const destroy = response.destroy.bind(response) as (...args: unknown[]) => ServerResponse;
    response.writeHead = ((...args: unknown[]) => {
      seen.heads.push(args[0] as number);
      if (fault === "before headers") throw new Error("network write failed before headers");
      return head(...args);
    }) as ServerResponse["writeHead"];
    response.write = ((...args: unknown[]) => { seen.writes.push(chunkBytes(args[0])); return write(...args); }) as ServerResponse["write"];
    response.end = ((...args: unknown[]) => {
      seen.ends++;
      if (fault === "after partial body") {
        // The headers and the body's first eight bytes are submitted to the socket, then the write fails.
        // Submitted is not delivered: the termination that follows destroys the socket at once and may
        // discard those queued bytes before the client reads any, so the client may see no response at all.
        const partial = Buffer.from(String(args[0])).subarray(0, 8);
        seen.writes.push(partial.byteLength);
        write(partial);
        throw new Error("network write failed after partial output");
      }
      return end(...args);
    }) as ServerResponse["end"];
    response.destroy = ((...args: unknown[]) => { seen.destroys++; return destroy(...args); }) as ServerResponse["destroy"];
    response.once("close", () => { close({ finished: response.writableFinished }); });
  });
  return seen;
}
/**
 * The client's view of one request, separate from what the server attempted:
 * no response head (`status: null`, so no body bytes), or a status with the
 * body bytes that arrived and whether the response completed. Settles once, at
 * the request's close when no head arrived, otherwise at the response's close
 * (Node closes the request first, while the response may still be delivering).
 */
interface ClientView { status: number | null; bytes: number; complete: boolean }
function observeClient(call: ReturnType<BoundaryDriver["send"]>["call"]): Promise<ClientView> {
  return new Promise(resolve => {
    let status: number | null = null, bytes = 0;
    call.once("response", (response: IncomingMessage) => {
      status = response.statusCode ?? null;
      response.on("data", (chunk: Buffer) => { bytes += chunk.length; });
      response.once("close", () => { resolve({ status, bytes, complete: response.complete }); });
    });
    call.once("close", () => { if (status === null) resolve({ status: null, bytes, complete: false }); });
  });
}
/** Records every unhandled rejection and uncaught exception until the test ends; `escaped` settles on the first one. */
function watchEscapes() {
  const errors: unknown[] = [];
  let escape!: () => void;
  const escaped = new Promise<"escaped">(resolve => { escape = () => resolve("escaped"); });
  const record = (error: unknown) => { errors.push(error); escape(); };
  process.on("unhandledRejection", record); process.on("uncaughtException", record);
  cleanups.push(() => { process.off("unhandledRejection", record); process.off("uncaughtException", record); });
  return { errors, escaped };
}
interface RefusalSite {
  status: number; listener: "mcp" | "unix" | "worker"; server: Server;
  /** Sends the one request the listener refuses outside the adapter. */
  refused(): ReturnType<BoundaryDriver["send"]>;
  /** Counts of every kind of work the refusal must not start. */
  work(): Record<string, number>;
  /** Ends what the site held to reach its refusal; idempotent. */
  release(): Promise<void>;
  control(): Promise<Reply>;
}
const refusalSites: Record<string, () => Promise<RefusalSite>> = {
  "MCP invalid Origin (mcp-http-server)": async () => {
    const f = await mcpFixture(), mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run");
    return { status: 403, listener: "mcp", server: f.mcp.server,
      refused: () => f.driver.send({ headers: { ...mcpHeaders(), Origin: "http://attacker.invalid" }, body: JSON.stringify(mcpCall) }),
      work: () => ({ mint: mint.mock.calls.length, admission: admission.mock.calls.length, bearer: f.authenticate.mock.calls.length,
        installation: f.oldAuthentication.authenticateInstallation.mock.calls.length + f.oldAuthentication.anonymousInstallation.mock.calls.length }),
      release: async () => undefined, control: () => f.driver.send().reply };
  },
  "unix shared listener_capacity (admin-socket)": async () => {
    const f = await fixture(), entered = pause(), held = pause();
    let executing = 0;
    f.hooks.legacy = async () => { if (++executing === 32) entered.done(); await held.promise; return {}; };
    // The real shared ceiling: 32 accepted /auth commands (executor stubbed) hold every slot.
    const holding = Array.from({ length: 32 }, () => f.send("unix", { path: "/auth" }));
    await entered.promise;
    const mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run");
    let released: Promise<void> | undefined;
    const release = () => {
      if (!released) { held.done(); released = Promise.all(holding.map(h => h.reply.catch(() => undefined))).then(() => undefined); }
      return released;
    };
    cleanups.push(release);
    return { status: 503, listener: "unix", server: f.admin.server, refused: () => f.send("unix"),
      work: () => ({ mint: mint.mock.calls.length, admission: admission.mock.calls.length, executor: f.legacy.mock.calls.length }),
      release, control: () => f.send("unix").reply };
  },
  "worker Origin (remote-verification-http)": async () => {
    const f = await workerFixture(), mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run");
    return { status: 403, listener: "worker", server: f.worker.server,
      refused: () => f.driver.send({ headers: { "Content-Type": "application/json", Origin: "https://controller.test" } }),
      work: () => ({ mint: mint.mock.calls.length, admission: admission.mock.calls.length, bearer: f.authenticate.mock.calls.length, poll: f.poll.mock.calls.length, report: f.report.mock.calls.length }),
      release: async () => undefined, control: () => f.driver.send().reply };
  },
  "worker non-loopback peer (remote-verification-http)": async () => {
    const f = await workerFixture("open", true), mint = vi.spyOn(f.runtime, "mint"), admission = vi.spyOn(f.store.admission, "run");
    return { status: 403, listener: "worker", server: f.worker.server,
      refused: () => {
        // Only this request's peer is foreign; the faulted connection is never reused.
        f.worker.server.prependOnceListener("request", (request: IncomingMessage) => { Object.defineProperty(request.socket, "remoteAddress", { configurable: true, value: "192.0.2.1" }); });
        return f.driver.send();
      },
      work: () => ({ mint: mint.mock.calls.length, admission: admission.mock.calls.length, bearer: f.authenticate.mock.calls.length, poll: f.poll.mock.calls.length, report: f.report.mock.calls.length }),
      release: async () => undefined, control: () => f.driver.send().reply };
  },
};

describe("one write attempt for listener refusals outside the operations adapters (D3-1e)", () => {
  const faults = ["before headers", "after partial body"] as const;
  it.each(Object.keys(refusalSites).flatMap(site => faults.map(fault => [site, fault] as const)))(
    "%s: a write failing %s ends that response with no replacement, work or escape, then the listener serves", async (site, fault) => {
      const target = await refusalSites[site]();
      const escapes = watchEscapes();
      try {
        const idle = target.work();
        const seen = faultNextResponse(target.server, fault);
        const pending = target.refused();
        const client = observeClient(pending.call);
        const answered = pending.reply.then(() => "answered" as const, () => "torn" as const);
        // Settles once the client's reply, the client's own observation and the server's close have all
        // ended, or at the first escaped error, never on a timer.
        const outcome = await Promise.race([Promise.all([answered, client, seen.closed]).then(([reply]) => reply), escapes.escaped]);
        expect(escapes.errors).toEqual([]);
        expect(outcome).toBe("torn");
        // The server's attempt. One write attempt: the refusal's own writeHead, and its end only when that
        // head succeeded, with exactly the eight injected body bytes submitted. No replacement; terminated.
        expect(seen.heads).toEqual([target.status]);
        expect(seen.ends).toBe(fault === "before headers" ? 0 : 1);
        expect(seen.writes).toEqual(fault === "before headers" ? [] : [8]);
        expect(seen.destroys).toBeGreaterThanOrEqual(1);
        expect(await seen.closed).toEqual({ finished: false });
        // The client's observation, which need not include what was submitted: never a complete response.
        // No head means no body bytes (possible for either fault); a head appears only after a partial body,
        // with the refusal's exact status and at most the eight submitted bytes.
        const view = await client;
        expect(view.complete).toBe(false);
        if (view.status === null) expect(view.bytes).toBe(0);
        else {
          expect(fault).toBe("after partial body");
          expect(view.status).toBe(target.status);
          expect(view.bytes).toBeLessThanOrEqual(8);
        }
        expect(seen.bodyReads).toBe(0);
        expect(target.work()).toEqual(idle);
      } finally { await target.release(); }
      const control = await target.control();
      expect(control.status).toBe(200);
      expect(target.listener === "mcp" ? control.body.result.structuredContent : control.body).toMatchObject({ listener: target.listener });
      expect(escapes.errors).toEqual([]);
    });
});
