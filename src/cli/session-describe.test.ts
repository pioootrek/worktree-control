// test-tier: heavy (child processes, network listeners)
import * as fs from "node:fs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Writable } from "node:stream";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createBoundaryDriver } from "../server/modules/operations/http-boundary-driver";
import { createRemoteVerificationServer } from "../server/transports/remote-verification-http";
import { createMcpControllerServer } from "../server/mcp-http-server";
import { IdentityService } from "../server/modules/identity";
import type { ControlService } from "../server/control-service";
import type { AddressInfo } from "node:net";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as adminSocket from "../server/admin-socket";
import * as backups from "../server/modules/backups";
import * as closeOwnership from "../server/bootstrap/offline-store-ownership";
import * as locks from "../server/controller-lock";
import * as stores from "../server/sqlite-store";
import * as offline from "../server/bootstrap/offline-operations-runtime";
import * as ownership from "../server/bootstrap/authentication-administration";
import { AuthenticationRequestBudget } from "../server/bootstrap/authentication-request-budget";
import { buildOperationsRuntime } from "../server/bootstrap/operations-runtime";
import { listenAdminSocket } from "../server/admin-socket";
import { AuthenticationService, providerAdminErrorBody } from "../server/modules/authentication";
import { assertBackupHandoffCompleted } from "../server/modules/backups";
import { recordHash } from "../server/modules/backups/records";
import { createFencedAt49 } from "../server/infrastructure/sqlite/fixtures/released-schema";
import { OwnedSqliteDatabase } from "../server/infrastructure/sqlite/owned-database";
import { ownedFixtureDatabase } from "../server/unmanaged-sqlite-fixture";
import { hash, token, presentedBearer, none } from "../server/modules/operations/adapters/credential-verifier-fixture";
import { FRESH_LOGIN_WINDOW_MS, type AccountCreateResult, type AccountDisableResult, type AccountGetResult, type AccountListResult } from "../shared/contracts/operations";
import { createProviderWorld } from "../server/modules/operations/adapters/provider-session-fixture";
import { sessionDescribe } from "../server/modules/operations";
import { resolveAppPaths } from "../server/paths";
import { SystemGitWorktreeReader } from "../server/git-worktrees";
import { createSessionDescribeOutput, createThreadsCreateOutput, isAccountMutation, isRoleMutation, parseAccountCommand, parseProjectsCommand, parseRoleCommand, runAccountCommand, parseThreadsCreateCommand, readThreadBody, runProjectsCommand, runRoleCommand, runSessionDescribe, runThreadsCreateCommand, THREAD_BODY_FILE_BYTES,
  knowledgeOperationResponseBytes, OPERATIONS_RESPONSE_BYTES, runKnowledgeOperation, type KnowledgeOperationCommandName } from "./session-describe";
import { loadAttachmentLimits } from "../server/modules/knowledge";
import { knowledgeAttachmentNames } from "../shared/contracts/knowledge-attachment-operations";
import { PassThrough, Readable } from "node:stream";
import { initializeOperationRetention } from "../server/bootstrap/operation-retention";

vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));

const RealStore = stores.SqliteStateStore;
const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const close of cleanup.splice(0).reverse()) await close(); });
const operationError = (reason: string, category = "unavailable", retry = "none", status = 503) => ({ category, status, reason, retry, effect: null });
function fixture(mode = "token") {
  const root = mkdtempSync(join(tmpdir(), "cli-session-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  const store = new stores.SqliteStateStore(paths.databasePath);
  store.saveAuthenticationPolicy({ ...store.getAuthenticationPolicy(), mode: mode as "token" }, "fixture", "fixture");
  store.close();
  const lines: string[] = [], write = (line: string) => { lines.push(line); };
  return { root, paths, lines, write, run: () => runSessionDescribe(["describe"], paths, write) };
}
function owner(f: ReturnType<typeof fixture>) {
  const lock = locks.acquireControllerLock(f.paths.controllerLockPath);
  cleanup.push(() => lock.release()); return lock;
}
/**
 * Observes the entry points' ordinary opening, `SqliteStateStore.open(path, lock)`:
 * every call is forwarded to the real static with its own path and the real
 * controller lock, and the store it returns opens under strict admission (core SQL
 * outside an admitted phase is refused). `opened` lists the stores that opened;
 * `open` counts every attempt, including a refused one.
 */
function observe() {
  const opened: stores.SqliteStateStore[] = [];
  const realOpen = RealStore.open.bind(RealStore);
  const open = vi.spyOn(RealStore, "open").mockImplementation((path, lock, connectionOptions) => {
    const store = realOpen(path, lock, { ...connectionOptions, admission: "strict" });
    opened.push(store); return store;
  });
  const acquire = vi.spyOn(locks, "acquireControllerLock");
  return { opened, open, acquire };
}
const options = (store: stores.SqliteStateStore, mode: string) => ({ store, activeMode: mode, now: Date.now,
  logs: { controller: vi.fn() }, projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } }, requestBudget: new AuthenticationRequestBudget(16, 4), provider: null,
  eligibility: { controllerEligible: () => true, providerSessionEligible: () => false }, listeners: { unix: () => true, api: () => true, worker: () => true, mcp: () => true } });

describe("session describe CLI mount", () => {
  it.each(["open", "token", "better-auth"])("offline %s writes the released DTO admitted, then closes before release", async mode => {
    const f = fixture(mode), seen = observe(), events: string[] = [];
    const legacy = vi.spyOn(AuthenticationService.prototype, "authenticateInstallation"), usage = vi.spyOn(RealStore.prototype, "recordCredentialUsed");
    const close = RealStore.prototype.close;
    vi.spyOn(RealStore.prototype, "close").mockImplementation(function (this: stores.SqliteStateStore) {
      expect(existsSync(f.paths.controllerLockPath)).toBe(true); events.push("closed"); close.call(this);
    });
    await runSessionDescribe(["describe"], f.paths, line => {
      // Real strict admission rejects reads outside a phase. isActive also confirms the actual write.
      seen.opened[0].getAuthenticationPolicy(); events.push("committed"); f.write(line);
    });
    expect(events).toEqual(["committed", "closed"]); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    const dto = JSON.parse(f.lines[0]);
    expect(dto).toMatchObject({ actor: { kind: "operator", accountId: null }, listener: "offline", mode, fullAuthority: true,
      freshLogin: { state: "exempt", validUntil: null } });
    expect(f.lines).toHaveLength(1); expect(seen.opened).toHaveLength(1);
    expect(seen.acquire.mock.calls.filter(([path]) => path === f.paths.controllerLockPath)).toHaveLength(1);
    expect(seen.acquire.mock.calls.filter(([path]) => path === `${f.paths.databasePath}.owner.lock`)).toHaveLength(1);
    expect(legacy).not.toHaveBeenCalled(); expect(usage).not.toHaveBeenCalled();
  });

  it("destroyed stdout is a failed admitted commit, then drains/closes before release", async () => {
    const f = fixture(), seen = observe(), build = offline.buildOfflineOperationsRuntime, events: string[] = [];
    let outcome: unknown;
    vi.spyOn(offline, "buildOfflineOperationsRuntime").mockImplementation(config => {
      const runtime = build(config);
      if (runtime.supported) {
        const release = runtime.runner.readRelease.bind(runtime.runner);
        vi.spyOn(runtime.runner, "readRelease").mockImplementation(async (...args) => {
          outcome = await release(...args); return outcome as Awaited<ReturnType<typeof release>>;
        });
      }
      return runtime;
    });
    const drain = RealStore.prototype.closeAfterDrain, close = RealStore.prototype.close;
    const drainSpy = vi.spyOn(RealStore.prototype, "closeAfterDrain").mockImplementation(async function (this: stores.SqliteStateStore) {
      expect(existsSync(f.paths.controllerLockPath)).toBe(true); events.push("drain"); await drain.call(this);
    });
    const closeSpy = vi.spyOn(RealStore.prototype, "close").mockImplementation(function (this: stores.SqliteStateStore) {
      expect(existsSync(f.paths.controllerLockPath)).toBe(true); events.push("close"); close.call(this);
    });
    const stdout = new Writable({ write(_chunk, _encoding, done) { done(); } });
    stdout.destroy();
    const io = createSessionDescribeOutput(stdout, new Writable({ write(_chunk, _encoding, done) { done(); } }), vi.fn());
    await expect(runSessionDescribe(["describe"], f.paths, line => {
      seen.opened[0].getAuthenticationPolicy(); events.push("write"); io.write(line);
    })).rejects.toMatchObject({ error: operationError("output_unavailable") });
    expect(outcome).toMatchObject({ status: "commit_failed", error: { reason: "release_commit_failed" } });
    expect(events).toEqual(["write", "drain", "close"]); expect(f.lines).toEqual([]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    drainSpy.mockRestore(); closeSpy.mockRestore();
    const reopened = new RealStore(f.paths.databasePath); await reopened.closeAfterDrain();
  });

  it("a malformed lock refuses offline_lock_unavailable before socket or store construction", async () => {
    const f = fixture(), seen = observe(), request = vi.spyOn(adminSocket, "requestAdminSocket");
    mkdirSync(f.paths.stateDirectory, { recursive: true, mode: 0o700 });
    writeFileSync(f.paths.controllerLockPath, "private malformed lock", { mode: 0o600 });
    await expect(f.run()).rejects.toMatchObject({ error: operationError("offline_lock_unavailable") });
    expect(request).not.toHaveBeenCalled(); expect(seen.open).not.toHaveBeenCalled();
    expect(seen.opened).toEqual([]); expect(f.lines).toEqual([]);
  });

  it("ordinary store opening keeps its fence refusal and releases the controller lock", async () => {
    const f = fixture(); rmSync(`${f.paths.databasePath}.security/witness.json`);
    const seen = observe();
    await expect(f.run()).rejects.toMatchObject({ code: "security_fence_recovery_required" });
    expect(seen.opened).toEqual([]); expect(seen.open).toHaveBeenCalledTimes(1);
    // The refused opening was the locked one: the real controller lock was passed through.
    expect(seen.open.mock.calls[0]?.[0]).toBe(f.paths.databasePath);
    const controller = seen.acquire.mock.calls.findIndex(([path]) => path === f.paths.controllerLockPath);
    expect(controller).toBeGreaterThanOrEqual(0);
    expect(seen.open.mock.calls[0]?.[1]).toBe(seen.acquire.mock.results[controller]?.value);
    expect(f.lines).toEqual([]); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  // Spawns the real CLI, including TypeScript loader startup.
  it("upgrade-required offline command preserves the diagnostic, never enables writes, and releases both locks", async () => {
    const f = fixture();
    rmSync(f.paths.dataDirectory, { recursive: true });
    createFencedAt49(f.paths.databasePath);
    const before = readFileSync(f.paths.databasePath), witness = readFileSync(`${f.paths.databasePath}.security/witness.json`);
    const enableWrites = vi.spyOn(OwnedSqliteDatabase.prototype, "enableWrites"), seen = observe();
    let refusal: unknown;
    try { await f.run(); } catch (error) { refusal = error; }
    expect(refusal).toMatchObject({ code: "upgrade_required", nextStep: "upgrade inspect" });
    expect(enableWrites).not.toHaveBeenCalled(); expect(seen.opened).toEqual([]); expect(f.lines).toEqual([]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    expect(existsSync(`${f.paths.databasePath}.owner.lock`)).toBe(false);
    const repository = fileURLToPath(new URL("../../", import.meta.url));
    const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", join(repository, "src/cli/index.ts"), "session", "describe",
        "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory], {
        cwd: repository, env: { PATH: process.env.PATH, HOME: f.root, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); }, 20_000);
      child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
      child.once("error", reject); child.once("close", code => { clearTimeout(timer); resolve({ code, stdout, stderr }); });
    });
    expect(result.code).toBe(1); expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toEqual({ code: "upgrade_required",
      error: "upgrade_required: This database requires an explicit offline upgrade before ordinary access. Next step: upgrade inspect.",
      nextStep: "upgrade inspect", state: "upgrade_needed" });
    expect(readFileSync(f.paths.databasePath)).toEqual(before);
    expect(readFileSync(`${f.paths.databasePath}.security/witness.json`)).toEqual(witness);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    expect(existsSync(`${f.paths.databasePath}.owner.lock`)).toBe(false);
  }, 40_000);

  it("legacy is refused by the boundary without output", async () => {
    const f = fixture("legacy");
    await expect(f.run()).rejects.toMatchObject({ error: operationError("unknown_mode", "unauthenticated", "reauthenticate", 401) });
    expect(f.lines).toEqual([]); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it.each(["open", "token", "better-auth"])("unix %s equals offline and API authority with exactly actor/listener differences", async mode => {
    const f = fixture(mode);
    const seeded = new stores.SqliteStateStore(f.paths.databasePath), secret = token(mode === "better-auth" ? "wts" : "wsi"), credentialId = secret.slice(4, 40);
    if (mode === "token") seeded.saveAuthenticationPolicy({ ...seeded.getAuthenticationPolicy(), token: {
      id: credentialId, prefix: secret.slice(0, 40), verifierHash: hash(secret), createdAt: new Date().toISOString(),
    } }, "fixture", "fixture");
    if (mode === "better-auth") {
      seeded.savePrincipal({ id: "fixture-agent", kind: "agent", status: "active" }, "fixture");
      seeded.saveCredential({ id: credentialId, principalId: "fixture-agent", kind: "agent_token", label: "fixture", tokenPrefix: secret.slice(0, 40),
        verifierHash: hash(secret), status: "active", expiresAt: null, createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null }, "fixture");
      ownedFixtureDatabase(seeded).prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)")
        .run("fixture-agent", "admin", "installation", null, new Date().toISOString());
    }
    seeded.close();
    await f.run(); const offlineDto = JSON.parse(f.lines.pop()!);
    const lock = owner(f), store = new stores.SqliteStateStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    const policy = options(store, mode), runtime = buildOperationsRuntime(policy);
    const legacy = vi.fn(); const server = await listenAdminSocket(f.paths.adminSocketPath, legacy, runtime);
    cleanup.push(() => server.close());
    const seen = observe(), record = readFileSync(f.paths.controllerLockPath, "utf8");
    const usage = vi.spyOn(store, "recordCredentialUsed");
    await f.run(); const unixDto = JSON.parse(f.lines[0]);
    expect(unixDto).toEqual({ ...offlineDto, listener: "unix" });
    if (runtime.supported) {
      const minted = await runtime.mint("api", mode === "open" ? none() : presentedBearer(secret), null, {}); if (!minted.ok) throw new Error("mint failed");
      const result = await runtime.runner.run(sessionDescribe, minted.context, {});
      expect(result).toMatchObject({ ok: true });
      if (result.ok) expect(result.value).toEqual({ ...unixDto,
        actor: { kind: mode === "better-auth" ? "agent" : "installation", accountId: mode === "better-auth" ? "fixture-agent" : null },
        listener: "api", fullAuthority: mode !== "better-auth",
        // admin is human-only (grantAllowed); an agent never inherits this stored role.
        installationPermissions: mode === "better-auth" ? [] : unixDto.installationPermissions,
        freshLogin: { state: mode === "better-auth" ? "unavailable" : "exempt", validUntil: null } });
    }
    const identity = new IdentityService(store);
    const worker = createRemoteVerificationServer({ allowLoopbackHttpFixture: true, operations: runtime });
    const mcpOptions = { service: { admission: store.admission } as unknown as ControlService,
      port: 0, accessToken: "fixture", identity, authentication: { mode: () => mode as "open", authenticateInstallation: vi.fn(), anonymousInstallation: vi.fn() }, operations: runtime };
    const mcp = createMcpControllerServer(mcpOptions);
    cleanup.push(() => worker.close(), () => mcp.close());
    await new Promise<void>(resolve => worker.server.listen(0, "127.0.0.1", resolve));
    await new Promise<void>(resolve => mcp.server.listen(0, "127.0.0.1", resolve));
    mcpOptions.port = (mcp.server.address() as AddressInfo).port;
    for (const listener of ["worker", "mcp"] as const) {
      const driver = createBoundaryDriver({ kind: listener, server: listener === "worker" ? worker.server : mcp.server,
        close: () => listener === "worker" ? worker.close() : mcp.close(), legacyPath: "/", acceptedCredentials: [] });
      const reply = await driver.send({ headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
        ...(mode === "open" ? {} : { Authorization: `Bearer ${secret}` }) } }).reply;
      expect(reply.status).toBe(200);
      const dto = listener === "mcp" ? reply.body.result.structuredContent : reply.body;
      expect(dto).toEqual({ ...unixDto, listener,
        actor: { kind: mode === "better-auth" ? "agent" : "installation", accountId: mode === "better-auth" ? "fixture-agent" : null },
        fullAuthority: mode !== "better-auth", installationPermissions: mode === "better-auth" ? [] : unixDto.installationPermissions,
        freshLogin: { state: mode === "better-auth" ? "unavailable" : "exempt", validUntil: null } });
    }
    expect(seen.opened).toEqual([]); expect(seen.acquire).toHaveBeenCalledTimes(1);
    expect(readFileSync(f.paths.controllerLockPath, "utf8")).toBe(record); expect(lock.held()).toBe(true);
    expect(legacy).not.toHaveBeenCalled(); expect(usage).not.toHaveBeenCalled();
    expect(JSON.stringify([f.lines, policy.logs.controller.mock.calls])).not.toContain(credentialId);
    expect(JSON.stringify([f.lines, policy.logs.controller.mock.calls])).not.toMatch(/sessionId|credentialId|verifierHash|last_used_at/);
  });

  it("better-auth human freshness differs exactly from the offline operator", async () => {
    const f = fixture("better-auth"), now = Date.now(), world = createProviderWorld({ now });
    const session = world.passwordLogin(world.account("fixture-human"));
    const store = new RealStore(f.paths.databasePath);
    store.humanAccounts().createHumanPrincipal({ id: "fixture-human", kind: "human", status: "active" }, "fixture");
    ownedFixtureDatabase(store).prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)")
      .run("fixture-human", "admin", "installation", null, new Date(now).toISOString());
    store.close(); await f.run(); const offlineDto = JSON.parse(f.lines[0]);
    const opened = new RealStore(f.paths.databasePath); cleanup.push(() => opened.closeAfterDrain());
    const runtime = buildOperationsRuntime({ ...options(opened, "better-auth"), now: () => now,
      eligibility: { controllerEligible: () => true, providerSessionEligible: () => true },
      provider: { providerId: "better-auth", reader: world.store, isSessionAuthorityEligible: () => true,
        resolveRequest: () => ({ result: Promise.resolve(null), settled: Promise.resolve() }) } });
    if (!runtime.supported) throw new Error("unsupported fixture");
    const minted = await runtime.mint("api", { ...none(), providerSession: { secret: "fixture-cookie" }, browserHeaders: true }, session, {});
    if (!minted.ok) throw new Error("human mint failed");
    const result = await runtime.runner.run(sessionDescribe, minted.context, {});
    expect(result).toMatchObject({ ok: true });
    if (result.ok) expect(result.value).toEqual({ ...offlineDto, actor: { kind: "human", accountId: "fixture-human" }, listener: "api", fullAuthority: false,
      freshLogin: { state: "satisfied", validUntil: new Date(now + FRESH_LOGIN_WINDOW_MS).toISOString() } });
    expect(JSON.stringify(f.lines)).not.toContain(session.sessionId);
  });

  it("legacy on the real unix listener refuses unknown_mode without fallback", async () => {
    const f = fixture("legacy"); owner(f); const store = new RealStore(f.paths.databasePath); cleanup.push(() => store.closeAfterDrain());
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime(options(store, "legacy")));
    cleanup.push(() => server.close()); const seen = observe();
    await expect(f.run()).rejects.toMatchObject({ error: operationError("unknown_mode", "unauthenticated", "reauthenticate", 401) });
    expect(seen.opened).toEqual([]); expect(seen.acquire).toHaveBeenCalledTimes(1); expect(f.lines).toEqual([]);
  });

  // The timeout variant waits for the real admin socket client deadline.
  it.each(["missing", "stale", "reset", "timeout", "maintenance", "release_not_eligible", "garbage", "oversize", "extra-field", "duplicate-key", "invalid-utf8", "wrong-status", "invalid-outcome", "depth", "c0"])(
    "lock taken: %s fails exactly, never opens a store or acquires ownership", async kind => {
      const f = fixture(); await f.run(); const dto = JSON.parse(f.lines.pop()!);
      const lock = owner(f), before = readFileSync(f.paths.controllerLockPath, "utf8");
      if (kind === "stale") {
        // Publish a real socket inode with no listener by moving it before close.
        const path = join(f.root, "listening.sock"), server = createNetServer();
        await new Promise<void>(resolve => server.listen(path, resolve)); renameSync(path, f.paths.adminSocketPath);
        await new Promise<void>(resolve => server.close(() => resolve()));
      } else if (kind === "reset") {
        const server = createNetServer(socket => socket.destroy());
        await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve)); cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
      } else if (kind !== "missing") {
        const server = createServer((_request, response) => {
          if (kind === "timeout") return;
          if (kind === "wrong-status" || kind === "invalid-outcome") {
            response.writeHead(503); response.end(JSON.stringify({ error: operationError("fixture", kind === "invalid-outcome" ? "outcome_unknown" : "unavailable", "none", kind === "wrong-status" ? 401 : 503) })); return;
          }
          if (kind === "depth") { response.end('['.repeat(33) + '0' + ']'.repeat(33)); return; }
          if (kind === "c0") { response.end(JSON.stringify({ ...dto, listener: "unix", projects: [{ projectId: "allowed\u0001field", permissions: [] }] })); return; }
          if (kind === "invalid-utf8") { response.end(Buffer.from([0xff])); return; }
          if (kind === "duplicate-key") { response.end('{"actor":null,"actor":null}'); return; }
          if (kind === "maintenance" || kind === "release_not_eligible") {
            response.writeHead(503); response.end(JSON.stringify({ error: operationError(kind) }));
          } else response.end(kind === "oversize" ? "x".repeat(256 * 1024 + 1) : kind === "extra-field" ? JSON.stringify({ ...dto, credentialId: "secret-row" }) : "garbage");
        });
        await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
        cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
      }
      const seen = observe();
      const reason = ({ missing: "admin_socket_missing", stale: "admin_socket_refused", reset: "admin_socket_failed", timeout: "admin_timeout",
        garbage: "admin_invalid_response", oversize: "admin_response_limit", "extra-field": "admin_invalid_response", "duplicate-key": "admin_invalid_response", "invalid-utf8": "admin_invalid_response", "wrong-status": "admin_invalid_response", "invalid-outcome": "admin_invalid_response", depth: "admin_invalid_response", c0: "admin_invalid_response" } as Record<string, string>)[kind] ?? kind;
      await expect(f.run()).rejects.toMatchObject({ error: operationError(reason) });
      expect(seen.opened).toEqual([]); expect(seen.acquire).toHaveBeenCalledTimes(1);
      expect(readFileSync(f.paths.controllerLockPath, "utf8")).toBe(before); expect(lock.held()).toBe(true); expect(f.lines).toEqual([]);
    }, 30_000);

  it("another offline owner with no controller has the same no-fallback refusal", async () => {
    const f = fixture(), lock = owner(f), seen = observe();
    await expect(f.run()).rejects.toMatchObject({ error: operationError("admin_socket_missing") });
    expect(lock.held()).toBe(true); expect(seen.opened).toHaveLength(0); expect(seen.acquire).toHaveBeenCalledTimes(1);
  });

  it.each(["pending", "malformed", "unreadable"])("%s restore handoff stops before store construction", async kind => {
    const f = fixture(), directory = `${f.paths.databasePath}.backup-operations`; mkdirSync(directory, { mode: 0o700 });
    const payload = { format: 1, actor: { actorId: "local-admin", idempotencyKey: "fixture", backupId: "00000000-0000-4000-8000-000000000001" },
      operationId: "00000000-0000-4000-8000-000000000002", createdAt: "2026-01-01T00:00:00.000Z", state: "executing", authentication: null, local: true };
    const path = join(directory, "handoff.json");
    writeFileSync(path, kind === "malformed" ? "private-session-row" : JSON.stringify({ payload, sha256: recordHash(payload) }), { mode: 0o600 });
    const seen = observe();
    if (kind === "pending") {
      expect(() => assertBackupHandoffCompleted(f.paths.databasePath)).toThrow("Start the controller to complete restore authentication recovery before offline administration.");
      await expect(f.run()).rejects.toThrow("Start the controller to complete restore authentication recovery before offline administration.");
    } else if (kind === "unreadable") {
      if (process.getuid?.() !== 0) {
        chmodSync(path, 0o000);
        await expect(f.run()).rejects.toMatchObject({ error: operationError("restore_handoff_unreadable") });
        chmodSync(path, 0o600);
      }
      // Exercise the privileged-runner fallback on every host.
      const open = fs.openSync;
      const denied = vi.fn(() => { throw Object.assign(new Error("fixture open denied"), { code: "EACCES" }); });
      vi.spyOn(fs, "openSync").mockImplementation((file, flags, mode) =>
        file === path ? denied() : open(file, flags, mode));
      await expect(f.run()).rejects.toMatchObject({ error: operationError("restore_handoff_unreadable") });
      expect(denied).toHaveBeenCalled();
    } else await expect(f.run()).rejects.toMatchObject({ error: operationError("restore_handoff_unreadable") });
    expect(seen.opened).toEqual([]); expect(f.lines).toEqual([]); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it.each(["before-mint", "after-mint", "before-release"])("replaced real record %s refuses without stdout", async point => {
    const f = fixture(), build = offline.buildOfflineOperationsRuntime;
    const replace = () => { renameSync(f.paths.controllerLockPath, join(f.root, "original.lock"));
      writeFileSync(f.paths.controllerLockPath, JSON.stringify({ pid: process.pid, token: "replacement", startedAt: "now" }), { mode: 0o600 }); };
    vi.spyOn(offline, "buildOfflineOperationsRuntime").mockImplementation(config => {
      const runtime = build(config);
      if (point === "before-mint") replace();
      if (runtime.supported && point === "before-release") {
        const release = runtime.runner.readRelease.bind(runtime.runner);
        vi.spyOn(runtime.runner, "readRelease").mockImplementation(async (...args) => {
          await runtime.runner.run(sessionDescribe, args[1], {}); replace(); return release(...args);
        });
      }
      return { ...runtime, mintOffline: async admission => { const minted = await runtime.mintOffline(admission); if (point === "after-mint") replace(); return minted; } };
    });
    await expect(f.run()).rejects.toMatchObject({ error: operationError("offline_lock_not_held", "unauthenticated", "reauthenticate", 401) });
    expect(f.lines).toEqual([]);
  });

  it("close failure retains the owner and reports disposal_unconfirmed", async () => {
    const f = fixture(), close = vi.spyOn(RealStore.prototype, "close").mockImplementation(() => { throw new Error("private-row"); });
    const retain = vi.spyOn(ownership, "retainAuthenticationOwnership").mockImplementation(() => {}), seen = observe();
    await expect(f.run()).rejects.toMatchObject({ code: "disposal_unconfirmed", cleanupConfirmed: false });
    expect(retain).toHaveBeenCalledTimes(1); expect(existsSync(f.paths.controllerLockPath)).toBe(true);
    close.mockRestore(); await seen.opened[0].closeAfterDrain();
  });


  it("negative control: socket fallback is detected as an unexpected store open", async () => {
    const f = fixture(), lock = owner(f), request = adminSocket.requestAdminSocket, seen = observe();
    let failedSocket: string | undefined;
    // Fault injection in the shared client: after its REAL failure, wrongly relinquish
    // the fixture owner and re-enter offline execution in this same outer invocation.
    vi.spyOn(adminSocket, "requestAdminSocket").mockImplementation(async (...args) => {
      try { return await request(...args); }
      catch (cause) {
        failedSocket = (cause as NodeJS.ErrnoException).code;
        lock.release(); let dto: unknown;
        await runSessionDescribe(["describe"], f.paths, line => { dto = JSON.parse(line); });
        return dto;
      }
    });
    await f.run(); expect(failedSocket).toBe("ENOENT");
    expect(JSON.parse(f.lines[0]).listener).toBe("offline");
    const observed = seen.opened.length, expected = 0;
    expect(observed).toBe(1);
    expect(() => expect(observed, "socket failure store opens").toBe(expected)).toThrow("expected 1 to be +0");
    const acquisitions = seen.acquire.mock.calls.filter(([path]) => path === f.paths.controllerLockPath).length;
    expect(acquisitions).toBe(2);
    expect(() => expect(acquisitions, "controller lock acquisition attempts").toBe(1)).toThrow("expected 2 to be 1");
  });

  it("negative control: omitted handoff guard is detected by constructor count", async () => {
    const f = fixture(), directory = `${f.paths.databasePath}.backup-operations`; mkdirSync(directory, { mode: 0o700 });
    writeFileSync(join(directory, "handoff.json"), "private-row", { mode: 0o600 });
    vi.spyOn(backups, "assertBackupHandoffCompleted").mockImplementation(() => {});
    const seen = observe(); await f.run();
    const observed = seen.opened.length, expected = 0;
    expect(observed).toBe(1);
    expect(() => expect(observed, "handoff refusal store opens").toBe(expected)).toThrow("expected 1 to be +0");
  });

  it("negative control: output before final admission fails the exact admitted-write assertion", async () => {
    const f = fixture(), seen = observe(), build = offline.buildOfflineOperationsRuntime;
    vi.spyOn(offline, "buildOfflineOperationsRuntime").mockImplementation(config => {
      const runtime = build(config);
      if (runtime.supported) vi.spyOn(runtime.runner, "readRelease").mockImplementation(async (_operation, _context, _input, release) => {
        release.commit({}); return { status: "committed" };
      });
      return runtime;
    });
    let admitted = true;
    await runSessionDescribe(["describe"], f.paths, () => {
      try { seen.opened[0].getAuthenticationPolicy(); } catch { admitted = false; }
    });
    expect(admitted).toBe(false);
    expect(() => expect(admitted, "stdout write admitted").toBe(true)).toThrow("expected false to be true");
  });

  it("negative control: premature release fails the exact held-before-close assertion", async () => {
    const f = fixture(), close = closeOwnership.closeOfflineStore;
    vi.spyOn(closeOwnership, "closeOfflineStore").mockImplementation(async (store, lock) => { lock.release(); await close(store, lock); });
    let held = true; const actualClose = RealStore.prototype.close;
    vi.spyOn(RealStore.prototype, "close").mockImplementation(function (this: stores.SqliteStateStore) {
      held = existsSync(f.paths.controllerLockPath); actualClose.call(this);
    });
    await f.run(); expect(held).toBe(false);
    expect(() => expect(held, "lock held before store close").toBe(true)).toThrow("expected false to be true");
  });

  it("rejects path-selection switches before ownership", async () => {
    const f = fixture(), seen = observe();
    for (const args of [["describe", "--offline"], ["describe", "--socket"], [], ["unknown"]]) {
      await expect(runSessionDescribe(args, f.paths)).rejects.toThrow("Usage: session describe");
    }
    expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.opened).toEqual([]);
  });
});

describe("session describe output", () => {
  function output() {
    const chunks: Buffer[] = [], diagnostics: string[] = [];
    const stdout = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    const stderr = new Writable({ write(_chunk, _encoding, done) { done(); } });
    let exitCode = 0;
    const fail = vi.fn(() => { exitCode = 1; });
    const syscall = vi.spyOn(fs, "writeSync").mockImplementation((fd, line: unknown) => {
      expect(fd).toBe(2); expect(typeof line).toBe("string");
      diagnostics.push(line as string); return Buffer.byteLength(line as string);
    });
    return { stdout, stderr, fail, chunks, diagnostics, syscall, get exitCode() { return exitCode; },
      io: createSessionDescribeOutput(stdout, stderr, fail) };
  }

  it("commits complete UTF-8 pretty JSON plus one newline to the stream despite backpressure", () => {
    const o = output(), expected = JSON.stringify({ example: "é", projects: Array(500).fill("x".repeat(500)) }, null, 2);
    let finish: (() => void) | undefined;
    o.stdout._write = (chunk, _encoding, done) => { o.chunks.push(Buffer.from(chunk)); finish = done; };
    const write = vi.spyOn(o.stdout, "write");
    o.io.write(expected);
    expect(write).toHaveReturnedWith(false);
    expect(Buffer.concat(o.chunks).toString()).toBe(`${expected}\n`);
    expect(o.syscall).not.toHaveBeenCalled(); expect(o.fail).not.toHaveBeenCalled();
    finish!();
  });

  it.each(["destroyed", "ended", "not-writable", "throws"])("%s stdout fails synchronously with only the public reason", state => {
    const o = output(), write = vi.spyOn(o.stdout, "write");
    if (state === "destroyed") o.stdout.destroy();
    if (state === "ended") o.stdout.end();
    if (state === "not-writable") Object.defineProperty(o.stdout, "writable", { value: false });
    if (state === "throws") write.mockImplementation(() => { throw new Error("private bytes and stack"); });
    expect(() => o.io.write("{}")).toThrow(expect.objectContaining({ error: operationError("output_unavailable") }));
    expect(o.chunks).toEqual([]); expect(o.syscall).not.toHaveBeenCalled();
    if (state === "throws") expect(write).toHaveBeenCalledTimes(1);
    else expect(write).not.toHaveBeenCalled();
  });

  it.each(["offline", "socket"])("%s handles a late stream error once after write returns, including during offline drain", async path => {
    const f = fixture(), o = output(), events: string[] = [];
    if (path === "socket") {
      owner(f); const server = createServer((_request, response) => response.end(JSON.stringify({
        actor: { kind: "operator", accountId: null }, mode: "token", listener: "unix", fullAuthority: true,
        installationPermissions: [], projects: [], projectsTruncated: false, freshLogin: { state: "exempt", validUntil: null },
      })));
      await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
      cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    }
    const error = new Promise<void>(resolve => o.stdout.once("error", () => { events.push("error"); resolve(); }));
    o.stdout._write = (_chunk, _encoding, done) => { process.nextTick(() => done(new Error("late private EPIPE"))); };
    const write = (line: string) => { o.io.write(line); events.push("write-returned"); };
    const drain = RealStore.prototype.closeAfterDrain;
    if (path === "offline") vi.spyOn(RealStore.prototype, "closeAfterDrain").mockImplementation(async function (this: stores.SqliteStateStore) {
      events.push("drain"); expect(existsSync(f.paths.controllerLockPath)).toBe(true);
      await error; expect(existsSync(f.paths.controllerLockPath)).toBe(true);
      await drain.call(this); events.push("closed");
    });
    await runSessionDescribe(["describe"], f.paths, write); await error;
    o.stdout.emit("error", new Error("duplicate private error")); o.io.reportError("duplicate");
    expect(o.fail).toHaveBeenCalledTimes(1); expect(o.exitCode).toBe(1);
    expect(o.diagnostics).toEqual([`${JSON.stringify({ error: operationError("output_unavailable") })}\n`]);
    if (path === "offline") {
      expect(events).toEqual(["write-returned", "drain", "error", "closed"]);
      expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    }
  });

  it.each(["EPIPE", "EAGAIN", "EIO"])("%s stderr stays silent without retries for synchronous and late errors", code => {
    const o = output(); o.syscall.mockImplementation(() => { throw Object.assign(new Error("private"), { code }); });
    expect(() => o.io.reportError(JSON.stringify({ error: operationError("output_unavailable") }))).not.toThrow();
    expect(() => o.stderr.emit("error", new Error("late stderr failure"))).not.toThrow();
    expect(() => o.stdout.emit("error", new Error("late stdout failure"))).not.toThrow();
    expect(o.exitCode).toBe(1); expect(o.diagnostics).toEqual([]); expect(o.syscall).toHaveBeenCalledTimes(1);
  });
});

// Exercise the production writer and runner in a child without a build prerequisite.
// Seeding 500 projects through packaged CLI invocations would dominate artifact acceptance.
// Both SQLite and the socket belong to this temporary fixture; no host state is read.
describe("session describe real-process output", () => {
  // Spawns a real CLI after seeding 500 rows, with slow or closed pipe readers.
  it.each(["offline", "socket"].flatMap(path => ["slow", "gone", "gone-and-stderr"].map(reader => ({ path, reader }))))(
    "$path: large output with $reader reader releases ownership before pipe drain", async ({ path, reader }) => {
    const f = fixture(), seed = new RealStore(f.paths.databasePath), at = new Date().toISOString();
    for (let i = 0; i < 500; i++) seed.saveKnowledgeProject({ id: `p-${String(i).padStart(4, "0")}`, name: "Synthetic", status: "active",
      revision: 1, createdAt: at, updatedAt: at }, "fixture");
    await seed.closeAfterDrain();
    await f.run();
    const dto = JSON.parse(f.lines[0]);
    expect(dto.projects).toHaveLength(500); expect(dto.projectsTruncated).toBe(false);
    if (path === "socket") {
      owner(f); dto.listener = "unix";
      const server = createServer((_request, response) => response.end(JSON.stringify(dto)));
      await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
      cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
    }
    const expected = `${JSON.stringify(dto, null, 2)}\n`;
    expect(Buffer.byteLength(expected)).toBeGreaterThan(300 * 1024);
    const repository = fileURLToPath(new URL("../../", import.meta.url));
    const source = `
      import { existsSync } from "node:fs";
      import { createSessionDescribeOutput, runSessionDescribe } from ${JSON.stringify(pathToFileURL(join(repository, "src/cli/session-describe.ts")).href)};
      const paths = ${JSON.stringify(f.paths)}, output = createSessionDescribeOutput();
      runSessionDescribe(["describe"], paths, output.write).catch(error => {
        output.reportError(JSON.stringify({ error: error.error }));
      }).finally(() => {
        process.send({ pending: process.stdout.writableLength, locked: existsSync(paths.controllerLockPath),
          databaseLocked: existsSync(paths.databasePath + ".owner.lock") });
        process.disconnect();
      });`;
    const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH, NODE_ENV: "test", HOME: f.root,
      WORKTREE_CONTROL_DATA_DIR: f.paths.dataDirectory, WORKTREE_CONTROL_STATE_DIR: f.paths.stateDirectory };
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", source], {
      cwd: repository, env: environment,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let stderr = "", stdout = "", forced = false;
    child.stderr!.on("data", chunk => { stderr += chunk; });
    const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 20_000);
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject); child.once("close", (code, signal) => resolve({ code, signal }));
    });
    try {
      type CleanupEvidence = { pending: number; locked: boolean; databaseLocked: boolean };
      const completed = await new Promise<CleanupEvidence>((resolve, reject) => {
        child.once("message", message => resolve(message as CleanupEvidence)); child.once("error", reject);
        child.once("exit", () => reject(new Error("Child exited before cleanup evidence")));
      });
      // Disconnect removes the child IPC handle: only pending stdout keeps it alive.
      if (child.connected) await new Promise<void>(resolve => child.once("disconnect", resolve));
      expect(completed.pending).toBeGreaterThan(0);
      if (path === "offline") {
        expect(completed.locked).toBe(false); expect(completed.databaseLocked).toBe(false);
        expect(existsSync(f.paths.controllerLockPath)).toBe(false);
        // A separate CLI process acquires and releases while the first pipe remains unread.
        const second = await promisify(execFile)(process.execPath, ["--import", "tsx", join(repository, "src/cli/index.ts"),
          "session", "describe", "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory],
        { cwd: repository, env: environment, timeout: 15_000, maxBuffer: 1024 * 1024, encoding: "utf8" });
        expect(second.stderr).toBe(""); expect(second.stdout).toBe(expected);
        expect(existsSync(f.paths.controllerLockPath)).toBe(false);
      }
      if (reader === "slow") {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        expect(child.exitCode).toBeNull(); expect(child.signalCode).toBeNull();
        child.stdout!.on("data", chunk => { stdout += chunk; });
      } else {
        if (reader === "gone-and-stderr") await new Promise<void>(resolve => {
          child.stderr!.once("close", resolve); child.stderr!.destroy();
        });
        // Consume one prefix, then close while the large accepted write is still pending.
        child.stdout!.once("data", chunk => { stdout += chunk; child.stdout!.destroy(); });
      }
      const result = await closed;
      expect(forced).toBe(false); expect(result).toEqual({ code: reader === "slow" ? 0 : 1, signal: null });
      if (reader === "slow") {
        expect(stderr).toBe(""); expect(stdout).toBe(expected); expect(JSON.parse(stdout)).toEqual(dto);
      } else {
        expect(stdout.length).toBeGreaterThan(0); expect(stdout.length).toBeLessThan(expected.length);
        expect(expected.startsWith(stdout)).toBe(true);
        if (reader === "gone-and-stderr") expect(stderr).toBe("");
        else expect(stderr).toBe(`${JSON.stringify({ error: operationError("output_unavailable") })}\n`);
      }
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL"); await closed;
      }
    }
  }, 40_000);
});

describe("projects CLI mount (D2a)", () => {
  it("parses only the documented forms", () => {
    expect(parseProjectsCommand(["list"])).toEqual({ operation: "project.list", input: {} });
    expect(parseProjectsCommand(["list", "--limit", "5", "--cursor", "abc"])).toEqual({ operation: "project.list", input: { limit: 5, cursor: "abc" } });
    expect(parseProjectsCommand(["status", "project-a"])).toEqual({ operation: "project.status", input: { projectId: "project-a" } });
    expect(parseProjectsCommand(["status", "project-a", "--compact"])).toEqual({ operation: "project.status", input: { projectId: "project-a", compact: true } });
    expect(parseProjectsCommand(["status", "project-a", "--after-registration-id", "r-1"]))
      .toEqual({ operation: "project.status", input: { projectId: "project-a", afterRegistrationId: "r-1" } });
    for (const args of [["status", "project-a", "--compact", "--after-registration-id", "r-1"], ["status", "project-a", "--after-registration-id", "r-1", "--compact"]]) {
      expect(parseProjectsCommand(args), args.join(" ")).toEqual({ operation: "project.status", input: { projectId: "project-a", compact: true, afterRegistrationId: "r-1" } });
    }
    expect(parseProjectsCommand(["worktrees", "project-a"])).toEqual({ operation: "project.worktrees", input: { projectId: "project-a" } });
    expect(parseProjectsCommand(["worktrees", "project-a", "--insights"])).toEqual({ operation: "project.worktrees", input: { projectId: "project-a", insights: true } });
    expect(parseProjectsCommand(["worktrees", "--registration-id", "r-1"])).toEqual({ operation: "project.worktrees", input: { registrationId: "r-1" } });
    expect(parseProjectsCommand(["worktrees", "--insights", "--after-worktree-path", "/tree", "--registration-id", "r-1"]))
      .toEqual({ operation: "project.worktrees", input: { registrationId: "r-1", insights: true, afterWorktreePath: "/tree" } });
    for (const args of [[], ["list", "--limit"], ["list", "--limit", "x"], ["list", "--limit", "1", "--limit", "2"], ["list", "--other", "1"], ["status"],
      ["status", "--compact"], ["status", "a", "--other"], ["worktrees", "a", "--compact"], ["remove", "a"],
      ["status", "a", "--compact", "--compact"], ["status", "a", "--after-registration-id"], ["status", "a", "--after-registration-id", "--compact"],
      ["status", "a", "--after-registration-id", "r", "--after-registration-id", "s"], ["status", "a", "r"], ["worktrees", "a", "--after-registration-id", "r"],
      ["status", "a", "constructor"], ["worktrees"], ["worktrees", "--insights"], ["worktrees", "a", "--registration-id", "r"], ["worktrees", "a", "--after-worktree-path", "/t"],
      ["worktrees", "a", "--insights", "--insights"], ["worktrees", "--registration-id"], ["worktrees", "--registration-id", "r", "--registration-id", "s"], ["worktrees", "--registration-id", "r", "s"]]) {
      expect(() => parseProjectsCommand(args), args.join(" ")).toThrow(/Usage: projects/);
    }
  });

  it("legacy refuses every projects command offline without output", async () => {
    const f = fixture("legacy");
    for (const args of [["list"], ["status", "project-a"], ["worktrees", "project-a"]]) {
      await expect(runProjectsCommand(args, f.paths, f.write), args.join(" ")).rejects.toMatchObject({ error: operationError("unknown_mode", "unauthenticated", "reauthenticate", 401) });
    }
    expect(f.lines).toEqual([]); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it.each(["open", "token", "better-auth"])("%s: offline and through the private socket release the same operator DTOs", async mode => {
    const f = fixture(mode), seeded = new stores.SqliteStateStore(f.paths.databasePath);
    seeded.saveKnowledgeProject({ id: "project-a", name: "Alpha", status: "active", revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "fixture");
    const registration = seeded.addProject({ name: "alpha", repositoryPath: join(f.root, "missing-repository"), port: 7411, executable: "node", args: ["server.js"] }).id;
    const db = ownedFixtureDatabase(seeded);
    db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
    db.prepare("UPDATE projects SET parent_project_id='project-a',mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(registration);
    const mappingVersion = (db.prepare("SELECT mapping_version AS v FROM projects WHERE id=?").get(registration) as { v: number }).v;
    seeded.close();
    expect(mappingVersion).toBeGreaterThan(0);
    const run = async (args: string[]) => { await runProjectsCommand(args, f.paths, f.write); return JSON.parse(f.lines.pop()!); };
    const offlineList = await run(["list"]), offlineStatus = await run(["status", "project-a"]), offlineWorktrees = await run(["worktrees", "project-a"]);
    expect(offlineList).toEqual({ nextCursor: null, items: [{ projectId: "project-a", name: "Alpha", status: "active", registrationsTruncated: false,
      registrations: [{ registrationId: registration, name: "alpha", port: 7411, phase: "stopped", worktreePath: null, claim: "none", mappingVersion }] }] });
    expect(offlineStatus).toMatchObject({ projectId: "project-a", revision: 1, writable: true, compact: false,
      registrations: [{ registrationId: registration, launch: { executable: "node", args: ["server.js"] }, managedServer: true, mappingVersion,
        failure: null, repositoryPath: join(f.root, "missing-repository") }] });
    // Both forms continue after a boundary: one past the only registration is an empty last page.
    const compact = await run(["status", "project-a", "--compact"]);
    expect(compact).toMatchObject({ compact: true, registrationsTruncated: false, registrations: [offlineList.items[0].registrations[0]] });
    for (const extra of [[], ["--compact"]]) {
      expect(await run(["status", "project-a", ...extra, "--after-registration-id", registration]), extra.join(" "))
        .toMatchObject({ projectId: "project-a", compact: extra.length > 0, registrations: [], registrationsTruncated: false });
    }
    // A path that is no Git repository: discovery is unavailable, and nothing about why is released.
    expect(offlineWorktrees).toEqual({ projectId: "project-a", registrationsTruncated: false,
      registrations: [{ registrationId: registration, discovery: "unavailable", worktrees: [], worktreesTruncated: false }] });
    expect(await run(["worktrees", "--registration-id", registration, "--insights"])).toEqual(offlineWorktrees);
    await expect(runProjectsCommand(["status", "missing"], f.paths, f.write)).rejects.toMatchObject({ error: operationError("resource_not_found", "not_found", "none", 404) });
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);

    owner(f);
    const store = new stores.SqliteStateStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    // The controller's own Git reader, so discovery matches the offline command's.
    const git = new SystemGitWorktreeReader(); cleanup.push(() => git.close());
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...options(store, mode), projectReads: { ...options(store, mode).projectReads, git } }));
    cleanup.push(() => server.close());
    expect(await run(["list"])).toEqual(offlineList);
    expect(await run(["status", "project-a"])).toEqual(offlineStatus);
    expect(await run(["status", "project-a", "--compact"])).toEqual(compact);
    expect(await run(["status", "project-a", "--after-registration-id", registration])).toMatchObject({ registrations: [], registrationsTruncated: false });
    expect(await run(["worktrees", "project-a"])).toEqual(offlineWorktrees);
    expect(await run(["worktrees", "--registration-id", registration, "--insights"])).toEqual(offlineWorktrees);
    await expect(runProjectsCommand(["status", "missing"], f.paths, f.write)).rejects.toMatchObject({ error: operationError("resource_not_found", "not_found", "none", 404) });
  });

  it("prints a status page only when it answers the requested project, form and boundary", async () => {
    const f = fixture("token");
    owner(f);
    let next: unknown = null;
    const requests: Array<{ url: string | undefined; body: unknown; authorization: string | undefined }> = [];
    const fake = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString("utf8")), authorization: request.headers.authorization });
        response.writeHead(200, { "Content-Type": "application/json" }); response.end(JSON.stringify(next));
      });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    const summary = (id: string, mappingVersion: number | null = 3) => ({ registrationId: id, name: id, port: 4100, phase: "stopped", worktreePath: null, claim: "none", mappingVersion });
    const detail = (id: string) => ({ ...summary(id), selectedWorktreePath: null, startedAt: null, managedServer: false, failure: null });
    const page = (registrations: unknown[], extra: Record<string, unknown> = {}) => ({ projectId: "project-a", name: "Alpha", status: "active", revision: 2,
      writable: true, compact: true, registrations, registrationsTruncated: false, ...extra });
    const full = Array.from({ length: 16 }, (_, index) => summary(`r-${String(index + 10)}`));
    const accepted: ReadonlyArray<[name: string, args: string[], body: unknown]> = [
      ["a compact page after the boundary", ["--compact", "--after-registration-id", "r-1"], page([summary("r-2"), summary("r-3", null)])],
      ["a full truncated page", ["--compact", "--after-registration-id", "r-0"], page(full, { registrationsTruncated: true })],
      ["a detail page", ["--after-registration-id", "r-1"], page([detail("r-2")], { compact: false })],
    ];
    for (const [name, args, body] of accepted) {
      next = body;
      await runProjectsCommand(["status", "project-a", ...args], f.paths, f.write);
      expect(JSON.parse(f.lines.pop()!), name).toEqual(body);
    }
    // The boundary goes to the operation as sent; no credential is ever presented.
    expect(requests.map(request => [request.url, request.body, request.authorization])).toEqual([
      ["/api/operations/project.status", { projectId: "project-a", compact: true, afterRegistrationId: "r-1" }, undefined],
      ["/api/operations/project.status", { projectId: "project-a", compact: true, afterRegistrationId: "r-0" }, undefined],
      ["/api/operations/project.status", { projectId: "project-a", afterRegistrationId: "r-1" }, undefined],
    ]);
    const ownClaim = { claimId: "11111111-2222-4333-8444-555555555555", worktreePath: "/tree", expiresAt: "2026-12-22T13:00:00.000Z" };
    const claimed = { ...summary("r-2"), claim: "own", claimWorktreePath: "/tree" };
    const own = { ...detail("r-2"), ...claimed, ownClaim, claimHolder: { kind: "operator", accountId: null } };
    const other = { ...detail("r-2"), claim: "other", forceReleaseClaimId: ownClaim.claimId, claimHolder: { kind: "installation", accountId: null } };
    const failed = { ...detail("r-2"), phase: "failed", failure: { code: "port_in_use", details: "EADDRINUSE" }, repositoryPath: "/repo" };
    for (const registration of [own, other, failed, { ...failed, failure: { code: "unknown" } }]) {
      next = page([registration], { compact: false });
      await runProjectsCommand(["status", "project-a"], f.paths, f.write);
      expect(JSON.parse(f.lines.pop()!)).toEqual(next);
    }
    const worker = { workerId: "worker", name: "Builder", presetIds: ["node:test"], lastContactAt: null, connected: false, ready: true };
    for (const workers of [[], [worker], [{ ...worker, accountId: null }, { ...worker, workerId: "worker-2", accountId: "agent" }]]) {
      next = page([detail("r-2")], { compact: false, workers });
      await runProjectsCommand(["status", "project-a"], f.paths, f.write);
      expect(JSON.parse(f.lines.pop()!)).toEqual(next);
    }
    const list = (projectId: string | null, registration: unknown) => ({ items: [{ projectId, name: "Alpha", status: projectId ? "active" : null,
      registrations: [registration], registrationsTruncated: false }], nextCursor: null });
    // Only a parentless item carries the placement detail, and it always does.
    const { claimHolder: _claimHolder, ...parentless } = own; void _claimHolder;
    for (const listed of [list(null, parentless), list(null, failed), list("project-a", claimed)]) {
      next = listed;
      await runProjectsCommand(["list"], f.paths, f.write);
      expect(JSON.parse(f.lines.pop()!)).toEqual(next);
    }
    for (const listed of [list("project-a", { ...claimed, ownClaim }), list("project-a", detail("r-2")), list(null, claimed)]) {
      next = listed;
      await expect(runProjectsCommand(["list"], f.paths, f.write)).rejects.toMatchObject({ error: operationError("admin_invalid_response") });
    }
    const rejected: ReadonlyArray<[name: string, args: string[], body: unknown]> = [
      ["own receipt in a compact page", ["--compact"], page([{ ...claimed, ownClaim }])],
      ["pin without a claim", ["--compact"], page([{ ...summary("r-2"), claimWorktreePath: "/tree" }])],
      ["force ID on own claim", [], page([{ ...own, forceReleaseClaimId: ownClaim.claimId }], { compact: false })],
      ["mismatched pin", [], page([{ ...own, claimWorktreePath: "/elsewhere" }], { compact: false })],
      ["a failure of a running server", [], page([{ ...failed, phase: "running" }], { compact: false })],
      ["a failed server without its failure", [], page([{ ...failed, failure: null }], { compact: false })],
      ["an unlisted failure code", [], page([{ ...failed, failure: { code: "other" } }], { compact: false })],
      ["workers in a compact page", ["--compact"], page([], { workers: [worker] })],
      ["an unknown field of a worker", [], page([], { compact: false, workers: [{ ...worker, executor: "installation" }] })],
      ["another project", ["--compact"], page([], { projectId: "project-b" })],
      ["the other form", ["--compact"], page([], { compact: false })],
      ["detail entries for a compact request", ["--compact"], page([detail("r-2")])],
      ["summary entries for a detail request", [], page([summary("r-2")], { compact: false })],
      ["an entry at the boundary", ["--compact", "--after-registration-id", "r-2"], page([summary("r-2")])],
      ["an entry before the boundary", ["--compact", "--after-registration-id", "r-2"], page([summary("r-1")])],
      ["entries out of order", ["--compact"], page([summary("r-3"), summary("r-2")])],
      ["a repeated entry", ["--compact"], page([summary("r-2"), summary("r-2")])],
      ["a truncated page that is not full", ["--compact"], page([summary("r-2")], { registrationsTruncated: true })],
      ["an empty truncated page", ["--compact"], page([], { registrationsTruncated: true })],
      ["a missing mapping version", ["--compact"], page([{ ...summary("r-2"), mappingVersion: undefined }])],
      ["a zero mapping version", ["--compact"], page([summary("r-2", 0)])],
      ["a fractional mapping version", ["--compact"], page([summary("r-2", 1.5)])],
      ["an unsafe mapping version", ["--compact"], page([summary("r-2", Number.MAX_SAFE_INTEGER + 1)])],
      ["a project revision in place of the mapping version", ["--compact"], page([{ ...summary("r-2"), revision: 2 }])],
    ];
    for (const [name, args, body] of rejected) {
      next = body;
      await expect(runProjectsCommand(["status", "project-a", ...args], f.paths, f.write), name).rejects.toMatchObject({ error: operationError("admin_invalid_response") });
    }

    const tree = { path: "/tree", branch: "main", head: "0".repeat(40), shortHead: "0".repeat(8), detached: false, locked: false, prunable: false, dirty: null };
    const insights = { lastCommitAt: null, merged: null, mergedInto: null, isDefaultBranch: null, lastLaunchedAt: null };
    const discovered = (projectId: string | null, registrationId: string, worktree: unknown) => ({ projectId, registrationsTruncated: false,
      registrations: [{ registrationId, discovery: "partial", worktrees: [worktree], worktreesTruncated: false }] });
    const byProject = ["project-a"], byRegistration = ["--registration-id", "r-2", "--insights"];
    for (const [args, body] of [[byProject, discovered("project-a", "r-2", tree)], [byRegistration, discovered(null, "r-2", { ...tree, insights })]] as const) {
      next = body;
      await runProjectsCommand(["worktrees", ...args], f.paths, f.write);
      expect(JSON.parse(f.lines.pop()!)).toEqual(body);
    }
    for (const [name, args, body] of [
      ["another project's worktrees", byProject, discovered("project-b", "r-2", tree)],
      ["insights nobody asked for", byProject, discovered("project-a", "r-2", { ...tree, insights })],
      ["missing insights", byRegistration, discovered(null, "r-2", tree)],
      ["another registration", byRegistration, discovered(null, "r-3", { ...tree, insights })],
    ] as const) {
      next = body;
      await expect(runProjectsCommand(["worktrees", ...args], f.paths, f.write), name).rejects.toMatchObject({ error: operationError("admin_invalid_response") });
    }
    expect(f.lines).toEqual([]);
  });
});

describe("knowledge threads create CLI mount (D2b-2)", () => {
  const threadInput = ["--project", "project-a", "--title", "From the CLI", "--body", "Written by the operator."];
  const seed = (f: ReturnType<typeof fixture>, status: "active" | "archived" = "active") => {
    const seeded = new stores.SqliteStateStore(f.paths.databasePath);
    seeded.saveKnowledgeProject({ id: "project-a", name: "Alpha", status, revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "fixture");
    seeded.close();
  };
  const rows = (f: ReturnType<typeof fixture>) => {
    const store = new RealStore(f.paths.databasePath);
    try {
      const db = ownedFixtureDatabase(store);
      return {
        threads: db.prepare("SELECT t.title, t.created_by, h.principal_id, h.authentication_method FROM knowledge_threads t JOIN knowledge_history h ON h.record_id=t.id AND h.record_kind='thread'").all(),
        records: (db.prepare("SELECT idempotency_key, principal, state FROM operation_idempotency").all() as Array<Record<string, unknown>>).map(row => `${row.idempotency_key} ${row.principal} ${row.state}`),
        legacy: (db.prepare("SELECT count(*) AS n FROM knowledge_idempotency").get() as { n: number }).n,
      };
    } finally { store.close(); }
  };
  const io = (f: ReturnType<typeof fixture>) => { const errors: string[] = []; return { errors, output: { write: f.write, reportError: (line: string) => { errors.push(line); } } }; };

  it("parses opaque option values and refuses everything else", () => {
    expect(parseThreadsCreateCommand(threadInput)).toEqual({ projectId: "project-a", title: "From the CLI", body: { text: "Written by the operator." } });
    expect(parseThreadsCreateCommand(["--title", "--body", "--project", "--data-dir", "--body-file", "-", "--idempotency-key", "--k", "--data-dir", "/d", "--state-dir", "/s"]))
      .toEqual({ projectId: "--data-dir", title: "--body", body: { file: "-" }, idempotencyKey: "--k", dataDir: "/d", stateDir: "/s" });
    for (const args of [[], ["--project", "p", "--title", "t"], [...threadInput, "--body-file", "x"], [...threadInput, "--title", "again"], [...threadInput, "--other", "x"],
      [...threadInput, "--idempotency-key"], ["--project", "p", "--title", "t", "--body"]]) {
      expect(() => parseThreadsCreateCommand(args), args.join(" ")).toThrow(/Usage: knowledge threads create/);
    }
  });

  it("bounds a body file and standard input before the lock, and refuses invalid UTF-8", async () => {
    const f = fixture("token");
    const file = join(f.root, "body.txt");
    writeFileSync(file, "x".repeat(THREAD_BODY_FILE_BYTES));
    expect(await readThreadBody(file)).toHaveLength(THREAD_BODY_FILE_BYTES);
    writeFileSync(file, "x".repeat(THREAD_BODY_FILE_BYTES + 1));
    const { output, errors } = io(f);
    await expect(runThreadsCreateCommand(["--project", "project-a", "--title", "t", "--body-file", file, "--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")], output))
      .rejects.toMatchObject({ error: { category: "payload_too_large", status: 413, reason: "body_too_large", retry: "none", effect: "not_started" } });
    expect(existsSync(f.paths.controllerLockPath)).toBe(false); expect(errors).toEqual([]);
    await expect(readThreadBody("-", Readable.from([Buffer.alloc(THREAD_BODY_FILE_BYTES), Buffer.alloc(1)]))).rejects.toMatchObject({ error: { reason: "body_too_large" } });
    expect(await readThreadBody("-", Readable.from([Buffer.from("from stdin")]))).toBe("from stdin");
    await expect(readThreadBody("-", Readable.from([Buffer.from([0xff, 0xfe])]))).rejects.toMatchObject({ error: { reason: "invalid_body", effect: "not_started" } });
    await expect(readThreadBody(join(f.root, "missing"))).rejects.toMatchObject({ error: { reason: "body_file_unreadable" } });
  });

  it.each(["open", "token", "better-auth"])("offline %s: an unkeyed write runs inside admission; a keyed one answers idempotency_unavailable before any effect", async mode => {
    const f = fixture(mode); seed(f);
    const seen = observe(), events: string[] = [];
    const dirs = ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
    const errors: string[] = [];
    await runThreadsCreateCommand([...threadInput, ...dirs], { write: line => { seen.opened[0].getAuthenticationPolicy(); events.push("write"); f.write(line); },
      reportError: line => { errors.push(line); } });
    expect(events).toEqual(["write"]); expect(errors).toEqual([]);
    expect(JSON.parse(f.lines.pop()!)).toMatchObject({ thread: { projectId: "project-a", title: "From the CLI", body: "Written by the operator.", createdBy: "operator", revision: 1 } });
    // Keyed offline: refused inside admission (the write proves it), before any reservation or thread.
    await runThreadsCreateCommand([...threadInput, "--idempotency-key", "k", ...dirs], { write: f.write,
      reportError: line => { seen.opened[1].getAuthenticationPolicy(); errors.push(line); } });
    expect(errors.map(line => JSON.parse(line))).toEqual([{ error: { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" } }]);
    expect(f.lines).toEqual([]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
    vi.restoreAllMocks();
    // The offline lock is the trusted boundary: the reserved operator with local_lock, never installation/none.
    expect(rows(f)).toEqual({ threads: [{ title: "From the CLI", created_by: "operator", principal_id: "operator", authentication_method: "local_lock" }], records: [], legacy: 0 });
  });

  it("through the private socket: the key is the header, the replay is the same DTO, a mutation error decodes with its effect", async () => {
    const f = fixture("token"); seed(f);
    owner(f);
    const store = new stores.SqliteStateStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    const retention = await initializeOperationRetention({ store, now: Date.now, logs: { controller: vi.fn() } });
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...options(store, "token"), retention }));
    cleanup.push(() => server.close());
    const dirs = ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
    const seen = observe();
    const { output, errors } = io(f);
    await runThreadsCreateCommand([...threadInput, "--idempotency-key", "k-1", ...dirs], output);
    await runThreadsCreateCommand([...threadInput, "--idempotency-key", "k-1", ...dirs], output);
    const [first, replay] = f.lines.splice(0).map(line => JSON.parse(line));
    expect(replay).toEqual(first); expect(first.thread).toMatchObject({ createdBy: "operator", title: "From the CLI" });
    await expect(runThreadsCreateCommand([...threadInput.slice(0, 4), "--body", "Different.", "--idempotency-key", "k-1", ...dirs], output))
      .rejects.toMatchObject({ error: { category: "conflict", status: 409, reason: "idempotency_conflict", retry: "none", effect: "not_started" } });
    await expect(runThreadsCreateCommand(["--project", "missing", "--title", "t", "--body", "b", ...dirs], output))
      .rejects.toMatchObject({ error: { category: "not_found", status: 404, reason: "resource_not_found", retry: "none", effect: "not_started" } });
    // A key that cannot be framed as a header is refused locally, before anything is submitted.
    await expect(runThreadsCreateCommand([...threadInput, "--idempotency-key", "not a key", ...dirs], output))
      .rejects.toMatchObject({ error: { reason: "invalid_idempotency_key", effect: "not_started" } });
    expect(errors).toEqual([]);
    expect(seen.opened).toHaveLength(0);
    expect(await store.admission.run(() => (ownedFixtureDatabase(store).prepare("SELECT count(*) AS n FROM knowledge_threads").get() as { n: number }).n)).toBe(1);
    // The private socket is the trusted boundary: one history row, the reserved operator with local_socket; the replay added none.
    expect(await store.admission.run(() => ownedFixtureDatabase(store).prepare(
      "SELECT t.created_by, h.principal_id, h.authentication_method FROM knowledge_threads t JOIN knowledge_history h ON h.record_id=t.id AND h.record_kind='thread'").all()))
      .toEqual([{ created_by: "operator", principal_id: "operator", authentication_method: "local_socket" }]);
  });

  it("an unknown outcome after a broken socket or an invalid reply, and never an offline fallback", async () => {
    const f = fixture("token"); seed(f);
    owner(f);
    const dirs = ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
    const seen = observe();
    const { output } = io(f);
    // Missing socket: the connection never opened, nothing was submitted.
    await expect(runThreadsCreateCommand([...threadInput, ...dirs], output))
      .rejects.toMatchObject({ error: { category: "unavailable", reason: "admin_socket_missing", effect: "not_started" } });
    const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };
    for (const behaviour of ["destroy", "invalid"] as const) {
      const fake = createServer((request, response) => {
        request.resume();
        request.on("end", () => {
          if (behaviour === "destroy") { response.socket?.destroy(); return; }
          response.writeHead(409, { "Content-Type": "application/json" });
          response.end(JSON.stringify({ error: { category: "conflict", status: 409, reason: "x", retry: "none", effect: "bogus" } }));
        });
      });
      await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
      try {
        await expect(runThreadsCreateCommand([...threadInput, ...dirs], output)).rejects.toMatchObject({ error: unknown });
      } finally { await new Promise<void>(resolve => fake.close(() => resolve())); }
    }
    expect(seen.opened).toHaveLength(0);
    expect(f.lines).toEqual([]);
  });

  /** A controller owning the lock, with its real admin socket over a retained composition. */
  const controller = async (f: ReturnType<typeof fixture>) => {
    owner(f);
    const store = new stores.SqliteStateStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    const retention = await initializeOperationRetention({ store, now: Date.now, logs: { controller: vi.fn() } });
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...options(store, "token"), retention }));
    cleanup.push(() => server.close());
    return store;
  };
  /** The real thread-write output over synthetic streams; diagnostics are the fd 2 writes. */
  const streams = () => {
    const chunks: Buffer[] = [], diagnostics: string[] = [];
    const stdout = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    const stderr = new Writable({ write(_chunk, _encoding, done) { done(); } });
    let exitCode = 0;
    const fail = vi.fn(() => { exitCode = 1; });
    const real = fs.writeSync;
    vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, ...rest: unknown[]) => {
      if (fd !== 2) return (real as (...args: unknown[]) => number)(fd, ...rest);
      diagnostics.push(rest[0] as string); return Buffer.byteLength(rest[0] as string);
    }) as typeof fs.writeSync);
    const io = createThreadsCreateOutput(stdout, stderr, fail);
    /** As the entry point does: a rejected command is reported once through the same output. */
    const run = (args: string[]) => runThreadsCreateCommand(args, io).catch((error: { error?: unknown }) => { io.reportError(JSON.stringify({ error: error.error })); });
    return { stdout, stderr, fail, chunks, diagnostics, io, run, get exitCode() { return exitCode; } };
  };
  const committedOutput = { category: "unavailable", status: 503, reason: "output_unavailable", retry: "none", effect: "committed" };

  it.each(["offline", "socket"] as const)("%s: standard output failing synchronously after the write reports the committed effect once, exit 1", async path => {
    const f = fixture("token"); seed(f);
    const owned = path === "socket" ? await controller(f) : null;
    const o = streams();
    o.stdout.destroy();
    await o.run([...threadInput, "--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")]);
    // Offline the runner classified the failed commit with its effect; through the socket the controller had answered 200.
    const expected = path === "offline" ? { category: "internal", status: 500, reason: "release_commit_failed", retry: "none", effect: "committed" } : committedOutput;
    expect(o.diagnostics.map(line => JSON.parse(line))).toEqual([{ error: expected }]);
    expect(o.fail).toHaveBeenCalledTimes(1); expect(o.exitCode).toBe(1); expect(o.chunks).toEqual([]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(path === "socket");
    vi.restoreAllMocks();
    // The thread exists either way: the failure came after the effect.
    const count = owned ? await owned.admission.run(() => (ownedFixtureDatabase(owned).prepare("SELECT count(*) AS n FROM knowledge_threads").get() as { n: number }).n)
      : rows(f).threads.length;
    expect(count).toBe(1);
  });

  it.each(["offline", "socket"] as const)("%s: a late standard output error after the write reports the committed effect once, exit 1", async path => {
    const f = fixture("token"); seed(f);
    if (path === "socket") await controller(f);
    const o = streams();
    const failed = new Promise<void>(resolve => o.stdout.once("error", () => resolve()));
    o.stdout._write = (_chunk, _encoding, done) => { process.nextTick(() => done(new Error("late private EPIPE"))); };
    const dirs = ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
    await o.run([...threadInput, ...(path === "socket" ? ["--idempotency-key", "late"] : []), ...dirs]);
    await failed;
    o.stdout.emit("error", new Error("duplicate private error")); o.io.reportError("duplicate");
    expect(o.diagnostics.map(line => JSON.parse(line))).toEqual([{ error: committedOutput }]);
    expect(o.fail).toHaveBeenCalledTimes(1); expect(o.exitCode).toBe(1);
  });

  it("a standard output error before any write only sets the exit code; the command's own answer is the one diagnostic", async () => {
    const f = fixture("token"); seed(f);
    const o = streams();
    o.stdout.emit("error", new Error("early private error"));
    expect(o.diagnostics).toEqual([]); expect(o.exitCode).toBe(1);
    // A keyed offline write is refused before any effect: that refusal is reported, not the output failure.
    await o.run([...threadInput, "--idempotency-key", "k", "--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")]);
    expect(o.diagnostics.map(line => JSON.parse(line))).toEqual([{ error: { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" } }]);
  });

  it("the socket decoder: status, category, retry and effect invariants decide between the controller's answer and an unknown outcome", async () => {
    const f = fixture("token"); seed(f);
    owner(f);
    const dirs = ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
    let next: { status: number; body: unknown } = { status: 200, body: {} };
    const fake = createServer((request, response) => {
      request.resume();
      request.on("end", () => { response.writeHead(next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(next.body)); });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    const error = (category: string, status: number, reason: string, retry: string, effect: string | null) => ({ category, status, reason, retry, effect });
    const thread = { id: "t-1", projectId: "project-a", title: "T", body: "B", revision: 1, createdBy: "installation", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z" };
    const unknown = error("outcome_unknown", 409, "admin_outcome_unknown", "inspect_first", "unknown");
    const decoded: ReadonlyArray<[name: string, status: number, value: ReturnType<typeof error>]> = [
      ["a boundary error", 400, error("invalid_request", 400, "invalid_request", "none", null)],
      ["an unauthenticated refusal", 401, error("unauthenticated", 401, "unknown_mode", "reauthenticate", null)],
      ["a retryable refusal before the effect", 503, error("unavailable", 503, "request_cancelled", "retry", "not_started")],
      ["a refusal after a committed effect", 503, error("unavailable", 503, "release_not_eligible", "none", "committed")],
      ["an unknown outcome", 409, error("outcome_unknown", 409, "previous_attempt_outcome_unknown", "inspect_first", "unknown")],
      ["an unconfirmed cleanup", 503, error("unavailable", 503, "finalization_unconfirmed", "inspect_first", "cleanup_unconfirmed")],
    ];
    for (const [name, status, value] of decoded) {
      next = { status, body: { error: value } };
      await expect(runThreadsCreateCommand([...threadInput, ...dirs], { write: f.write, reportError: () => undefined }), name).rejects.toMatchObject({ error: value });
    }
    const rejected: ReadonlyArray<[name: string, status: number, body: unknown]> = [
      ["an HTTP status other than the error's", 500, { error: error("unavailable", 503, "x", "none", "committed") }],
      ["a status that is not its category's", 409, { error: error("unavailable", 409, "x", "none", "committed") }],
      ["retry after the effect began", 503, { error: error("unavailable", 503, "x", "retry", "committed") }],
      ["busy after the effect began", 503, { error: error("busy", 503, "x", "none", "committed") }],
      ["an unknown effect outside outcome_unknown", 409, { error: error("conflict", 409, "x", "inspect_first", "unknown") }],
      ["an unknown effect without inspect_first", 409, { error: error("outcome_unknown", 409, "x", "none", "unknown") }],
      ["an unconfirmed cleanup without inspect_first", 500, { error: error("internal", 500, "x", "none", "cleanup_unconfirmed") }],
      ["an effect outside the vocabulary", 409, { error: error("conflict", 409, "x", "none", "maybe" as never) }],
      ["an extra error field", 409, { error: { ...error("conflict", 409, "x", "none", "not_started"), detail: "private" } }],
      ["a missing effect", 409, { error: { category: "conflict", status: 409, reason: "x", retry: "none" } }],
      ["a success with an extra field", 200, { thread, replayed: true }],
      ["a success with another revision", 200, { thread: { ...thread, revision: 2 } }],
    ];
    for (const [name, status, body] of rejected) {
      next = { status, body };
      await expect(runThreadsCreateCommand([...threadInput, ...dirs], { write: f.write, reportError: () => undefined }), name).rejects.toMatchObject({ error: unknown });
    }
    expect(f.lines).toEqual([]);
    next = { status: 200, body: { thread } };
    await runThreadsCreateCommand([...threadInput, ...dirs], { write: f.write, reportError: () => undefined });
    expect(JSON.parse(f.lines.pop()!)).toEqual({ thread });
  });

  it("a real socket timeout after submission is an unknown outcome, never an offline fallback", async () => {
    const f = fixture("token"); seed(f);
    owner(f);
    const silent = createServer(request => { request.resume(); });
    await new Promise<void>(resolve => silent.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { silent.closeAllConnections(); return new Promise<void>(resolve => silent.close(() => resolve())); });
    const seen = observe();
    await expect(runThreadsCreateCommand([...threadInput, "--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")],
      { write: f.write, reportError: () => undefined }, undefined, 300))
      .rejects.toMatchObject({ error: { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" } });
    expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });

  // Spawns the real CLI three times, including TypeScript loader startup.
  it("the entry point routes knowledge threads create before the legacy parser, with its exit codes", async () => {
    const f = fixture("token"); seed(f);
    const repository = fileURLToPath(new URL("../../", import.meta.url));
    const cli = (extra: string[], stdout: "pipe" | "gone") => new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", join(repository, "src/cli/index.ts"), "knowledge", "threads", "create", ...threadInput, ...extra,
        "--data-dir", f.paths.dataDirectory, "--state-dir", f.paths.stateDirectory], {
        cwd: repository, env: { PATH: process.env.PATH, HOME: f.root, NODE_ENV: "test" }, stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "", err = "";
      const timer = setTimeout(() => { child.kill("SIGKILL"); }, 20_000);
      // A reader that is gone before the command writes.
      if (stdout === "gone") child.stdout.destroy(); else child.stdout.on("data", chunk => { out += chunk; });
      child.stderr.on("data", chunk => { err += chunk; });
      child.once("error", reject); child.once("close", code => { clearTimeout(timer); resolve({ code, stdout: out, stderr: err }); });
    });
    const created = await cli([], "pipe");
    expect(created.stderr).toBe(""); expect(created.code).toBe(0);
    expect(JSON.parse(created.stdout)).toMatchObject({ thread: { projectId: "project-a", title: "From the CLI", createdBy: "operator", revision: 1 } });
    const keyed = await cli(["--idempotency-key", "k"], "pipe");
    expect(keyed).toEqual({ code: 1, stdout: "", stderr: `${JSON.stringify({ error: { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" } })}\n` });
    const gone = await cli([], "gone");
    expect(gone.code).toBe(1);
    const reported = JSON.parse(gone.stderr) as { error: { reason: string; effect: string } };
    // The thread was written before its output failed: the diagnostic carries the committed effect.
    expect(reported.error.effect).toBe("committed");
    expect(["output_unavailable", "release_commit_failed"]).toContain(reported.error.reason);
    expect(rows(f).threads).toHaveLength(2);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  }, 90_000);

  it("an archived project is refused offline before the commit point, written inside admission", async () => {
    const f = fixture("open"); seed(f, "archived");
    const { output, errors } = io(f);
    await runThreadsCreateCommand([...threadInput, "--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")], output);
    expect(errors.map(line => JSON.parse(line))).toEqual([{ error: { category: "conflict", status: 409, reason: "project_archived", retry: "none", effect: "not_started" } }]);
    expect(rows(f).threads).toEqual([]);
  });
});

describe("account CLI mount (D3-1a)", () => {
  const dirs = (f: ReturnType<typeof fixture>) => ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
  const io = (f: ReturnType<typeof fixture>) => { const errors: string[] = []; return { errors, output: { write: f.write, reportError: (line: string) => { errors.push(line); } } }; };
  /** The command's public refusal, whether it was returned (rejected) or reported inside admission. */
  const refusal = async (f: ReturnType<typeof fixture>, args: string[]) => {
    const { output, errors } = io(f);
    try { await runAccountCommand([...args, ...dirs(f)], output, 2_000); }
    catch (error) { expect(errors).toEqual([]); return (error as { error: unknown }).error; }
    expect(errors).toHaveLength(1);
    return (JSON.parse(errors[0]) as { error: unknown }).error;
  };
  /** The released answer of each account command; the assertions check its values. */
  type AccountAnswers = { list: AccountListResult; get: AccountGetResult; create: AccountCreateResult; disable: AccountDisableResult };
  const run = async <C extends keyof AccountAnswers>(f: ReturnType<typeof fixture>, args: readonly [C, ...string[]]): Promise<AccountAnswers[C]> => {
    const { output, errors } = io(f);
    await runAccountCommand([...args, ...dirs(f)], output, 2_000);
    expect(errors).toEqual([]);
    return JSON.parse(f.lines.pop()!) as AccountAnswers[C];
  };
  const rows = (f: ReturnType<typeof fixture>, store?: stores.SqliteStateStore) => {
    const read = (db: ReturnType<typeof ownedFixtureDatabase>) => ({
      principals: (db.prepare("SELECT id, kind, status FROM remote_principals WHERE kind IN ('human','agent') ORDER BY id").all() as Array<Record<string, unknown>>).map(row => `${row.id} ${row.kind} ${row.status}`),
      records: (db.prepare("SELECT idempotency_key, principal, state FROM operation_idempotency ORDER BY idempotency_key").all() as Array<Record<string, unknown>>)
        .map(row => `${row.idempotency_key} ${row.principal} ${row.state}`),
    });
    if (store) return store.admission.run(() => read(ownedFixtureDatabase(store)));
    const owned = new RealStore(f.paths.databasePath);
    try { return Promise.resolve(read(ownedFixtureDatabase(owned))); } finally { owned.close(); }
  };
  const notEnabled = (effect: string | null) => ({ category: "unavailable", status: 503, reason: "accounts_not_enabled", retry: "none", effect });
  /** A controller owning the lock, with its real admin socket over a retained composition in `mode`. */
  const controller = async (f: ReturnType<typeof fixture>, mode: string) => {
    owner(f);
    const store = new stores.SqliteStateStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    const retention = await initializeOperationRetention({ store, now: Date.now, logs: { controller: vi.fn() } });
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...options(store, mode), retention }));
    cleanup.push(() => server.close());
    return store;
  };

  it("parses the four verbs, passes values through verbatim and refuses everything else before the lock", () => {
    expect(parseAccountCommand(["list"])).toEqual({ operation: "account.list", input: {} });
    expect(parseAccountCommand(["list", "--limit", "20", "--cursor", "--x", "--data-dir", "/d"])).toEqual({ operation: "account.list", input: { limit: 20, cursor: "--x" }, dataDir: "/d" });
    expect(parseAccountCommand(["get", "acc-1", "--state-dir", "/s"])).toEqual({ operation: "account.get", input: { accountId: "acc-1" }, stateDir: "/s" });
    // The kind and IDs are the operation's to validate, on every path.
    expect(parseAccountCommand(["create", "robot", "--idempotency-key", "--k"])).toEqual({ operation: "account.create", input: { kind: "robot" }, idempotencyKey: "--k" });
    expect(parseAccountCommand(["disable", "acc-1", "--idempotency-key", "k"])).toEqual({ operation: "account.disable", input: { accountId: "acc-1" }, idempotencyKey: "k" });
    for (const args of [[], ["show"], ["get"], ["get", "--data-dir", "/d"], ["create"], ["disable"], ["list", "extra"], ["list", "--limit"], ["list", "--limit", "0x1"],
      ["list", "--limit", "1000"], ["list", "--limit", "-1"], ["list", "--limit", "1", "--limit", "2"], ["list", "--idempotency-key", "k"], ["get", "a", "--limit", "1"],
      ["get", "a", "b"], ["create", "human", "--cursor", "c"], ["disable", "a", "--idempotency-key", "k", "--idempotency-key", "k"], ["create", "human", "--token", "t"],
      ["list", "--password", "p"]]) {
      expect(() => parseAccountCommand(args), args.join(" ")).toThrow(/^Usage: account list/);
    }
    expect([["create", "human"], ["disable", "a"], ["list"], ["get", "a"], []].map(isAccountMutation)).toEqual([true, true, false, false, false]);
  });

  it("refuses a usage error before taking the lock or opening a store", async () => {
    const f = fixture("better-auth"), seen = observe();
    const { output, errors } = io(f);
    const error = await runAccountCommand(["create", "human", "--token", "secret-value", ...dirs(f)], output).then(() => null, (cause: Error) => cause);
    expect(error?.message).toMatch(/^Usage: account list/); expect(error?.message).not.toContain("secret-value");
    expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.opened).toHaveLength(0);
    expect(errors).toEqual([]); expect(f.lines).toEqual([]);
  });

  it("offline better-auth: the operator creates, lists, gets and disables under the held lock; a key is refused before any effect", async () => {
    const f = fixture("better-auth");
    const before = (await rows(f)).principals;
    const seen = observe();
    const usage = vi.spyOn(RealStore.prototype, "recordCredentialUsed");
    const human = (await run(f, ["create", "human"])).account;
    expect(human).toMatchObject({ kind: "human", status: "active", tokens: [], tokensTruncated: false });
    expect(["absent", null]).toContain(human.enrollment);
    const agent = (await run(f, ["create", "agent"])).account;
    expect(agent).toMatchObject({ kind: "agent", status: "active", enrollment: null, tokens: [] });
    const listed = await run(f, ["list", "--limit", "20"]);
    expect(listed.items.map((item: { accountId: string }) => item.accountId)).toEqual(expect.arrayContaining([human.accountId, agent.accountId]));
    expect((await run(f, ["get", agent.accountId])).account).toMatchObject({ accountId: agent.accountId, kind: "agent", status: "active", roles: { installation: [], projects: [] } });
    expect(await run(f, ["disable", agent.accountId])).toMatchObject({ account: { accountId: agent.accountId, kind: "agent", status: "disabled" }, changed: true, revokedTokens: 0 });
    expect((await run(f, ["get", agent.accountId])).account.status).toBe("disabled");
    const after = (await rows(f)).principals;
    // A key offline: no retention, so the write is refused before any reservation or account.
    for (const args of [["create", "human", "--idempotency-key", "k"], ["disable", human.accountId, "--idempotency-key", "k"]]) {
      expect(await refusal(f, args), args.join(" ")).toEqual({ category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" });
    }
    // Invalid input is the operation's refusal, with no effect.
    expect(await refusal(f, ["create", "robot"])).toMatchObject({ category: "invalid_request", status: 400, effect: "not_started" });
    expect(await refusal(f, ["get", "missing-account"])).toMatchObject({ category: "not_found", status: 404, reason: "account_not_found" });
    expect(await refusal(f, ["list", "--limit", "0"])).toMatchObject({ category: "invalid_request", status: 400 });
    expect(f.lines).toEqual([]);
    vi.restoreAllMocks();
    expect(await rows(f)).toEqual({ principals: after, records: [] });
    expect(after).toHaveLength(before.length + 2);
    expect(after).toEqual(expect.arrayContaining([`${human.accountId} human active`, `${agent.accountId} agent revoked`]));
    expect(seen.open.mock.calls.length).toBeGreaterThan(0);
    expect(usage).not.toHaveBeenCalled();
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it.each(["open", "token"])("offline %s: every valid account command answers accounts_not_enabled with no effect; input and key refusals come first", async mode => {
    const f = fixture(mode);
    const before = await rows(f);
    expect(await refusal(f, ["list"])).toEqual(notEnabled(null));
    expect(await refusal(f, ["get", "acc-1"])).toEqual(notEnabled(null));
    for (const args of [["create", "human"], ["disable", "acc-1"]]) expect(await refusal(f, args), args.join(" ")).toEqual(notEnabled("not_started"));
    // No retention offline: a key is refused before the mode gate, as is an invalid input.
    const invalid = (reason: string, effect: string | null) => ({ category: "invalid_request", status: 400, reason, retry: "none", effect });
    expect(await refusal(f, ["create", "agent", "--idempotency-key", "k"]))
      .toEqual({ category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" });
    expect(await refusal(f, ["create", "robot"])).toEqual(invalid("invalid_account_kind", "not_started"));
    expect(await refusal(f, ["get", "../x"])).toEqual(invalid("invalid_account_id", null));
    expect(await refusal(f, ["list", "--limit", "21"])).toEqual(invalid("invalid_limit", null));
    expect(f.lines).toEqual([]);
    expect(await rows(f)).toEqual(before);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("through the private socket in better-auth: the key is the header, a replay is the same DTO, a conflict is refused, and nothing runs offline", async () => {
    const f = fixture("better-auth");
    const store = await controller(f, "better-auth");
    const seen = observe();
    const created = await run(f, ["create", "human", "--idempotency-key", "k-1"]);
    expect(await run(f, ["create", "human", "--idempotency-key", "k-1"])).toEqual(created);
    expect(await refusal(f, ["create", "agent", "--idempotency-key", "k-1"])).toEqual({ category: "conflict", status: 409, reason: "idempotency_conflict", retry: "none", effect: "not_started" });
    const id = created.account.accountId as string;
    expect((await run(f, ["get", id])).account).toMatchObject({ accountId: id, kind: "human", status: "active" });
    expect((await run(f, ["list"])).items.map((item: { accountId: string }) => item.accountId)).toContain(id);
    const disabled = await run(f, ["disable", id, "--idempotency-key", "k-2"]);
    expect(disabled).toMatchObject({ account: { accountId: id, kind: "human", status: "disabled" }, changed: true });
    expect(await run(f, ["disable", id, "--idempotency-key", "k-2"])).toEqual(disabled);
    // Invalid input and a key that cannot be framed as a header: no effect.
    expect(await refusal(f, ["create", "robot", "--idempotency-key", "k-3"])).toMatchObject({ category: "invalid_request", status: 400, effect: "not_started" });
    expect(await refusal(f, ["create", "human", "--idempotency-key", "not a key"])).toMatchObject({ reason: "invalid_idempotency_key", effect: "not_started" });
    expect(await refusal(f, ["get", "missing-account"])).toMatchObject({ category: "not_found", status: 404, reason: "account_not_found" });
    expect(f.lines).toEqual([]);
    expect(seen.opened).toHaveLength(0);
    const state = await rows(f, store);
    expect(state.records).toEqual(["k-1 operator completed", "k-2 operator completed"]);
    // A disabled account is stored as a revoked principal.
    expect(state.principals).toContain(`${id} human revoked`);
  });

  it("through the private socket in token mode: every account command answers accounts_not_enabled", async () => {
    const f = fixture("token");
    const store = await controller(f, "token");
    const before = await rows(f, store);
    expect(await refusal(f, ["list"])).toEqual(notEnabled(null));
    expect(await refusal(f, ["get", "acc-1"])).toEqual(notEnabled(null));
    expect(await refusal(f, ["create", "human", "--idempotency-key", "k"])).toEqual(notEnabled("not_started"));
    expect(await refusal(f, ["disable", "acc-1"])).toEqual(notEnabled("not_started"));
    // Input and key refusals precede the mode gate on the socket too.
    const invalid = (reason: string, effect: string | null) => ({ category: "invalid_request", status: 400, reason, retry: "none", effect });
    expect(await refusal(f, ["get", "../x"])).toEqual(invalid("invalid_account_id", null));
    expect(await refusal(f, ["create", "robot", "--idempotency-key", "k"])).toEqual(invalid("invalid_account_kind", "not_started"));
    expect(await refusal(f, ["disable", "acc-1", "--idempotency-key", "bad/key"])).toEqual(invalid("invalid_idempotency_key", "not_started"));
    expect(f.lines).toEqual([]);
    expect(await rows(f, store)).toEqual(before);
  });

  it("a missing socket is not_started and never an offline fallback", async () => {
    const f = fixture("better-auth");
    owner(f);
    const seen = observe();
    for (const args of [["list"], ["get", "acc-1"], ["create", "human"], ["disable", "acc-1", "--idempotency-key", "k"]]) {
      expect(await refusal(f, args), args.join(" ")).toMatchObject({ category: "unavailable", reason: "admin_socket_missing" });
    }
    expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });

  it("a malformed or unsafe socket reply is never echoed: reads are admin_invalid_response, writes an unknown outcome", async () => {
    const f = fixture("better-auth");
    owner(f);
    let next: { status: number; body: unknown } = { status: 200, body: {} };
    const fake = createServer((request, response) => {
      request.resume();
      request.on("end", () => { response.writeHead(next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(next.body)); });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    const seen = observe();
    const summary = (accountId: string) => ({ accountId, kind: "agent", status: "active", enrollment: null, tokens: [], tokensTruncated: false });
    const detail = { ...summary("acc-1"), roles: { installation: [], projects: [] }, adminRevision: "0" };
    const disabled = { account: { accountId: "acc-1", kind: "agent", status: "disabled" }, changed: true, revokedTokens: 0, reclaimedSessions: 0, sessionsRemaining: false };
    const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };
    const invalid = { category: "unavailable", reason: "admin_invalid_response" };
    const cases: ReadonlyArray<[name: string, args: string[], status: number, body: unknown, expected: Record<string, unknown>]> = [
      ["a list with an extra field", ["list"], 200, { items: [], nextCursor: null, secret: "s3cret-value" }, invalid],
      ["a list item with a secret", ["list"], 200, { items: [{ ...summary("acc-1"), token: "s3cret-value" }], nextCursor: null }, invalid],
      ["a list out of order", ["list"], 200, { items: [summary("acc-2"), summary("acc-1")], nextCursor: null }, invalid],
      ["a cursor that is not the last item", ["list"], 200, { items: [summary("acc-1"), summary("acc-2")], nextCursor: "acc-1" }, invalid],
      ["a get without roles", ["get", "acc-1"], 200, { account: summary("acc-1") }, invalid],
      ["a get without an admin revision", ["get", "acc-1"], 200, { account: { ...summary("acc-1"), roles: { installation: [], projects: [] } } }, invalid],
      ["a get with a malformed admin revision", ["get", "acc-1"], 200, { account: { ...detail, adminRevision: "ABC" } }, invalid],
      ["a get with an uppercase admin revision", ["get", "acc-1"], 200, { account: { ...detail, adminRevision: "0123456789ABCDEF0123456789ABCDEF" } }, invalid],
      ["a read error with an effect", ["get", "acc-1"], 404, { error: { category: "not_found", status: 404, reason: "x", retry: "none", effect: "committed" } }, invalid],
      ["a create with a token", ["create", "agent"], 200, { account: { ...summary("acc-1"), tokens: [{ tokenId: "0".repeat(36), label: "l", status: "active", createdAt: "2026-01-01T00:00:00.000Z", expiresAt: null, revokedAt: null }] } }, unknown],
      ["a create that is disabled", ["create", "agent"], 200, { account: { ...summary("acc-1"), status: "disabled" } }, unknown],
      ["a create with a secret", ["create", "agent"], 200, { account: summary("acc-1"), secret: "s3cret-value" }, unknown],
      ["a disable that is still active", ["disable", "acc-1"], 200, { ...disabled, account: { ...disabled.account, status: "active" } }, unknown],
      ["a disable with a negative count", ["disable", "acc-1"], 200, { ...disabled, revokedTokens: -1 }, unknown],
      ["a write error with an extra field", ["disable", "acc-1"], 409, { error: { category: "conflict", status: 409, reason: "x", retry: "none", effect: "not_started", detail: "s3cret-value" } }, unknown],
      ["a write error whose status is not its category's", ["create", "human"], 500, { error: { category: "conflict", status: 409, reason: "x", retry: "none", effect: "not_started" } }, unknown],
    ];
    for (const [name, args, status, body, expected] of cases) {
      next = { status, body };
      const error = await refusal(f, args);
      expect(error, name).toMatchObject(expected);
      expect(JSON.stringify(error), name).not.toContain("s3cret");
    }
    expect(f.lines).toEqual([]);
    // The exact released DTOs pass, unchanged.
    for (const [args, body] of [[["list"], { items: [summary("acc-1"), summary("acc-2")], nextCursor: "acc-2" }], [["get", "acc-1"], { account: detail }],
      [["create", "agent"], { account: summary("acc-1") }], [["disable", "acc-1"], disabled]] as const) {
      next = { status: 200, body };
      expect(await run(f, [...args])).toEqual(body);
    }
    // A controller's exact refusal is decoded as it was sent.
    next = { status: 503, body: { error: notEnabled("not_started") } };
    expect(await refusal(f, ["create", "human"])).toEqual(notEnabled("not_started"));
    next = { status: 503, body: { error: notEnabled(null) } };
    expect(await refusal(f, ["list"])).toEqual(notEnabled(null));
    expect(seen.opened).toHaveLength(0);
  });

  it("a socket timeout after a write was submitted is an unknown outcome, never an offline fallback", async () => {
    const f = fixture("better-auth");
    owner(f);
    const silent = createServer(request => { request.resume(); });
    await new Promise<void>(resolve => silent.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { silent.closeAllConnections(); return new Promise<void>(resolve => silent.close(() => resolve())); });
    const seen = observe();
    const { output } = io(f);
    await expect(runAccountCommand(["create", "agent", ...dirs(f)], output, 300))
      .rejects.toMatchObject({ error: { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" } });
    expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });
});

describe("role and admin-role CLI mount (D3-1b)", () => {
  type Command = "role" | "admin-role";
  const dirs = (f: ReturnType<typeof fixture>) => ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
  const io = (f: ReturnType<typeof fixture>) => { const errors: string[] = []; return { errors, output: { write: f.write, reportError: (line: string) => { errors.push(line); } } }; };
  const refusal = async (f: ReturnType<typeof fixture>, command: Command, args: string[]) => {
    const { output, errors } = io(f);
    try { await runRoleCommand(command, [...args, ...dirs(f)], output, 2_000); }
    catch (error) { expect(errors).toEqual([]); return (error as { error: unknown }).error; }
    expect(errors).toHaveLength(1);
    return (JSON.parse(errors[0]) as { error: unknown }).error;
  };
  /** A released role answer; the assertions check every field. */
  type RoleAnswer = { revision: string; [field: string]: unknown };
  const run = async (f: ReturnType<typeof fixture>, command: Command, args: string[]): Promise<RoleAnswer> => {
    const { output, errors } = io(f);
    await runRoleCommand(command, [...args, ...dirs(f)], output, 2_000);
    expect(errors).toEqual([]);
    return JSON.parse(f.lines.pop()!) as RoleAnswer;
  };
  const account = async (f: ReturnType<typeof fixture>, args: string[]): Promise<{ account: { accountId: string; adminRevision?: string } }> => {
    const { output, errors } = io(f);
    await runAccountCommand([...args, ...dirs(f)], output, 2_000);
    expect(errors).toEqual([]);
    return JSON.parse(f.lines.pop()!) as { account: { accountId: string; adminRevision?: string } };
  };
  const seed = (f: ReturnType<typeof fixture>) => {
    const seeded = new stores.SqliteStateStore(f.paths.databasePath);
    seeded.saveKnowledgeProject({ id: "project-a", name: "Alpha", status: "active", revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "fixture");
    seeded.close();
  };
  const rows = (f: ReturnType<typeof fixture>, store?: stores.SqliteStateStore) => {
    const read = (db: ReturnType<typeof ownedFixtureDatabase>) => ({
      grants: (db.prepare("SELECT account_id, role, scope_kind, project_id FROM account_grants ORDER BY account_id, role").all() as Array<Record<string, unknown>>)
        .map(row => `${row.account_id} ${row.role} ${row.scope_kind} ${row.project_id ?? "-"}`),
      records: (db.prepare("SELECT idempotency_key, principal, state FROM operation_idempotency ORDER BY idempotency_key").all() as Array<Record<string, unknown>>)
        .map(row => `${row.idempotency_key} ${row.principal} ${row.state}`),
    });
    if (store) return store.admission.run(() => read(ownedFixtureDatabase(store)));
    const owned = new RealStore(f.paths.databasePath);
    try { return Promise.resolve(read(ownedFixtureDatabase(owned))); } finally { owned.close(); }
  };
  const notEnabled = (effect: string | null) => ({ category: "unavailable", status: 503, reason: "accounts_not_enabled", retry: "none", effect });
  const keyUnavailable = { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" };
  const REVISION = /^(?:0|[0-9a-f]{32})$/;
  const controller = async (f: ReturnType<typeof fixture>, mode: string) => {
    owner(f);
    const store = new stores.SqliteStateStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    const retention = await initializeOperationRetention({ store, now: Date.now, logs: { controller: vi.fn() } });
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...options(store, mode), retention }));
    cleanup.push(() => server.close());
    return store;
  };

  it("parses the five verbs with their positional values verbatim and refuses everything else before the lock", () => {
    expect(parseRoleCommand("role", ["list", "project-a"])).toEqual({ operation: "role.list", input: { projectId: "project-a" } });
    expect(parseRoleCommand("role", ["list", "project-a", "--limit", "20", "--cursor", "--x", "--data-dir", "/d", "--state-dir", "/s"]))
      .toEqual({ operation: "role.list", input: { projectId: "project-a", limit: 20, cursor: "--x" }, dataDir: "/d", stateDir: "/s" });
    // The IDs, the role and the revision are the operation's to validate, on every path.
    expect(parseRoleCommand("role", ["grant", "p", "acc-1", "robot", "--expected-revision", "--r", "--idempotency-key", "--k"]))
      .toEqual({ operation: "role.grant", input: { projectId: "p", accountId: "acc-1", role: "robot", expectedRevision: "--r" }, idempotencyKey: "--k" });
    expect(parseRoleCommand("role", ["revoke", "p", "acc-1", "reader", "--expected-revision", "0"]))
      .toEqual({ operation: "role.revoke", input: { projectId: "p", accountId: "acc-1", role: "reader", expectedRevision: "0" } });
    expect(parseRoleCommand("admin-role", ["grant", "acc-1", "--expected-revision", "0", "--idempotency-key", "k", "--data-dir", "/d"]))
      .toEqual({ operation: "admin_role.grant", input: { accountId: "acc-1", expectedRevision: "0" }, idempotencyKey: "k", dataDir: "/d" });
    expect(parseRoleCommand("admin-role", ["revoke", "acc-1", "--expected-revision", "0"]))
      .toEqual({ operation: "admin_role.revoke", input: { accountId: "acc-1", expectedRevision: "0" } });
    const refused: Array<[Command, string[]]> = [
      ["role", []], ["role", ["show"]], ["role", ["list"]], ["role", ["list", "--limit", "1"]], ["role", ["list", "p", "extra"]], ["role", ["list", "p", "--limit"]],
      ["role", ["list", "p", "--limit", "0x1"]], ["role", ["list", "p", "--limit", "1000"]], ["role", ["list", "p", "--limit", "1", "--limit", "2"]],
      ["role", ["list", "p", "--idempotency-key", "k"]], ["role", ["list", "p", "--expected-revision", "0"]],
      ["role", ["grant", "p", "a", "reader"]], ["role", ["grant", "p", "a", "--expected-revision", "0"]], ["role", ["grant", "p", "a", "reader", "--cursor", "c", "--expected-revision", "0"]],
      ["role", ["revoke", "p", "a", "reader", "--expected-revision", "0", "--expected-revision", "0"]], ["role", ["revoke", "p", "a", "reader", "extra", "--expected-revision", "0"]],
      ["role", ["grant", "p", "a", "reader", "--expected-revision", "0", "--token", "t"]], ["role", ["grant", "--project", "p", "a", "reader", "--expected-revision", "0"]],
      ["admin-role", []], ["admin-role", ["list"]], ["admin-role", ["grant"]], ["admin-role", ["grant", "a"]], ["admin-role", ["grant", "--expected-revision", "0"]],
      ["admin-role", ["revoke", "a", "b", "--expected-revision", "0"]], ["admin-role", ["grant", "a", "--expected-revision", "0", "--limit", "1"]],
      ["admin-role", ["grant", "a", "--expected-revision", "0", "--idempotency-key"]],
    ];
    for (const [command, args] of refused) expect(() => parseRoleCommand(command, args), `${command} ${args.join(" ")}`).toThrow(/^Usage: role list/);
    expect([["grant"], ["revoke"], ["list"], []].map(args => isRoleMutation("role", args))).toEqual([true, true, false, false]);
    expect([["grant"], ["revoke"], ["list"]].map(args => isRoleMutation("admin-role", args))).toEqual([true, true, false]);
  });

  it("refuses a usage error before taking the lock or opening a store, without echoing values", async () => {
    const f = fixture("better-auth"), seen = observe();
    const { output, errors } = io(f);
    const error = await runRoleCommand("role", ["grant", "p", "a", "reader", "--token", "secret-value", ...dirs(f)], output).then(() => null, (cause: Error) => cause);
    expect(error?.message).toMatch(/^Usage: role list/); expect(error?.message).not.toContain("secret-value");
    expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.opened).toHaveLength(0);
    expect(errors).toEqual([]); expect(f.lines).toEqual([]);
  });

  it("offline better-auth: the operator lists, grants and revokes project roles and the admin role at exact revisions; a key is refused before any effect", async () => {
    const f = fixture("better-auth");
    seed(f);
    const human = (await account(f, ["create", "human"])).account.accountId;
    const agent = (await account(f, ["create", "agent"])).account.accountId;
    const seen = observe();
    const usage = vi.spyOn(RealStore.prototype, "recordCredentialUsed");
    const empty = await run(f, "role", ["list", "project-a"]);
    expect(empty).toEqual({ projectId: "project-a", revision: expect.stringMatching(REVISION), items: [], nextCursor: null });
    const granted = await run(f, "role", ["grant", "project-a", agent, "operator", "--expected-revision", empty.revision]);
    expect(granted).toEqual({ projectId: "project-a", accountId: agent, role: "operator", granted: true, changed: true, revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(granted.revision).not.toBe(empty.revision);
    // A stale revision is a conflict before any write.
    expect(await refusal(f, "role", ["grant", "project-a", human, "reader", "--expected-revision", empty.revision]))
      .toMatchObject({ category: "conflict", status: 409, reason: "role_revision_conflict", effect: "not_started" });
    const listed = await run(f, "role", ["list", "project-a", "--limit", "20"]);
    expect(listed).toEqual({ projectId: "project-a", revision: granted.revision, items: [{ accountId: agent, kind: "agent", status: "active", roles: ["operator"] }], nextCursor: null });
    const revoked = await run(f, "role", ["revoke", "project-a", agent, "operator", "--expected-revision", listed.revision]);
    expect(revoked).toMatchObject({ projectId: "project-a", accountId: agent, role: "operator", granted: false, changed: true });
    // The installation admin role, at the revision account get releases.
    const adminRevision = (await account(f, ["get", human])).account.adminRevision!;
    expect(adminRevision).toMatch(REVISION);
    const admin = await run(f, "admin-role", ["grant", human, "--expected-revision", adminRevision]);
    expect(admin).toEqual({ projectId: null, accountId: human, role: "admin", granted: true, changed: true, revision: expect.stringMatching(/^[0-9a-f]{32}$/) });
    expect(await refusal(f, "admin-role", ["grant", human, "--expected-revision", adminRevision])).toMatchObject({ reason: "role_revision_conflict", effect: "not_started" });
    // The live operator may revoke the last admin.
    const fresh = (await account(f, ["get", human])).account.adminRevision!;
    expect(fresh).toBe(admin.revision);
    expect(await run(f, "admin-role", ["revoke", human, "--expected-revision", fresh])).toMatchObject({ projectId: null, accountId: human, role: "admin", granted: false, changed: true });
    const after = await rows(f);
    // A key offline: no retention, so every mutation is refused before any reservation or grant.
    for (const [command, args] of [["role", ["grant", "project-a", agent, "reader", "--expected-revision", revoked.revision, "--idempotency-key", "k"]],
      ["role", ["revoke", "project-a", agent, "reader", "--expected-revision", revoked.revision, "--idempotency-key", "k"]],
      ["admin-role", ["grant", human, "--expected-revision", "0", "--idempotency-key", "k"]], ["admin-role", ["revoke", human, "--expected-revision", "0", "--idempotency-key", "k"]]] as Array<[Command, string[]]>) {
      expect(await refusal(f, command, args), `${command} ${args.join(" ")}`).toEqual(keyUnavailable);
    }
    // Invalid input is the operation's refusal, with no effect.
    expect(await refusal(f, "role", ["grant", "project-a", agent, "admin", "--expected-revision", revoked.revision])).toMatchObject({ category: "invalid_request", status: 400, effect: "not_started" });
    expect(await refusal(f, "role", ["grant", "project-a", agent, "reader", "--expected-revision", "ABC"])).toMatchObject({ category: "invalid_request", status: 400, effect: "not_started" });
    expect(await refusal(f, "role", ["list", "project-a", "--limit", "21"])).toMatchObject({ category: "invalid_request", status: 400, effect: null });
    expect(await refusal(f, "role", ["list", "../x"])).toMatchObject({ category: "invalid_request", status: 400, effect: null });
    expect(f.lines).toEqual([]);
    vi.restoreAllMocks();
    expect(await rows(f)).toEqual(after);
    expect(after.records).toEqual([]);
    expect(after.grants).toEqual([]);
    expect(seen.open.mock.calls.length).toBeGreaterThan(0);
    expect(usage).not.toHaveBeenCalled();
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it.each(["open", "token"])("offline %s: every valid role command answers accounts_not_enabled with no effect; input and key refusals come first", async mode => {
    const f = fixture(mode);
    seed(f);
    const before = await rows(f);
    expect(await refusal(f, "role", ["list", "project-a"])).toEqual(notEnabled(null));
    for (const [command, args] of [["role", ["grant", "project-a", "acc-1", "reader", "--expected-revision", "0"]], ["role", ["revoke", "project-a", "acc-1", "reader", "--expected-revision", "0"]],
      ["admin-role", ["grant", "acc-1", "--expected-revision", "0"]], ["admin-role", ["revoke", "acc-1", "--expected-revision", "0"]]] as Array<[Command, string[]]>) {
      expect(await refusal(f, command, args), `${command} ${args.join(" ")}`).toEqual(notEnabled("not_started"));
    }
    expect(await refusal(f, "role", ["grant", "project-a", "acc-1", "reader", "--expected-revision", "0", "--idempotency-key", "k"])).toEqual(keyUnavailable);
    expect(await refusal(f, "admin-role", ["grant", "acc-1", "--expected-revision", "zz"])).toMatchObject({ category: "invalid_request", status: 400, effect: "not_started" });
    expect(await refusal(f, "role", ["list", "project-a", "--limit", "21"])).toMatchObject({ category: "invalid_request", status: 400, effect: null });
    expect(f.lines).toEqual([]);
    expect(await rows(f)).toEqual(before);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("through the private socket in better-auth: the key is the header, a replay is the same DTO, a changed request conflicts, and nothing runs offline", async () => {
    const f = fixture("better-auth");
    seed(f);
    const agent = (await account(f, ["create", "agent"])).account.accountId;
    const store = await controller(f, "better-auth");
    const seen = observe();
    const { revision } = await run(f, "role", ["list", "project-a"]);
    const granted = await run(f, "role", ["grant", "project-a", agent, "reader", "--expected-revision", revision, "--idempotency-key", "g-1"]);
    expect(granted).toMatchObject({ projectId: "project-a", accountId: agent, role: "reader", granted: true, changed: true });
    // The replay is the retained answer, not a second evaluation against the moved revision.
    expect(await run(f, "role", ["grant", "project-a", agent, "reader", "--expected-revision", revision, "--idempotency-key", "g-1"])).toEqual(granted);
    expect(await refusal(f, "role", ["grant", "project-a", agent, "operator", "--expected-revision", revision, "--idempotency-key", "g-1"]))
      .toEqual({ category: "conflict", status: 409, reason: "idempotency_conflict", retry: "none", effect: "not_started" });
    // Unkeyed, the same request at the old revision is now stale.
    expect(await refusal(f, "role", ["grant", "project-a", agent, "reader", "--expected-revision", revision]))
      .toMatchObject({ category: "conflict", status: 409, reason: "role_revision_conflict", effect: "not_started" });
    expect((await run(f, "role", ["list", "project-a"])).items).toEqual([{ accountId: agent, kind: "agent", status: "active", roles: ["reader"] }]);
    const revoked = await run(f, "role", ["revoke", "project-a", agent, "reader", "--expected-revision", granted.revision, "--idempotency-key", "r-1"]);
    expect(revoked).toMatchObject({ granted: false, changed: true });
    expect(await refusal(f, "role", ["revoke", "project-a", agent, "reader", "--expected-revision", granted.revision, "--idempotency-key", "bad key"]))
      .toMatchObject({ reason: "invalid_idempotency_key", effect: "not_started" });
    expect(f.lines).toEqual([]);
    expect(seen.opened).toHaveLength(0);
    const state = await rows(f, store);
    expect(state.records).toEqual(["g-1 operator completed", "r-1 operator completed"]);
    expect(state.grants).toEqual([]);
  });

  it("through the private socket in token mode: every role command answers accounts_not_enabled", async () => {
    const f = fixture("token");
    seed(f);
    const store = await controller(f, "token");
    const before = await rows(f, store);
    expect(await refusal(f, "role", ["list", "project-a"])).toEqual(notEnabled(null));
    expect(await refusal(f, "role", ["grant", "project-a", "acc-1", "reader", "--expected-revision", "0", "--idempotency-key", "k"])).toEqual(notEnabled("not_started"));
    expect(await refusal(f, "admin-role", ["revoke", "acc-1", "--expected-revision", "0"])).toEqual(notEnabled("not_started"));
    expect(await refusal(f, "admin-role", ["grant", "acc-1", "--expected-revision", "0", "--idempotency-key", "bad/key"]))
      .toEqual({ category: "invalid_request", status: 400, reason: "invalid_idempotency_key", retry: "none", effect: "not_started" });
    expect(f.lines).toEqual([]);
    expect(await rows(f, store)).toEqual(before);
  });

  it("a missing socket is not_started and never an offline fallback", async () => {
    const f = fixture("better-auth");
    owner(f);
    const seen = observe();
    for (const [command, args] of [["role", ["list", "p"]], ["role", ["grant", "p", "a", "reader", "--expected-revision", "0"]],
      ["admin-role", ["revoke", "a", "--expected-revision", "0", "--idempotency-key", "k"]]] as Array<[Command, string[]]>) {
      expect(await refusal(f, command, args), `${command} ${args.join(" ")}`).toMatchObject({ category: "unavailable", reason: "admin_socket_missing" });
    }
    expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });

  it("a malformed or unsafe socket reply is never echoed: reads are admin_invalid_response, writes an unknown outcome", async () => {
    const f = fixture("better-auth");
    owner(f);
    let next: { status: number; body: unknown } = { status: 200, body: {} };
    const requests: Array<{ url: string | undefined; key: string | string[] | undefined; body: string }> = [];
    const fake = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", chunk => chunks.push(chunk as Buffer));
      request.on("end", () => {
        requests.push({ url: request.url, key: request.headers["idempotency-key"], body: Buffer.concat(chunks).toString("utf8") });
        response.writeHead(next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(next.body));
      });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    const seen = observe();
    const revision = "0123456789abcdef0123456789abcdef";
    const item = (accountId: string) => ({ accountId, kind: "agent", status: "active", roles: ["reader"] });
    const list = { projectId: "p", revision, items: [item("acc-1"), item("acc-2")], nextCursor: null };
    const change = { projectId: "p", accountId: "acc-1", role: "reader", granted: true, changed: true, revision };
    const adminChange = { projectId: null, accountId: "acc-1", role: "admin", granted: false, changed: true, revision };
    const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };
    const invalid = { category: "unavailable", reason: "admin_invalid_response" };
    const grant = ["grant", "p", "acc-1", "reader", "--expected-revision", "0"], adminRevoke = ["revoke", "acc-1", "--expected-revision", "0"];
    const cases: ReadonlyArray<[name: string, command: Command, args: string[], status: number, body: unknown, expected: Record<string, unknown>]> = [
      ["a list with an extra field", "role", ["list", "p"], 200, { ...list, secret: "s3cret-value" }, invalid],
      ["a list item with a secret", "role", ["list", "p"], 200, { ...list, items: [{ ...item("acc-1"), token: "s3cret-value" }] }, invalid],
      ["a list with an uppercase revision", "role", ["list", "p"], 200, { ...list, revision: revision.toUpperCase() }, invalid],
      ["a list with a numeric revision", "role", ["list", "p"], 200, { ...list, revision: 0 }, invalid],
      ["a list with the admin role", "role", ["list", "p"], 200, { ...list, items: [{ ...item("acc-1"), roles: ["admin"] }] }, invalid],
      ["a list item with the stored status", "role", ["list", "p"], 200, { ...list, items: [{ ...item("acc-1"), status: "revoked" }] }, invalid],
      ["a read error with an effect", "role", ["list", "p"], 404, { error: { category: "not_found", status: 404, reason: "x", retry: "none", effect: "committed" } }, invalid],
      ["a grant with a secret", "role", grant, 200, { ...change, secret: "s3cret-value" }, unknown],
      ["a grant with a short revision", "role", grant, 200, { ...change, revision: "abc" }, unknown],
      ["a grant without changed", "role", grant, 200, { projectId: "p", accountId: "acc-1", role: "reader", granted: true, revision }, unknown],
      ["an admin change with a project", "admin-role", adminRevoke, 200, { ...adminChange, projectId: "p" }, unknown],
      ["an admin change of a project role", "admin-role", adminRevoke, 200, { ...adminChange, role: "maintainer" }, unknown],
      ["a write error with an extra field", "admin-role", adminRevoke, 409, { error: { category: "conflict", status: 409, reason: "role_revision_conflict", retry: "none", effect: "not_started", detail: "s3cret-value" } }, unknown],
      ["a write error whose status is not its category's", "role", grant, 500, { error: { category: "conflict", status: 409, reason: "x", retry: "none", effect: "not_started" } }, unknown],
    ];
    for (const [name, command, args, status, body, expected] of cases) {
      next = { status, body };
      const error = await refusal(f, command, args);
      expect(error, name).toMatchObject(expected);
      expect(JSON.stringify(error), name).not.toContain("s3cret");
    }
    expect(f.lines).toEqual([]);
    // The exact released DTOs pass, unchanged, each on its own path with its own input and key.
    requests.length = 0;
    for (const [command, args, body] of [["role", ["list", "p", "--limit", "2"], { ...list, nextCursor: "acc-2" }], ["role", [...grant, "--idempotency-key", "g-1"], change],
      ["admin-role", adminRevoke, adminChange]] as Array<[Command, string[], unknown]>) {
      next = { status: 200, body };
      expect(await run(f, command, args)).toEqual(body);
    }
    expect(requests.map(each => [each.url, each.key, JSON.parse(each.body)])).toEqual([
      ["/api/operations/role.list", undefined, { projectId: "p", limit: 2 }],
      ["/api/operations/role.grant", "g-1", { projectId: "p", accountId: "acc-1", role: "reader", expectedRevision: "0" }],
      ["/api/operations/admin_role.revoke", undefined, { accountId: "acc-1", expectedRevision: "0" }],
    ]);
    // A controller's exact refusal is decoded as it was sent.
    const conflict = { category: "conflict", status: 409, reason: "role_revision_conflict", retry: "none", effect: "not_started" };
    next = { status: 409, body: { error: conflict } };
    expect(await refusal(f, "role", grant)).toEqual(conflict);
    next = { status: 503, body: { error: notEnabled(null) } };
    expect(await refusal(f, "role", ["list", "p"])).toEqual(notEnabled(null));
    expect(seen.opened).toHaveLength(0);
  });

  it("a released socket reply that answers another request is never printed: reads are admin_invalid_response, writes an unknown outcome, each sent once", async () => {
    const f = fixture("better-auth");
    owner(f);
    let next: { status: number; body: unknown } = { status: 200, body: {} };
    let requests = 0;
    const fake = createServer((request, response) => {
      request.resume();
      request.on("end", () => { requests++; response.writeHead(next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(next.body)); });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    const seen = observe();
    const r1 = "0123456789abcdef0123456789abcdef", r2 = "fedcba9876543210fedcba9876543210";
    const item = (accountId: string) => ({ accountId, kind: "agent", status: "active", roles: ["reader"] });
    const page = (items: string[], nextCursor: string | null, projectId = "p") => ({ projectId, revision: r1, items: items.map(item), nextCursor });
    const change = (fields: Record<string, unknown>) => ({ projectId: "p", accountId: "acc-1", role: "reader", granted: true, changed: true, revision: r2, ...fields });
    const admin = (fields: Record<string, unknown>) => ({ projectId: null, accountId: "acc-1", role: "admin", granted: true, changed: true, revision: r2, ...fields });
    const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };
    const invalid = { category: "unavailable", reason: "admin_invalid_response" };
    const grant = ["grant", "p", "acc-1", "reader", "--expected-revision", r1], revoke = ["revoke", "p", "acc-1", "reader", "--expected-revision", r1];
    const adminGrant = ["grant", "acc-1", "--expected-revision", r1], adminRevoke = ["revoke", "acc-1", "--expected-revision", "0"];
    // Every body has the released shape of some role operation; none answers the request it is sent for.
    const cases: ReadonlyArray<[name: string, command: Command, args: string[], body: unknown, expected: Record<string, unknown>]> = [
      ["a list of another project", "role", ["list", "p"], page(["acc-1"], null, "q"), invalid],
      ["a list longer than the requested limit", "role", ["list", "p", "--limit", "1"], page(["acc-1", "acc-2"], null), invalid],
      ["a list starting at the cursor", "role", ["list", "p", "--cursor", "acc-1"], page(["acc-1", "acc-2"], null), invalid],
      ["a list starting before the cursor", "role", ["list", "p", "--cursor", "acc-2"], page(["acc-1", "acc-3"], null), invalid],
      ["a next cursor on a page short of the requested limit", "role", ["list", "p", "--limit", "3"], page(["acc-1", "acc-2"], "acc-2"), invalid],
      ["a next cursor on a page short of the default limit", "role", ["list", "p"], page(["acc-1", "acc-2"], "acc-2"), invalid],
      ["a grant on another project", "role", grant, change({ projectId: "q" }), unknown],
      ["a grant to another account", "role", grant, change({ accountId: "acc-2" }), unknown],
      ["a grant of another role", "role", grant, change({ role: "operator" }), unknown],
      ["a revoke answered as a grant", "role", revoke, change({}), unknown],
      ["a grant answered as a revoke", "role", grant, change({ granted: false }), unknown],
      ["a change that kept the expected revision", "role", grant, change({ revision: r1 }), unknown],
      ["a change back to the zero revision", "role", revoke, change({ granted: false, revision: "0" }), unknown],
      ["no change at another revision", "role", grant, change({ changed: false }), unknown],
      ["an admin grant to another account", "admin-role", adminGrant, admin({ accountId: "acc-2" }), unknown],
      ["an admin grant answered as a revoke", "admin-role", adminGrant, admin({ granted: false }), unknown],
      ["an admin change that kept the expected revision", "admin-role", adminGrant, admin({ revision: r1 }), unknown],
      ["no admin change at another revision", "admin-role", adminRevoke, admin({ granted: false, changed: false, revision: r1 }), unknown],
      // A request the operation would refuse: still submitted once, and no 200 reply can answer it.
      ["a list for a zero limit", "role", ["list", "p", "--limit", "0"], page([], null), invalid],
      ["a list for a limit above the page size", "role", ["list", "p", "--limit", "21"], page(["acc-1"], null), invalid],
      ["a list after a cursor outside the ID grammar", "role", ["list", "p", "--cursor", "../x"], page([], null), invalid],
      ["a change from a revision outside the grammar", "role", ["grant", "p", "acc-1", "reader", "--expected-revision", "ABC"], change({}), unknown],
      ["a change from an uppercase revision", "role", ["revoke", "p", "acc-1", "reader", "--expected-revision", r1.toUpperCase()], change({ granted: false }), unknown],
      ["an admin change from a revision outside the grammar", "admin-role", ["grant", "acc-1", "--expected-revision", "ABC"], admin({}), unknown],
    ];
    for (const [name, command, args, body, expected] of cases) {
      next = { status: 200, body };
      const before = requests;
      expect(await refusal(f, command, args), name).toMatchObject(expected);
      // One request: no retry and no other path after the socket answered.
      expect(requests - before, name).toBe(1);
    }
    expect(f.lines).toEqual([]);
    // Positive controls: the answers to exactly these requests pass, unchanged.
    const controls: ReadonlyArray<[command: Command, args: string[], body: unknown]> = [
      ["role", ["list", "p"], page(["acc-1", "acc-2"], null)],
      ["role", ["list", "p", "--limit", "2"], page(["acc-1", "acc-2"], null)],
      ["role", ["list", "p", "--limit", "2", "--cursor", "acc-1"], page(["acc-2", "acc-3"], "acc-3")],
      ["role", ["list", "p", "--cursor", "acc-9"], page([], null)],
      ["role", grant, change({})],
      ["role", grant, change({ changed: false, revision: r1 })],
      ["role", revoke, change({ granted: false })],
      ["role", ["grant", "p", "acc-1", "reader", "--expected-revision", "0"], change({})],
      ["admin-role", adminGrant, admin({})],
      ["admin-role", adminRevoke, admin({ granted: false, changed: false, revision: "0" })],
      ["admin-role", ["revoke", "acc-1", "--expected-revision", r1], admin({ granted: false })],
    ];
    for (const [command, args, body] of controls) {
      next = { status: 200, body };
      expect(await run(f, command, args), `${command} ${args.join(" ")}`).toEqual(body);
    }
    // A refusal keeps its precedence: it is decoded as sent, never checked against the request.
    const invalidLimit = { category: "invalid_request", status: 400, reason: "invalid_limit", retry: "none", effect: null };
    next = { status: 400, body: { error: invalidLimit } };
    expect(await refusal(f, "role", ["list", "p", "--limit", "21"])).toEqual(invalidLimit);
    next = { status: 503, body: { error: notEnabled("not_started") } };
    expect(await refusal(f, "admin-role", adminGrant)).toEqual(notEnabled("not_started"));
    expect(seen.opened).toHaveLength(0);
  });

  it("a socket timeout after a write was submitted is an unknown outcome, never an offline fallback", async () => {
    const f = fixture("better-auth");
    owner(f);
    const silent = createServer(request => { request.resume(); });
    await new Promise<void>(resolve => silent.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { silent.closeAllConnections(); return new Promise<void>(resolve => silent.close(() => resolve())); });
    const seen = observe();
    const { output } = io(f);
    for (const [command, args] of [["role", ["revoke", "p", "a", "reader", "--expected-revision", "0"]], ["admin-role", ["grant", "a", "--expected-revision", "0"]]] as Array<[Command, string[]]>) {
      await expect(runRoleCommand(command, [...args, ...dirs(f)], output, 300))
        .rejects.toMatchObject({ error: { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" } });
    }
    expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });
});

describe("account token-issue and token-revoke CLI mount (D3-1c)", () => {
  const dirs = (f: ReturnType<typeof fixture>) => ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
  const io = (f: ReturnType<typeof fixture>) => { const errors: string[] = []; return { errors, output: { write: f.write, reportError: (line: string) => { errors.push(line); } } }; };
  /** The command's public refusal, whether it was returned (rejected) or reported inside admission; never with a token. */
  const refusal = async (f: ReturnType<typeof fixture>, args: string[]) => {
    const { output, errors } = io(f);
    try { await runAccountCommand([...args, ...dirs(f)], output, 2_000); }
    catch (error) { expect(errors).toEqual([]); expect(JSON.stringify(error)).not.toContain("wts_"); return (error as { error: unknown }).error; }
    expect(errors).toHaveLength(1); expect(errors[0]).not.toContain("wts_");
    return (JSON.parse(errors[0]) as { error: unknown }).error;
  };
  type Issued = { accountId: string; tokenId: string; expiresAt: string | null; token?: string };
  type Answer = Issued & { changed?: boolean; account?: { accountId: string; tokens: Array<{ tokenId: string; status: string }> } };
  /** One command's single answer on standard output; standard error stays empty. */
  const run = async (f: ReturnType<typeof fixture>, args: string[]): Promise<Answer> => {
    const { output, errors } = io(f);
    await runAccountCommand([...args, ...dirs(f)], output, 2_000);
    expect(errors).toEqual([]);
    expect(f.lines).toHaveLength(1);
    return JSON.parse(f.lines.pop()!) as Answer;
  };
  const TOKEN = /^wts_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})_[0-9a-f]{64}$/;
  const notEnabled = (effect: string | null) => ({ category: "unavailable", status: 503, reason: "accounts_not_enabled", retry: "none", effect });
  const invalid = (reason: string) => ({ category: "invalid_request", status: 400, reason, retry: "none", effect: "not_started" });
  const keyUnavailable = { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" };
  const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };
  const records = (store: stores.SqliteStateStore) => store.admission.run(() => (ownedFixtureDatabase(store)
    .prepare("SELECT idempotency_key, principal, state FROM operation_idempotency ORDER BY idempotency_key").all() as Array<Record<string, unknown>>)
    .map(row => `${row.idempotency_key} ${row.principal} ${row.state}`));
  /** Every byte the database holds on disk. */
  const databaseBytes = (f: ReturnType<typeof fixture>) => ["", "-wal", "-journal"].map(suffix => `${f.paths.databasePath}${suffix}`)
    .filter(path => existsSync(path)).map(path => readFileSync(path).toString("latin1")).join("\n");
  const controller = async (f: ReturnType<typeof fixture>, mode: string) => {
    owner(f);
    const store = new stores.SqliteStateStore(f.paths.databasePath);
    cleanup.push(() => store.closeAfterDrain());
    const retention = await initializeOperationRetention({ store, now: Date.now, logs: { controller: vi.fn() } });
    const server = await listenAdminSocket(f.paths.adminSocketPath, vi.fn(), buildOperationsRuntime({ ...options(store, mode), retention }));
    cleanup.push(() => server.close());
    return store;
  };
  /** A fake controller socket answering `next` and counting what it was sent. */
  const fakeSocket = async (f: ReturnType<typeof fixture>) => {
    owner(f);
    const state = { next: { status: 200, body: {} as unknown }, requests: 0, keys: [] as Array<string | undefined>, paths: [] as Array<string | undefined> };
    const fake = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        state.requests++; state.keys.push(request.headers["idempotency-key"] as string | undefined); state.paths.push(request.url);
        response.writeHead(state.next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(state.next.body));
      });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    return state;
  };

  it("parses both verbs with their positional values and flags verbatim and refuses everything else before the lock", () => {
    expect(parseAccountCommand(["token-issue", "bot"])).toEqual({ operation: "account.token_issue", input: { accountId: "bot" } });
    expect(parseAccountCommand(["token-issue", "bot", "--label", "--Build bot ", "--expires-at", "2030-01-01T00:00:00.000Z", "--idempotency-key", "k", "--data-dir", "/d"]))
      .toEqual({ operation: "account.token_issue", input: { accountId: "bot", label: "--Build bot ", expiresAt: "2030-01-01T00:00:00.000Z" }, idempotencyKey: "k", dataDir: "/d" });
    expect(parseAccountCommand(["token-revoke", "bot", "tok-1", "--idempotency-key", "k", "--state-dir", "/s"]))
      .toEqual({ operation: "account.token_revoke", input: { accountId: "bot", tokenId: "tok-1" }, idempotencyKey: "k", stateDir: "/s" });
    for (const args of [["token-issue"], ["token-issue", "--label", "x"], ["token-issue", "bot", "extra"], ["token-issue", "bot", "--label"], ["token-issue", "bot", "--label", "a", "--label", "b"],
      ["token-issue", "bot", "--token", "wts_x"], ["token-issue", "bot", "--secret", "s"], ["token-issue", "bot", "--cursor", "c"], ["token-issue", "bot", "--expires", "2030"],
      ["token-revoke"], ["token-revoke", "bot"], ["token-revoke", "bot", "--idempotency-key", "k"], ["token-revoke", "bot", "tok", "--label", "x"], ["token-revoke", "bot", "tok", "extra"],
      ["token_issue", "bot"], ["token-rotate", "bot"], ["issue-agent-token", "bot"], ["revoke-token", "bot", "tok"]]) {
      expect(() => parseAccountCommand(args), args.join(" ")).toThrow(/^Usage: account list/);
    }
    expect([["token-issue", "bot"], ["token-revoke", "bot", "t"]].map(isAccountMutation)).toEqual([true, true]);
    // The usage names both forms and never asks for a secret argument.
    const usage = (() => { try { parseAccountCommand([]); } catch (error) { return (error as Error).message; } return ""; })();
    expect(usage).toContain("account token-issue ACCOUNT_ID [--label TEXT] [--expires-at ISO] [--idempotency-key KEY]");
    expect(usage).toContain("account token-revoke ACCOUNT_ID TOKEN_ID [--idempotency-key KEY]");
  });

  it("refuses a usage error before taking the lock or opening a store, without echoing the values", async () => {
    const f = fixture("better-auth"), seen = observe();
    const { output, errors } = io(f);
    const error = await runAccountCommand(["token-issue", "bot", "--token", "wts_secret-value", ...dirs(f)], output).then(() => null, (cause: Error) => cause);
    expect(error?.message).toMatch(/^Usage: account list/); expect(error?.message).not.toContain("secret-value");
    expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.opened).toHaveLength(0);
    expect(errors).toEqual([]); expect(f.lines).toEqual([]);
  });

  it("offline better-auth: the operator issues a token once on standard output and revokes it under the held lock; a key is refused before any effect", async () => {
    const f = fixture("better-auth");
    const usage = vi.spyOn(RealStore.prototype, "recordCredentialUsed");
    const agent = (await run(f, ["create", "agent"])).account!.accountId;
    const human = (await run(f, ["create", "human"])).account!.accountId;
    const issued = await run(f, ["token-issue", agent, "--label", "  Build bot  "]);
    expect(Object.keys(issued).sort()).toEqual(["accountId", "expiresAt", "token", "tokenId"]);
    expect(issued).toMatchObject({ accountId: agent, expiresAt: null });
    expect(TOKEN.exec(issued.token!)?.[1]).toBe(issued.tokenId);
    const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
    const second = await run(f, ["token-issue", agent, "--expires-at", expiresAt]);
    expect(second).toMatchObject({ accountId: agent, expiresAt, token: expect.stringMatching(TOKEN) });
    expect(second.tokenId).not.toBe(issued.tokenId);
    // Issuing replaced the first token: one active token, the stored label trimmed.
    const tokens = (await run(f, ["get", agent])).account!.tokens;
    expect(tokens.filter(each => each.status === "active").map(each => each.tokenId)).toEqual([second.tokenId]);
    expect(tokens.find(each => each.tokenId === issued.tokenId)).toMatchObject({ status: "revoked", label: "Build bot" });
    expect(await run(f, ["token-revoke", agent, second.tokenId])).toEqual({ accountId: agent, tokenId: second.tokenId, changed: true });
    expect(await run(f, ["token-revoke", agent, second.tokenId])).toEqual({ accountId: agent, tokenId: second.tokenId, changed: false });
    // A key offline: no retention, refused before any reservation or token.
    expect(await refusal(f, ["token-issue", agent, "--idempotency-key", "k"])).toEqual(keyUnavailable);
    expect(await refusal(f, ["token-revoke", agent, issued.tokenId, "--idempotency-key", "k"])).toEqual(keyUnavailable);
    // The operation's own refusals, with no effect.
    expect(await refusal(f, ["token-issue", human])).toEqual(invalid("invalid_token_recipient"));
    expect(await refusal(f, ["token-issue", agent, "--expires-at", "2000-01-01T00:00:00.000Z"])).toEqual(invalid("invalid_token_expiry"));
    expect(await refusal(f, ["token-issue", agent, "--label", " "])).toEqual(invalid("invalid_token_label"));
    expect(await refusal(f, ["token-revoke", agent, "00000000-0000-4000-8000-000000000000"])).toMatchObject({ category: "not_found", status: 404, reason: "token_not_found", effect: "not_started" });
    expect(f.lines).toEqual([]);
    vi.restoreAllMocks();
    // Neither secret is at rest.
    const bytes = databaseBytes(f);
    for (const token of [issued.token!, second.token!]) expect(bytes.includes(token.slice(41))).toBe(false);
    expect(usage).not.toHaveBeenCalled();
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it.each(["open", "token"])("offline %s: both commands answer accounts_not_enabled with no effect; input and key refusals come first", async mode => {
    const f = fixture(mode);
    expect(await refusal(f, ["token-issue", "acc-1"])).toEqual(notEnabled("not_started"));
    expect(await refusal(f, ["token-revoke", "acc-1", "00000000-0000-4000-8000-000000000000"])).toEqual(notEnabled("not_started"));
    expect(await refusal(f, ["token-issue", "acc-1", "--idempotency-key", "k"])).toEqual(keyUnavailable);
    expect(await refusal(f, ["token-issue", "acc-1", "--label", ""])).toEqual(invalid("invalid_token_label"));
    expect(await refusal(f, ["token-issue", "acc-1", "--expires-at", "tomorrow"])).toEqual(invalid("invalid_token_expiry"));
    expect(await refusal(f, ["token-revoke", "acc-1", "TOK"])).toEqual(invalid("invalid_token_id"));
    expect(f.lines).toEqual([]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("through the private socket in better-auth: the key is the header, the replay prints the receipt alone, a changed request conflicts, and nothing runs offline", async () => {
    const f = fixture("better-auth");
    const store = await controller(f, "better-auth");
    const seen = observe();
    const agent = (await run(f, ["create", "agent"])).account!.accountId;
    const issued = await run(f, ["token-issue", agent, "--idempotency-key", "i-1"]);
    expect(issued).toMatchObject({ accountId: agent, expiresAt: null, token: expect.stringMatching(TOKEN) });
    expect(TOKEN.exec(issued.token!)?.[1]).toBe(issued.tokenId);
    expect(await run(f, ["token-issue", agent, "--idempotency-key", "i-1"])).toEqual({ accountId: agent, tokenId: issued.tokenId, expiresAt: null });
    expect(await refusal(f, ["token-issue", agent, "--label", "Other", "--idempotency-key", "i-1"]))
      .toEqual({ category: "conflict", status: 409, reason: "idempotency_conflict", retry: "none", effect: "not_started" });
    const unkeyed = await run(f, ["token-issue", agent]);
    expect(unkeyed.token).toMatch(TOKEN);
    const revoked = await run(f, ["token-revoke", agent, unkeyed.tokenId, "--idempotency-key", "r-1"]);
    expect(revoked).toEqual({ accountId: agent, tokenId: unkeyed.tokenId, changed: true });
    expect(await run(f, ["token-revoke", agent, unkeyed.tokenId, "--idempotency-key", "r-1"])).toEqual(revoked);
    expect(await refusal(f, ["token-issue", agent, "--idempotency-key", "not a key"])).toMatchObject({ reason: "invalid_idempotency_key", effect: "not_started" });
    // Requests that pass the framing check but that the controller refuses: its refusal is decoded as sent, nothing is retained.
    expect(await refusal(f, ["token-issue", agent, "--label", "  "])).toEqual(invalid("invalid_token_label"));
    for (const key of ["", "k#1"]) {
      expect(await refusal(f, ["token-issue", agent, "--idempotency-key", key]), JSON.stringify(key)).toMatchObject({ reason: "invalid_idempotency_key", effect: "not_started" });
      expect(await refusal(f, ["token-revoke", agent, unkeyed.tokenId, "--idempotency-key", key]), JSON.stringify(key)).toMatchObject({ reason: "invalid_idempotency_key", effect: "not_started" });
    }
    expect(f.lines).toEqual([]);
    expect(seen.opened).toHaveLength(0);
    expect(await records(store)).toEqual(["i-1 operator completed", "r-1 operator completed"]);
    const bytes = databaseBytes(f);
    for (const token of [issued.token!, unkeyed.token!]) expect(bytes.includes(token.slice(41))).toBe(false);
  });

  it("through the private socket in token mode: both commands answer accounts_not_enabled", async () => {
    const f = fixture("token");
    await controller(f, "token");
    expect(await refusal(f, ["token-issue", "acc-1", "--idempotency-key", "k"])).toEqual(notEnabled("not_started"));
    expect(await refusal(f, ["token-revoke", "acc-1", "00000000-0000-4000-8000-000000000000"])).toEqual(notEnabled("not_started"));
    expect(await refusal(f, ["token-issue", "acc-1", "--expires-at", "2030-01-01T00:00:00Z"])).toEqual(invalid("invalid_token_expiry"));
    expect(f.lines).toEqual([]);
  });

  it("a socket reply that does not answer exactly this request is never printed: an unknown outcome, sent once, its token never echoed", async () => {
    const f = fixture("better-auth");
    const socket = await fakeSocket(f);
    const seen = observe();
    // The ID carries hexadecimal letters, so its uppercase form is a different, invalid ID.
    const id = "11111111-1111-4111-8111-1111111111ab", other = "22222222-2222-4222-8222-222222222222";
    const token = (tokenId: string, hex = "a".repeat(64)) => `wts_${tokenId}_${hex}`;
    const issued = (fields: Record<string, unknown> = {}) => ({ accountId: "acc-1", tokenId: id, expiresAt: null, token: token(id), ...fields });
    const receipt = (fields: Record<string, unknown> = {}) => ({ accountId: "acc-1", tokenId: id, expiresAt: null, ...fields });
    const revoked = (fields: Record<string, unknown> = {}) => ({ accountId: "acc-1", tokenId: id, changed: true, ...fields });
    const at = "2030-01-01T00:00:00.000Z";
    const issue = ["token-issue", "acc-1"], keyed = [...issue, "--idempotency-key", "k"], revoke = ["token-revoke", "acc-1", id];
    const longKey = `Az09._:-${"k".repeat(120)}`;
    const cases: ReadonlyArray<[name: string, args: string[], status: number, body: unknown]> = [
      ["a token for another account", issue, 200, issued({ accountId: "acc-2" })],
      ["a token naming another token ID", issue, 200, issued({ token: token(other) })],
      ["a token whose ID is uppercase", issue, 200, issued({ tokenId: id.toUpperCase(), token: token(id.toUpperCase()) })],
      ["a token with an uppercase secret", issue, 200, issued({ token: token(id, "A".repeat(64)) })],
      ["a token with a short secret", issue, 200, issued({ token: token(id, "a".repeat(63)) })],
      ["a token of another kind", issue, 200, issued({ token: `wsi_${id}_${"a".repeat(64)}` })],
      ["a token that is no string", issue, 200, issued({ token: 1 })],
      ["a token with an expiry nobody asked for", issue, 200, issued({ expiresAt: at })],
      ["a token without the requested expiry", [...issue, "--expires-at", at], 200, issued()],
      ["a token with an extra field", issue, 200, { ...issued(), label: "Agent token" }],
      ["a token with a secret field", issue, 200, { ...issued(), secret: "a".repeat(64) }],
      ["an unkeyed receipt: the issued token is lost", issue, 200, receipt()],
      ["a keyed receipt for another account", keyed, 200, receipt({ accountId: "acc-2" })],
      ["a keyed receipt with another expiry", keyed, 200, receipt({ expiresAt: at })],
      ["a revoke answer for an issue", issue, 200, revoked()],
      ["a revoke of another token", revoke, 200, revoked({ tokenId: other })],
      ["a revoke of another account", revoke, 200, revoked({ accountId: "acc-2" })],
      ["an issue answer for a revoke", revoke, 200, issued()],
      ["a revoke with an extra field", revoke, 200, { ...revoked(), token: token(id) }],
      ["a revoke whose changed is no boolean", revoke, 200, revoked({ changed: "yes" })],
      ["an error with an extra field", issue, 409, { error: { category: "conflict", status: 409, reason: "x", retry: "none", effect: "not_started", token: token(id) } }],
      ["an error whose status is not its category's", revoke, 500, { error: { category: "conflict", status: 409, reason: "x", retry: "none", effect: "not_started" } }],
      // A request the operation would refuse: still submitted once, and no 200 reply can answer it.
      ["an answer to a revoke of an uppercase token ID", ["token-revoke", "acc-1", id.toUpperCase()], 200, revoked()],
      // A label the operation's parse refuses (no answer echoes it): a forged success is never trusted, its token never printed.
      ...["", "  ", "\u0007", "Build\nbot", "\u007f", "\ud800", "a\udc00b", "x".repeat(121)].flatMap((label): Array<[string, string[], number, unknown]> => [
        [`a token for the invalid label ${JSON.stringify(label)}`, [...issue, "--label", label], 200, issued()],
        [`a keyed receipt for the invalid label ${JSON.stringify(label)}`, [...keyed, "--label", label], 200, receipt()],
      ]),
      // A key that passes the header framing but not the runner's grammar: refused before any effect, so no 200 reply answers it.
      ...["", "k#1", "k/1", "k!", "k".repeat(129)].flatMap((key): Array<[string, string[], number, unknown]> => [
        [`a token for the invalid key ${JSON.stringify(key)}`, [...issue, "--idempotency-key", key], 200, issued()],
        [`a receipt for the invalid key ${JSON.stringify(key)}`, [...issue, "--idempotency-key", key], 200, receipt()],
        [`a revoke for the invalid key ${JSON.stringify(key)}`, [...revoke, "--idempotency-key", key], 200, revoked()],
      ]),
    ];
    for (const [name, args, status, body] of cases) {
      socket.next = { status, body };
      const before = socket.requests;
      expect(await refusal(f, args), name).toEqual(unknown);
      // One request: no retry and no other path after the socket answered.
      expect(socket.requests - before, name).toBe(1);
    }
    expect(f.lines).toEqual([]);
    // Positive controls: the exact answers pass, unchanged, each sent once with its key as the header.
    const controls: ReadonlyArray<[args: string[], body: unknown]> = [
      [issue, issued()], [[...issue, "--expires-at", at], issued({ expiresAt: at })], [keyed, issued()], [keyed, receipt()],
      [[...issue, "--label", "Build bot"], issued()], [revoke, revoked()], [revoke, revoked({ changed: false })],
      // Labels at the edge of the operation's grammar: trimmed to 1 or 120 code units, a surrogate pair.
      [[...issue, "--label", " b "], issued()], [[...issue, "--label", `  ${"x".repeat(120)}  `], issued()], [[...keyed, "--label", "Bot \ud83d\ude00"], receipt()],
      // A key at the edge of the runner's grammar: every allowed symbol, 128 characters.
      [[...issue, "--idempotency-key", longKey], issued()], [[...issue, "--idempotency-key", longKey], receipt()], [[...revoke, "--idempotency-key", longKey], revoked()],
    ];
    for (const [args, body] of controls) {
      socket.next = { status: 200, body };
      const before = socket.requests;
      expect(await run(f, args), args.join(" ")).toEqual(body);
      expect(socket.requests - before).toBe(1);
      expect(socket.keys.at(-1)).toBe(args.includes("--idempotency-key") ? args[args.indexOf("--idempotency-key") + 1] : undefined);
      expect(socket.paths.at(-1)).toBe(`/api/operations/account.${args[0] === "token-issue" ? "token_issue" : "token_revoke"}`);
    }
    // A controller's exact refusal is decoded as it was sent.
    const stale = { category: "login_stale", status: 403, reason: "fresh_login_required", retry: "reauthenticate", effect: "not_started" };
    socket.next = { status: 403, body: { error: stale } };
    expect(await refusal(f, issue)).toEqual(stale);
    // The controller stays authoritative for invalid input: its refusal is decoded as sent, after one request and no local check.
    const refusals: ReadonlyArray<[args: string[], error: unknown]> = [
      [[...issue, "--label", "  "], invalid("invalid_token_label")], [[...keyed, "--label", "x".repeat(121)], invalid("invalid_token_label")],
      [[...issue, "--idempotency-key", ""], invalid("invalid_idempotency_key")], [[...revoke, "--idempotency-key", "k#1"], invalid("invalid_idempotency_key")],
    ];
    for (const [args, error] of refusals) {
      socket.next = { status: 400, body: { error } };
      const before = socket.requests;
      expect(await refusal(f, args), args.join(" ")).toEqual(error);
      expect(socket.requests - before).toBe(1);
    }
    expect(f.lines).toEqual([]);
    expect(seen.opened).toHaveLength(0);
  });

  it("a missing socket is not_started; a socket timeout after submission is an unknown outcome; neither retries nor falls back offline", async () => {
    const f = fixture("better-auth");
    owner(f);
    const seen = observe();
    for (const args of [["token-issue", "acc-1"], ["token-revoke", "acc-1", "11111111-1111-4111-8111-111111111111", "--idempotency-key", "k"]]) {
      expect(await refusal(f, args), args.join(" ")).toMatchObject({ category: "unavailable", reason: "admin_socket_missing", effect: "not_started" });
    }
    let requests = 0;
    const silent = createServer(request => { requests++; request.resume(); });
    await new Promise<void>(resolve => silent.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { silent.closeAllConnections(); return new Promise<void>(resolve => silent.close(() => resolve())); });
    const { output } = io(f);
    await expect(runAccountCommand(["token-issue", "acc-1", ...dirs(f)], output, 300)).rejects.toMatchObject({ error: unknown });
    expect(requests).toBe(1);
    expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });

  it.each(["offline", "socket"] as const)("%s: a failed standard output after the issue reports the committed effect without the token, never on standard error", async path => {
    const f = fixture("better-auth");
    let agent = "acc-1";
    if (path === "socket") {
      const socket = await fakeSocket(f);
      socket.next = { status: 200, body: { accountId: agent, tokenId: "11111111-1111-4111-8111-111111111111", expiresAt: null, token: `wts_11111111-1111-4111-8111-111111111111_${"b".repeat(64)}` } };
    } else agent = (await run(f, ["create", "agent"])).account!.accountId;
    const errors: string[] = [];
    const output = { write: () => { throw new Error("stdout closed"); }, reportError: (line: string) => { errors.push(line); } };
    const failure = await runAccountCommand(["token-issue", agent, ...dirs(f)], output, 2_000).then(() => null, (error: unknown) => error);
    const reported = failure ? (failure as { error: unknown }).error : (JSON.parse(errors[0]!) as { error: unknown }).error;
    // Offline the runner classified the failed commit with its effect; through the socket the controller had answered 200.
    expect(reported).toEqual(path === "offline" ? { category: "internal", status: 500, reason: "release_commit_failed", retry: "none", effect: "committed" }
      : { category: "unavailable", status: 503, reason: "output_unavailable", retry: "none", effect: "committed" });
    expect(JSON.stringify([failure, errors])).not.toContain("wts_");
    expect(JSON.stringify([failure, errors])).not.toContain("b".repeat(64));
  });
});

describe("account enroll and recover CLI mount (D3-1d)", () => {
  const dirs = (f: ReturnType<typeof fixture>) => ["--data-dir", join(f.root, "data"), "--state-dir", join(f.root, "state")];
  const io = (f: ReturnType<typeof fixture>) => { const errors: string[] = []; return { errors, output: { write: f.write, reportError: (line: string) => { errors.push(line); } } }; };
  const SECRET = "s3cret-password-value";
  /** Assertion labels: the secret never becomes diagnostic text. */
  const shown = (text: string) => text.split(SECRET).join("<secret>");
  // Captured before any test spies on it: a second spyOn of a spied method returns that same spy.
  const realClose = RealStore.prototype.close;
  const enrollment = { email: "person@example.test", name: "Person", password: SECRET };
  const recovery = { newPassword: SECRET, factors: "reset" };
  const REVISION = "0123456789abcdef0123456789abcdef";
  const stdin = (body: unknown) => Readable.from([Buffer.from(typeof body === "string" ? body : JSON.stringify(body))]);
  /** A pipe that records whether anything ever read it. */
  const untouched = () => {
    const pipe = new PassThrough();
    cleanup.push(() => { pipe.destroy(); });
    return { pipe, read: () => pipe.listenerCount("data") > 0 || pipe.readableFlowing !== null };
  };
  const notStarted = (reason: string, category = "invalid_request", status = 400) => ({ category, status, reason, retry: "none", effect: "not_started" });
  const unknown = { category: "outcome_unknown", status: 409, reason: "admin_outcome_unknown", retry: "inspect_first", effect: "unknown" };
  const DISPOSAL_UNCONFIRMED = "Provider cleanup is unconfirmed; ownership is retained. Operator recovery is required.";
  /** The command's one public refusal, returned or reported; it never holds the supplied material. */
  const refusal = async (f: ReturnType<typeof fixture>, args: string[], input: Readable = stdin(enrollment), timeout = 2_000) => {
    const { output, errors } = io(f);
    try { await runAccountCommand([...args, ...dirs(f)], output, timeout, { input }); }
    catch (error) {
      expect(errors).toEqual([]); expect(JSON.stringify(error)).not.toContain(SECRET); expect(String(error)).not.toContain(SECRET);
      return (error as { error?: unknown }).error ?? error;
    }
    expect(errors).toHaveLength(1); expect(errors[0]).not.toContain(SECRET);
    return (JSON.parse(errors[0]) as { error: unknown }).error;
  };
  const run = async (f: ReturnType<typeof fixture>, args: string[], input: Readable = stdin(enrollment)) => {
    const { output, errors } = io(f);
    await runAccountCommand([...args, ...dirs(f)], output, 2_000, { input });
    expect(errors).toEqual([]); expect(f.lines).toHaveLength(1); expect(f.lines[0]).not.toContain(SECRET);
    return JSON.parse(f.lines.pop()!) as unknown;
  };
  /** A fake controller socket answering `next` and recording what it was sent. */
  const fakeSocket = async (f: ReturnType<typeof fixture>) => {
    owner(f);
    const state = { next: { status: 200, body: {} as unknown }, bodies: [] as string[], keys: [] as Array<string | undefined>, paths: [] as Array<string | undefined> };
    const fake = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        state.bodies.push(Buffer.concat(chunks).toString("utf8")); state.keys.push(request.headers["idempotency-key"] as string | undefined); state.paths.push(request.url);
        response.writeHead(state.next.status, { "Content-Type": "application/json" }); response.end(JSON.stringify(state.next.body));
      });
    });
    await new Promise<void>(resolve => fake.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { fake.closeAllConnections(); return new Promise<void>(resolve => fake.close(() => resolve())); });
    return state;
  };
  type Options = { commit(value: unknown): void; refuse(error: unknown): void; idempotencyKey?: string; deadline: number };
  /**
   * The offline composition with a fake runtime: the real store opens under the real lock, the provider
   * administration is a recorded fake, and `behave` plays the runner's one delivery.
   */
  const offlineProvider = (f: ReturnType<typeof fixture>, behave: (options: Options) => { status: string; error?: unknown }, events: string[] = []) => {
    const port = Object.freeze({ fake: "account-provider-port" });
    const dispose = vi.fn(async () => { events.push("disposed"); });
    const administration = { accountProviderPort: vi.fn(() => port), dispose };
    const create = vi.spyOn(ownership, "createAuthenticationAdministration").mockImplementation((() => administration) as never);
    const calls: Array<{ operation: string; input: unknown; options: Options }> = [];
    const build = vi.spyOn(offline, "buildOfflineOperationsRuntime").mockImplementation(((config: Record<string, unknown>) => {
      events.push("built");
      expect(config.accountProvider).toBe(port);
      return {
        supported: true, eligible: () => true, mintOffline: async () => ({ ok: true, context: { offline: true } }),
        registry: { get: (operation: string) => ({ operation, kind: "mutation" }) },
        runner: { mutationRelease: async (registered: { operation: string }, _context: unknown, input: unknown, options: Options) => {
          calls.push({ operation: registered.operation, input, options });
          return behave(options);
        } },
      };
    }) as never);
    vi.spyOn(RealStore.prototype, "close").mockImplementation(function (this: stores.SqliteStateStore) { events.push("closed"); realClose.call(this); });
    const errors: string[] = [];
    // Every answer records whether the controller lock was still held when it was written.
    const output = { write: (line: string) => { events.push(existsSync(f.paths.controllerLockPath) ? "written-under-lock" : "written"); f.write(line); },
      reportError: (line: string) => { events.push(existsSync(f.paths.controllerLockPath) ? "reported-under-lock" : "reported"); errors.push(line); } };
    return { port, administration, dispose, create, build, calls, output, errors, events };
  };

  it("parses both verbs with exactly one protected source and refuses everything else before anything is read", () => {
    expect(parseAccountCommand(["enroll", "acc-1", "--input-stdin"])).toEqual({ operation: "account.enroll", input: { accountId: "acc-1" }, source: { kind: "stdin" } });
    expect(parseAccountCommand(["recover", "acc-1", "--idempotency-key", "k", "--input-file", "/private/in.json", "--data-dir", "/d", "--state-dir", "/s"]))
      .toEqual({ operation: "account.recover", input: { accountId: "acc-1" }, source: { kind: "file", path: "/private/in.json" }, idempotencyKey: "k", dataDir: "/d", stateDir: "/s" });
    for (const args of [["enroll"], ["enroll", "acc-1"], ["enroll", "--input-stdin"], ["enroll", "acc-1", "--input-stdin", "--input-stdin"],
      ["enroll", "acc-1", "--input-stdin", "--input-file", "/p"], ["recover", "acc-1", "--input-file"], ["recover", "acc-1", "--input-file", "/p", "--input-file", "/q"],
      ["enroll", "acc-1", "extra", "--input-stdin"], ["enroll", "acc-1", "--input-stdin", "extra"], ["enroll", "acc-1", "--input-stdin", "--idempotency-key"],
      ["enroll", "acc-1", "--input-stdin", "--password", SECRET], ["recover", "acc-1", "--input-stdin", "--new-password", SECRET], ["enroll", "acc-1", "--input-stdin", "--email", "e"],
      ["recover", "acc-1", "--input-stdin", "--factors", "reset"], ["enroll", "acc-1", "--input-stdin", "--principal-id", "p"], ["enroll", "acc-1", "--input-stdin", "--label", "l"],
      ["enroll", "acc-1", "--input", "/p"], ["enrol", "acc-1", "--input-stdin"], ["recovery", "acc-1", "--input-stdin"]]) {
      let message = "";
      try { parseAccountCommand(args); } catch (error) { message = (error as Error).message; }
      expect(message, shown(args.join(" "))).toMatch(/^Usage: account list/);
      expect(message, shown(args.join(" "))).not.toContain(SECRET);
    }
    expect([["enroll", "a", "--input-stdin"], ["recover", "a", "--input-stdin"]].map(isAccountMutation)).toEqual([true, true]);
    const usage = (() => { try { parseAccountCommand([]); } catch (error) { return (error as Error).message; } return ""; })();
    expect(usage).toContain("account enroll|recover ACCOUNT_ID (--input-stdin | --input-file PATH) [--idempotency-key KEY]");
  });

  it("refuses arguments, the account ID and the key framing before reading the input, taking the lock or opening a store", async () => {
    const f = fixture("better-auth"), seen = observe();
    for (const [args, expected] of [
      [["enroll", "acc-1", "--input-stdin", "--password", SECRET], /^Usage: account list/],
      [["enroll", "acc-1", "--input-stdin", "--input-file", "/p"], /^Usage: account list/],
      [["enroll", "../x", "--input-stdin"], notStarted("invalid_account_id")],
      [["recover", "acc-1", "--input-stdin", "--idempotency-key", "not a key"], notStarted("invalid_idempotency_key")],
    ] as const) {
      const input = untouched();
      const result = await refusal(f, [...args], input.pipe), label = shown(args.join(" "));
      if (expected instanceof RegExp) expect((result as Error).message, label).toMatch(expected);
      else expect(result, label).toEqual(expected);
      expect(input.read(), label).toBe(false);
    }
    expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });

  it("reads one strict JSON object from a non-terminal standard input or a private file, without accountId, and never echoes it", async () => {
    const f = fixture("better-auth"), seen = observe();
    const terminal = Object.assign(new PassThrough(), { isTTY: true });
    cleanup.push(() => { terminal.destroy(); });
    expect(await refusal(f, ["enroll", "acc-1", "--input-stdin"], terminal)).toEqual(notStarted("input_terminal"));
    expect(terminal.listenerCount("data")).toBe(0); expect(terminal.readableFlowing).toBeNull();
    const invalid = notStarted("invalid_input");
    for (const [name, body] of [["an array", [enrollment]], ["a string", JSON.stringify(SECRET)], ["null", "null"], ["empty", ""],
      ["the account ID in the body", { ...enrollment, accountId: "acc-1" }], ["another account ID in the body", { ...enrollment, accountId: "acc-2" }],
      ["a duplicate key", `{"email":"a@example.test","name":"A","password":"${SECRET}","password":"${SECRET}-2"}`],
      ["not JSON", `password=${SECRET}`], ["too deep", `${"[".repeat(9)}"${SECRET}"${"]".repeat(9)}`],
      ["oversized", { ...enrollment, name: "n".repeat(9 * 1024) }]] as const) {
      const result = await refusal(f, ["enroll", "acc-1", "--input-stdin"], stdin(body));
      // Past the provider input limit the reader stops: unreadable. Everything else is not an acceptable object.
      expect(result, name).toEqual(name === "oversized" ? notStarted("input_unreadable") : invalid);
    }
    const bad = Readable.from([Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]);
    expect(await refusal(f, ["enroll", "acc-1", "--input-stdin"], bad)).toEqual(invalid);
    // Fields the operation refuses are refused here, before the lock: nothing invalid is ever sent.
    for (const [verb, body] of [["enroll", { ...enrollment, password: "short" }], ["enroll", { ...enrollment, role: "admin" }], ["enroll", { email: enrollment.email, password: SECRET }],
      ["recover", { newPassword: SECRET, factors: "wipe" }], ["recover", { password: SECRET }], ["recover", { ...recovery, email: "e@example.test" }]] as const) {
      expect(await refusal(f, [verb, "acc-1", "--input-stdin"], stdin(body)), shown(JSON.stringify(body))).toEqual(invalid);
    }
    // A file must be absolute, private, regular and unaliased; its path is never echoed.
    const privateDir = join(f.root, "input"); mkdirSync(privateDir, { mode: 0o700 });
    const file = join(privateDir, "recover.json");
    writeFileSync(file, JSON.stringify(recovery), { mode: 0o644 });
    // The creation mode is narrowed by the umask: under 077 the file would be private and readable. Set it explicitly.
    chmodSync(file, 0o644);
    expect(fs.statSync(file).mode & 0o777).toBe(0o644);
    for (const path of [file, "relative/recover.json", `${privateDir}/../input/recover.json`, join(privateDir, "missing.json"), privateDir]) {
      const result = await refusal(f, ["recover", "acc-1", "--input-file", path]);
      expect(result, path).toEqual(notStarted("input_unreadable"));
      expect(JSON.stringify(result)).not.toContain(privateDir);
    }
    expect(seen.acquire).not.toHaveBeenCalled(); expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });

  it("through the private socket: exactly the input, the key as the header, and only the exact released answer of this request is printed", async () => {
    const f = fixture("better-auth");
    const socket = await fakeSocket(f), seen = observe();
    const privateDir = join(f.root, "input"); mkdirSync(privateDir, { mode: 0o700 });
    const file = join(privateDir, "recover.json"); writeFileSync(file, JSON.stringify(recovery), { mode: 0o600 });
    socket.next = { status: 200, body: { accountId: "acc-1", revision: REVISION } };
    expect(await run(f, ["enroll", "acc-1", "--input-stdin", "--idempotency-key", "k-1"])).toEqual({ accountId: "acc-1", revision: REVISION });
    expect(await run(f, ["recover", "acc-1", "--input-file", file])).toEqual({ accountId: "acc-1", revision: REVISION });
    expect(socket.paths).toEqual(["/api/operations/account.enroll", "/api/operations/account.recover"]);
    expect(socket.keys).toEqual(["k-1", undefined]);
    expect(socket.bodies.map(body => JSON.parse(body))).toEqual([{ accountId: "acc-1", ...enrollment }, { accountId: "acc-1", ...recovery }]);
    // Any other 200 reply is an unknown outcome, sent once and never echoed.
    const cases: ReadonlyArray<[string, unknown]> = [
      ["another account", { accountId: "acc-2", revision: REVISION }], ["an uppercase revision", { accountId: "acc-1", revision: REVISION.toUpperCase() }],
      ["a short revision", { accountId: "acc-1", revision: REVISION.slice(1) }], ["a numeric revision", { accountId: "acc-1", revision: 1 }],
      ["no revision", { accountId: "acc-1" }], ["an echoed email", { accountId: "acc-1", revision: REVISION, email: enrollment.email }],
      ["an echoed password", { accountId: "acc-1", revision: REVISION, password: SECRET }], ["removed factors", { accountId: "acc-1", revision: REVISION, factors: [] }],
      ["an array", [{ accountId: "acc-1", revision: REVISION }]], ["null", null],
    ];
    for (const [name, body] of cases) {
      socket.next = { status: 200, body };
      const before = socket.bodies.length;
      expect(await refusal(f, ["enroll", "acc-1", "--input-stdin"]), name).toEqual(unknown);
      expect(socket.bodies.length - before, name).toBe(1);
    }
    // An exact refusal is decoded as it was sent; a malformed one is an unknown outcome, never echoed.
    socket.next = { status: 409, body: { error: { category: "conflict", status: 409, reason: "account_not_enrollable", retry: "none", effect: "not_started" } } };
    expect(await refusal(f, ["enroll", "acc-1", "--input-stdin"])).toEqual({ category: "conflict", status: 409, reason: "account_not_enrollable", retry: "none", effect: "not_started" });
    socket.next = { status: 409, body: { error: { category: "conflict", status: 409, reason: "x", retry: "none", effect: "not_started", detail: SECRET } } };
    expect(await refusal(f, ["enroll", "acc-1", "--input-stdin"])).toEqual(unknown);
    expect(f.lines).toEqual([]); expect(seen.opened).toHaveLength(0);
  });

  it("a missing socket is not_started after the input was read; a timeout after submission is an unknown outcome; neither falls back offline", async () => {
    const f = fixture("better-auth");
    owner(f);
    const seen = observe();
    expect(await refusal(f, ["enroll", "acc-1", "--input-stdin"])).toEqual(notStarted("admin_socket_missing", "unavailable", 503));
    const silent = createServer(request => { request.resume(); });
    await new Promise<void>(resolve => silent.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { silent.closeAllConnections(); return new Promise<void>(resolve => silent.close(() => resolve())); });
    expect(await refusal(f, ["recover", "acc-1", "--input-stdin", "--idempotency-key", "k"], stdin(recovery), 300)).toEqual(unknown);
    expect(seen.opened).toHaveLength(0); expect(f.lines).toEqual([]);
  });

  it("offline: the provider administration of auth provider serves the runner, and the answer is written only after disposal, close and release", async () => {
    // Strict admission refuses every store read outside an admitted phase: the offline AuthenticationService of
    // the `auth provider` composition reads the policy as it is built, so it must be built inside the admitted read.
    const f = fixture("better-auth"), seen = observe();
    const fake = offlineProvider(f, options => { options.commit({ accountId: "acc-1", revision: REVISION }); return { status: "committed" }; });
    const loadProvider = vi.fn();
    await runAccountCommand(["enroll", "acc-1", "--input-stdin", ...dirs(f)], fake.output, 2_000, { input: stdin(enrollment), provider: { loadProvider } as never });
    expect(fake.events).toEqual(["built", "disposed", "closed", "written"]);
    expect(JSON.parse(f.lines[0]!)).toEqual({ accountId: "acc-1", revision: REVISION }); expect(f.lines).toHaveLength(1); expect(fake.errors).toEqual([]);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ operation: "account.enroll", input: { accountId: "acc-1", ...enrollment } });
    expect(fake.calls[0]!.options.idempotencyKey).toBeUndefined();
    const [composition] = fake.create.mock.calls[0]! as unknown as [Record<string, unknown>];
    expect(composition).toMatchObject({ store: seen.opened[0], dataDirectory: f.paths.dataDirectory, actor: "local-cli", loadProvider });
    expect(composition.authentication).toBeInstanceOf(AuthenticationService);
    expect(fake.administration.accountProviderPort).toHaveBeenCalledTimes(1); expect(fake.dispose).toHaveBeenCalledTimes(1);
    expect(seen.opened).toHaveLength(1); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("offline: the runner's refusal is reported once after cleanup, never on standard output; the key goes to the runner", async () => {
    const f = fixture("better-auth");
    const refused = notStarted("idempotency_unavailable", "unavailable", 503);
    const fake = offlineProvider(f, options => { options.refuse(refused); return { status: "committed" }; });
    await runAccountCommand(["recover", "acc-1", "--input-stdin", "--idempotency-key", "k", ...dirs(f)], fake.output, 2_000, { input: stdin(recovery) });
    expect(fake.events).toEqual(["built", "disposed", "closed", "reported"]);
    expect(fake.errors.map(line => JSON.parse(line))).toEqual([{ error: refused }]); expect(f.lines).toEqual([]);
    expect(fake.calls[0]).toMatchObject({ operation: "account.recover", input: { accountId: "acc-1", ...recovery }, options: { idempotencyKey: "k" } });
    // A refusal returned without a write is the command's one answer, also after cleanup.
    const returned = notStarted("release_not_eligible", "unavailable", 503);
    const again = offlineProvider(f, () => ({ status: "refused", error: returned }));
    const error = await runAccountCommand(["recover", "acc-1", "--input-stdin", ...dirs(f)], again.output, 2_000, { input: stdin(recovery) }).then(() => null, (cause: unknown) => cause);
    expect(error).toMatchObject({ error: returned }); expect(again.errors).toEqual([]); expect(f.lines).toEqual([]);
    expect(again.events).toEqual(["built", "disposed", "closed"]);
  });

  it.each(["commit", "refuse-committed", "refuse-not-started", "returned"] as const)(
    "offline %s: an unconfirmed disposal retains the store, the administration and the lock, writes no answer and reports cleanupConfirmed false", async outcome => {
      const f = fixture("better-auth");
      const fake = offlineProvider(f, options => {
        if (outcome === "commit") options.commit({ accountId: "acc-1", revision: REVISION });
        else if (outcome === "refuse-committed") options.refuse({ category: "unavailable", status: 503, reason: "audit_failed", retry: "none", effect: "committed" });
        else if (outcome === "refuse-not-started") options.refuse(notStarted("account_not_found", "not_found", 404));
        else return { status: "refused", error: notStarted("release_not_eligible", "unavailable", 503) };
        return { status: "committed" };
      });
      fake.dispose.mockImplementation(async () => { fake.events.push("dispose-failed"); throw new Error(`private-${SECRET}`); });
      const retain = vi.spyOn(ownership, "retainAuthenticationOwnership").mockImplementation(() => {});
      const error = await runAccountCommand(["enroll", "acc-1", "--input-stdin", ...dirs(f)], fake.output, 2_000, { input: stdin(enrollment) })
        .then(() => null, (cause: unknown) => cause);
      const committed = outcome === "commit" || outcome === "refuse-committed";
      expect(error).toMatchObject({ code: "disposal_unconfirmed", cleanupConfirmed: false, committed: committed ? true : undefined });
      // The public standard-error body: a definite outcome adds no effect.
      expect(providerAdminErrorBody(error)).toEqual({ code: "disposal_unconfirmed", error: DISPOSAL_UNCONFIRMED, cleanupConfirmed: false,
        ...(committed ? { committed: true } : {}) });
      expect(String(error)).not.toContain(SECRET);
      expect(f.lines).toEqual([]); expect(fake.errors).toEqual([]);
      expect(fake.events).toEqual(["built", "dispose-failed"]);
      expect(retain).toHaveBeenCalledTimes(1);
      const [retained] = retain.mock.calls[0]! as unknown as [{ store: stores.SqliteStateStore; administration: unknown; lock: { release(): void } }];
      expect(retained.administration).toBe(fake.administration);
      expect(existsSync(f.paths.controllerLockPath)).toBe(true);
      vi.restoreAllMocks();
      await closeOwnership.closeOfflineStore(retained.store, retained.lock as never);
    });

  it.each([
    ["refuse-unknown", "unknown"], ["returned-unknown", "unknown"], ["returned-cleanup-unconfirmed", "cleanup_unconfirmed"], ["threw", "unknown"],
  ] as const)("offline %s: an uncertain effect followed by an unconfirmed disposal is reported with it, retained, never on standard output", async (outcome, effect) => {
    const f = fixture("better-auth");
    const uncertain = { ...unknown, reason: "provider_outcome_unknown", effect };
    const fake = offlineProvider(f, options => {
      if (outcome === "refuse-unknown") { options.refuse(uncertain); return { status: "committed" }; }
      if (outcome === "threw") throw new Error(`private-${SECRET}`);
      return { status: "refused", error: uncertain };
    });
    fake.dispose.mockImplementation(async () => { fake.events.push("dispose-failed"); throw new Error(`private-${SECRET}`); });
    const retain = vi.spyOn(ownership, "retainAuthenticationOwnership").mockImplementation(() => {});
    const error = await runAccountCommand(["recover", "acc-1", "--input-stdin", ...dirs(f)], fake.output, 2_000, { input: stdin(recovery) })
      .then(() => null, (cause: unknown) => cause);
    // The public standard-error body names the uncertain effect beside the unconfirmed cleanup, and nothing else.
    const body = providerAdminErrorBody(error);
    expect(body).toEqual({ code: "disposal_unconfirmed", error: DISPOSAL_UNCONFIRMED, cleanupConfirmed: false, effect });
    expect(JSON.stringify(body)).not.toContain(SECRET); expect(String(error)).not.toContain(SECRET);
    expect(f.lines).toEqual([]); expect(fake.errors).toEqual([]);
    expect(fake.events).toEqual(["built", "dispose-failed"]); expect(fake.calls).toHaveLength(1);
    expect(retain).toHaveBeenCalledTimes(1);
    const [retained] = retain.mock.calls[0]! as unknown as [{ store: stores.SqliteStateStore; administration: unknown; lock: { release(): void } }];
    expect(retained.administration).toBe(fake.administration); expect(retained.store).toBeInstanceOf(RealStore);
    expect(existsSync(f.paths.controllerLockPath)).toBe(true);
    vi.restoreAllMocks();
    await closeOwnership.closeOfflineStore(retained.store, retained.lock as never);
  });

  it("offline: a standard output failing after a confirmed cleanup reports the committed effect once", async () => {
    const f = fixture("better-auth");
    const fake = offlineProvider(f, options => { options.commit({ accountId: "acc-1", revision: REVISION }); return { status: "committed" }; });
    const output = { write: () => { throw new Error("stdout closed"); }, reportError: fake.output.reportError };
    const error = await runAccountCommand(["enroll", "acc-1", "--input-stdin", ...dirs(f)], output, 2_000, { input: stdin(enrollment) }).then(() => null, (cause: unknown) => cause);
    expect(error).toMatchObject({ error: { category: "unavailable", status: 503, reason: "output_unavailable", retry: "none", effect: "committed" } });
    expect(fake.errors).toEqual([]); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("the other account commands never compose the provider administration offline", async () => {
    const f = fixture("better-auth");
    const create = vi.spyOn(ownership, "createAuthenticationAdministration");
    const { output, errors } = io(f);
    await runAccountCommand(["create", "agent", ...dirs(f)], output, 2_000);
    expect(errors).toEqual([]); expect(f.lines).toHaveLength(1);
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["open", "token"])("offline %s with the real composition: a valid request answers accounts_not_enabled with no effect; a key is refused first", async mode => {
    const f = fixture(mode);
    const create = vi.spyOn(ownership, "createAuthenticationAdministration");
    expect(await refusal(f, ["enroll", "acc-1", "--input-stdin"])).toEqual(notStarted("accounts_not_enabled", "unavailable", 503));
    expect(await refusal(f, ["recover", "acc-1", "--input-stdin"], stdin(recovery))).toEqual(notStarted("accounts_not_enabled", "unavailable", 503));
    expect(await refusal(f, ["enroll", "acc-1", "--input-stdin", "--idempotency-key", "k"])).toEqual(notStarted("idempotency_unavailable", "unavailable", 503));
    expect(create).toHaveBeenCalledTimes(3);
    expect(f.lines).toEqual([]); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });
});

describe("knowledge attachment operations lock-first (D3-2c)", () => {
  const seed = (f: ReturnType<typeof fixture>) => {
    const seeded = new stores.SqliteStateStore(f.paths.databasePath);
    seeded.saveKnowledgeProject({ id: "project-a", name: "Alpha", status: "active", revision: 1, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() }, "fixture");
    seeded.close();
  };
  const collect = (f: ReturnType<typeof fixture>) => {
    const errors: string[] = [];
    return { errors, output: { write: f.write, reportError: (line: string) => { errors.push(line); } } };
  };
  const upload = { projectId: "project-a", recordKind: "task", recordId: "k-1", filename: "a.txt", mediaType: "text/plain", dataBase64: "aGVsbG8=" };

  it("offline, only an attachment command composes the installation's attachment storage, and the keyed upload is still refused", async () => {
    const f = fixture(); seed(f);
    const build = offline.buildOfflineOperationsRuntime, configs: Array<Record<string, unknown>> = [];
    vi.spyOn(offline, "buildOfflineOperationsRuntime").mockImplementation(config => { configs.push(config as never); return build(config); });
    const { output, errors } = collect(f);
    await runKnowledgeOperation({ name: "attachment_policy", write: false, input: { projectId: "project-a" } }, f.paths, output);
    expect(JSON.parse(f.lines.pop()!)).toMatchObject({ projectId: "project-a", accounting: "logical_attachment_records", physicalDiskUsage: null });
    expect(configs.at(-1)!.attachments).toEqual({ objectDirectory: f.paths.knowledgeAttachmentDirectory, limits: loadAttachmentLimits(f.paths.dataDirectory) });
    await runKnowledgeOperation({ name: "tasks", write: false, input: { projectId: "project-a" } }, f.paths, output);
    expect(JSON.parse(f.lines.pop()!)).toMatchObject({ items: [], total: 0 });
    expect(configs.at(-1)).not.toHaveProperty("attachments");
    // No retention offline: the runner delivers its refusal of the key before any effect, with the storage composed.
    await runKnowledgeOperation({ name: "create_attachment", write: true, input: upload, idempotencyKey: "k-1" }, f.paths, output);
    expect(errors.map(line => JSON.parse(line))).toEqual([{ error: { category: "unavailable", status: 503, reason: "idempotency_unavailable", retry: "none", effect: "not_started" } }]);
    expect(configs.at(-1)!.attachments).toEqual({ objectDirectory: f.paths.knowledgeAttachmentDirectory, limits: loadAttachmentLimits(f.paths.dataDirectory) });
    expect(existsSync(f.paths.knowledgeAttachmentDirectory)).toBe(false);
    expect(f.lines).toEqual([]);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("offline, an unreadable attachment policy refuses only the attachment commands, before the runtime is built", async () => {
    const f = fixture(); seed(f);
    mkdirSync(f.paths.dataDirectory, { recursive: true });
    writeFileSync(join(f.paths.dataDirectory, "knowledge-policy.json"), "private-policy-bytes{");
    const build = vi.spyOn(offline, "buildOfflineOperationsRuntime");
    const { output } = collect(f);
    for (const [name, write, input] of [["attachment_policy", false, { projectId: "project-a" }], ["create_attachment", true, upload]] as const) {
      const refusal = await runKnowledgeOperation({ name, write, input }, f.paths, output).catch((error: unknown) => error);
      expect(refusal, name).toMatchObject({ error: operationError("offline_unavailable") });
      expect(JSON.stringify(refusal), name).not.toContain("private-policy-bytes");
    }
    expect(build).not.toHaveBeenCalled();
    await runKnowledgeOperation({ name: "tasks", write: false, input: { projectId: "project-a" } }, f.paths, output);
    expect(build).toHaveBeenCalledTimes(1); expect(f.lines).toHaveLength(1);
    expect(existsSync(f.paths.knowledgeAttachmentDirectory)).toBe(false); expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("online, each reply is bounded by its operation's own ceiling, and nothing is composed offline", async () => {
    const f = fixture(); owner(f);
    let reply: { status: number; body: string } = { status: 503, body: JSON.stringify({ error: operationError("maintenance") }) };
    const server = createServer((_request, response) => { response.writeHead(reply.status); response.end(reply.body); });
    await new Promise<void>(resolve => server.listen(f.paths.adminSocketPath, resolve));
    cleanup.push(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
    const seen = observe(), request = vi.spyOn(adminSocket, "requestAdminSocket"), build = vi.spyOn(offline, "buildOfflineOperationsRuntime");
    const { output } = collect(f);
    const run = (name: KnowledgeOperationCommandName) =>
      runKnowledgeOperation({ name, write: name === "create_attachment" || name === "create_task",
        input: name === "create_attachment" ? upload : { projectId: "project-a" } }, f.paths, output);
    for (const name of [...knowledgeAttachmentNames, "tasks", "create_task"] as const) {
      await expect(run(name), name).rejects.toMatchObject({ error: operationError("maintenance") });
      const [, , , ceiling, target] = request.mock.calls.at(-1)!;
      expect(ceiling, name).toBe(knowledgeOperationResponseBytes(name));
      expect((target as { path: string }).path, name).toBe(`/api/operations/knowledge.${name}`);
    }
    expect(request.mock.calls.map(call => call[3])).toEqual([2 * 1024 * 1024, 256 * 1024, 8 * 1024 * 1024, 14_100_000, 256 * 1024,
      OPERATIONS_RESPONSE_BYTES, OPERATIONS_RESPONSE_BYTES]);
    // Past the default ceiling a list reply is still read whole, then refused as no released DTO; past its own it is cut off.
    reply = { status: 200, body: "x".repeat(OPERATIONS_RESPONSE_BYTES + 1) };
    await expect(run("attachments")).rejects.toMatchObject({ error: operationError("admin_invalid_response") });
    await expect(run("attachment_policy")).rejects.toMatchObject({ error: operationError("admin_response_limit") });
    reply = { status: 200, body: "x".repeat(2 * 1024 * 1024 + 1) };
    await expect(run("attachments")).rejects.toMatchObject({ error: operationError("admin_response_limit") });
    await expect(run("check_attachment_batch")).rejects.toMatchObject({ error: operationError("admin_invalid_response") });
    // A submitted upload whose reply is not its released DTO is an unknown outcome, never run offline.
    await expect(run("create_attachment")).rejects.toMatchObject({ error: { category: "outcome_unknown", reason: "admin_outcome_unknown", effect: "unknown" } });
    expect(build).not.toHaveBeenCalled(); expect(seen.opened).toEqual([]); expect(f.lines).toEqual([]);
  }, 30_000);
});
