import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerAuthentication } from "@/server/bootstrap/authentication";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { buildOfflineOperationsRuntime } from "@/server/bootstrap/offline-operations-runtime";
import { acquireControllerLock, type ControllerLock } from "@/server/controller-lock";
import { authenticationAdminHandler } from "@/server/authentication-admin";
import { AuthenticationService } from "@/server/modules/authentication";
import type { AccountProviderPort } from "@/server/modules/operations";
import { SqliteStateStore } from "@/server/sqlite-store";
import { createControllerServer } from "@/server/http-server";
import { Authenticator } from "./factor-fixture";
import { count, PROVIDER_ENTRY, readCommitted } from "./fixture";
import { seedHuman } from "./account-seeds";
import { lifetimeOperations } from "./isolated-browser-composition";
import { request } from "./server-request";

const closes: Array<() => Promise<void> | void> = [];
afterEach(async () => { vi.useRealTimers(); for (const close of closes.splice(0).reverse()) await close(); });
let peers = 1;
const humanId = "69849424-2aba-4fdd-b4fa-a394a77a193c";
const password = "production-finite-password-123";
const email = "human@fixture.invalid";
/**
 * The trusted local operator's `account.enroll` or `account.recover` (D3-1d)
 * as `account enroll|recover` runs it under the held controller lock: the offline operations runtime over
 * `accountProviderPort()` of the provider lifetime under test, its offline
 * mint, then the shared runner. The result is the runner's own.
 */
async function operator(lifetime: { store: SqliteStateStore; administration: { accountProviderPort(): AccountProviderPort }; activeMode: string },
  lock: ControllerLock, operation: "account.enroll" | "account.recover", input: Record<string, unknown>) {
  const runtime = buildOfflineOperationsRuntime({ store: lifetime.store, controllerLock: lock, activeMode: lifetime.activeMode, now: Date.now,
    logs: { controller() {} }, requestBudget: new AuthenticationRequestBudget(16, 4),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    eligibility: { controllerEligible: () => true, providerSessionEligible: () => false },
    accountProvider: lifetime.administration.accountProviderPort() });
  if (!runtime.supported) throw new Error("The operator needs a supported authentication mode.");
  const minted = await runtime.mintOffline({});
  if (!minted.ok) throw new Error(`Offline mint refused: ${JSON.stringify(minted.error)}`);
  const registered = runtime.registry.get(operation);
  if (registered?.kind !== "mutation") throw new Error(`${operation} is not a registered mutation.`);
  return runtime.runner.run(registered, minted.context, input);
}
async function fixture(enrolled = true) {
  const root = mkdtempSync(join(tmpdir(), "rbac-production-")); closes.push(() => rmSync(root, { recursive: true, force: true }));
  let store = new SqliteStateStore(join(root, "state.sqlite3"));
  // A synthetic human account from the account.create writer; schema 58 has no owner.
  seedHuman(store, humanId);
  const setup = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
  const installation = setup.generateToken("fixture").token; setup.setMode("token", "fixture");
  const entry = join(root, "provider.mjs"); writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(PROVIDER_ENTRY)};`, { mode: 0o600 });
  let authentication = new AuthenticationService(store);
  let composition = createControllerAuthentication({ store, authentication, dataDirectory: root, actor: "local-cli" });
  const execute = (action: string, input?: unknown) => composition.execute({ command: "auth-provider", action, ...(input ? { input } : {}) });
  await execute("configure", { module: entry, origin: "https://controller.test", signingSecret: { kind: "generate" } });
  // better-auth is selected with nothing enrolled; the human's sign-in comes from account.enroll after the restart (D3-1d).
  const select = authenticationAdminHandler({ authentication, closeMcpSessions: async () => {}, disconnectEvents() {} });
  if (!enrolled) {
    closes.push(async () => { await composition.dispose(); await store.closeAfterDrain(); });
    return { select, authentication, store, composition, installation, root };
  }
  await select({ command: "mode set", value: "better-auth" });
  expect(authentication.status()).toMatchObject({ activeMode: "token", configuredMode: "better-auth", restartRequired: true });
  expect(authentication.authenticateInstallation(installation)).not.toBeNull();
  await composition.dispose(); await store.closeAfterDrain();
  store = new SqliteStateStore(join(root, "state.sqlite3")); authentication = new AuthenticationService(store);
  composition = createControllerAuthentication({ store, authentication, dataDirectory: root, actor: "local-cli" });
  await authentication.prepareAccountMode();
  await store.admission.run(() => authentication.assertStartupPolicy());
  const browserAuthentication = await composition.prepareBrowserAuthentication({ origin: "https://controller.test" });
  const { operations } = await lifetimeOperations({ store, activeMode: authentication.mode(), listening: () => true, lifetime: composition });
  const server = createControllerServer({ operations, operationsCookieBoundary: { origin: "https://controller.test", cookieBytes: 8192 },
    webRoot: root, host: "127.0.0.1", port: 47831, accessToken: "old-pairing-secret",
    identity: composition.identity, authentication, publicOrigin: "https://controller.test", browserAuthentication, admission: store.admission });
  closes.push(async () => { await server.close(); await composition.dispose(); await store.closeAfterDrain(); });
  // The operator enrolls the human on this better-auth lifetime: account.enroll through the runner over its
  // accountProviderPort(), with the same load the controller's readiness and browser authentication use.
  const lock = acquireControllerLock(join(root, "controller.lock"));
  try {
    expect(await operator({ store, administration: composition, activeMode: authentication.mode() }, lock, "account.enroll",
      { accountId: humanId, email, name: "Human", password })).toMatchObject({ ok: true, value: { accountId: humanId, revision: expect.stringMatching(/^[0-9a-f]{32}$/) } });
  } finally { lock.release(); }
  const cookie = new Map<string, string>(), peer = `198.18.10.${peers++}`;
  const call = async (path: string, body?: unknown, headers: Record<string, string> = {}, method = body === undefined ? "GET" : "POST") => {
    const incoming = Object.assign(new PassThrough(), { url: path, method, headers: { host: "controller.test", origin: "https://controller.test", "content-type": "application/json",
      ...(cookie.size ? { cookie: [...cookie].map(([key, value]) => `${key}=${value}`).join("; ") } : {}), ...Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])) }, rawHeaders: [], socket: { remoteAddress: peer } });
    return new Promise<{ status: number; body: Record<string, unknown>; headers: Map<string, unknown> }>(resolve => {
      const values = new Map<string, unknown>(); let status = 0;
      const responseEvents = new EventEmitter();
      const response = Object.assign(responseEvents, { headersSent: false, writableFinished: false, destroyed: false,
        setHeader(key: string, value: unknown) { values.set(key.toLowerCase(), value); }, removeHeader(key: string) { values.delete(key.toLowerCase()); },
        writeHead(code: number, headers: Record<string, unknown> = {}) { status = code; this.headersSent = true; for (const [k, v] of Object.entries(headers)) values.set(k.toLowerCase(), v); return this; },
        end(text: string) {
          for (const line of (values.get("set-cookie") ?? []) as string[]) {
            const pair = line.split(";")[0]!, index = pair.indexOf("=");
            if (/Max-Age=0/i.test(line)) cookie.delete(pair.slice(0, index)); else cookie.set(pair.slice(0, index), pair.slice(index + 1));
          }
          this.writableFinished = true; responseEvents.emit("finish"); resolve({ status, body: JSON.parse(text), headers: values });
        }, destroy() { throw new Error("Unexpected incomplete response"); } });
      server.server.emit("request", incoming as unknown as IncomingMessage, response as unknown as ServerResponse);
      incoming.end(body === undefined ? undefined : JSON.stringify(body));
    });
  };
  /** Who the operations take the caller for: with no credential, or with one bearer. */
  const describeSession = (token: string | null) => request(server.server, "/api/operations/session.describe", token, "{}").completed;
  return { select, authentication, store, composition, installation, root, call, cookie, describeSession };
}

describe("actual controller production account composition", () => {
  it("keeps a healthy provider ready when a surviving mapping lost its native password, and never signs that mapping in (D3-1a)", async () => {
    const f = await fixture(); if (!f.call) throw new Error("Missing public composition");
    const storage = f.store.authenticationProviderStorage(), connection = storage.createProviderConnection();
    try { await storage.borrow(async () => { connection.prepare("UPDATE authentication_ba_account SET password=NULL").run([]); }); }
    finally { connection.close(); }
    // Readiness is the provider's own (configuration, runtime, storage): no account, enrollment or password is part of it.
    await expect(f.authentication.prepareAccountMode()).resolves.toBeUndefined();
    expect(await f.composition.execute({ command: "auth-provider", action: "status" })).toMatchObject({ productionAccountModeAvailable: true });
    expect((await f.call("/api/auth/status")).body).toEqual({ mode: "better-auth", loginAvailable: true });
    const path = join(f.root, "state.sqlite3"), tables = ["account_grants", "principal_credentials", "authentication_ba_session", "authentication_provider_subjects"];
    const before = tables.map(table => count(path, table));
    // The mapping without a native password is not a credential: sign-in is denied with no cookie, session or role.
    const denied = await f.call("/api/auth/sign-in/email", { email, password });
    expect(denied.status).toBe(401); expect(f.cookie!.size).toBe(0);
    for (const line of (denied.headers.get("set-cookie") ?? []) as string[]) expect(line, "A refusal may only clear a cookie.").toMatch(/Max-Age=0/i);
    expect(JSON.stringify(denied.body)).not.toContain(humanId);
    const session = await f.call("/api/auth/get-session");
    expect(session.body).toMatchObject({ authenticated: false }); expect(JSON.stringify(session.body)).not.toContain(humanId);
    const refused = (reason: string) => ({ status: 401, body: { error: { category: "unauthenticated", reason } } });
    expect(await f.describeSession!(null)).toMatchObject(refused("credential_required"));
    expect(await f.describeSession!(f.installation)).toMatchObject(refused("installation_token_in_account_mode"));
    expect(tables.map(table => count(path, table))).toEqual(before);
    expect(readCommitted(path, database => database.prepare("SELECT count(*) n FROM account_grants WHERE account_id=?").get(humanId))).toEqual({ n: 0 });
  });
  it("selects better-auth from provider readiness alone: no enrollment, owner or admin is needed and nothing is granted (D3-1a)", async () => {
    const f = await fixture(false);
    const path = join(f.root, "state.sqlite3"), tables = ["account_grants", "principal_credentials", "authentication_ba_user", "authentication_provider_subjects"];
    const before = tables.map(table => count(path, table));
    await expect(f.select({ command: "mode set", value: "better-auth" })).resolves.toMatchObject({ activeMode: "token", configuredMode: "better-auth", restartRequired: true });
    expect(await f.composition.execute({ command: "auth-provider", action: "status" })).toMatchObject({ productionAccountModeAvailable: true });
    expect(tables.map(table => count(path, table))).toEqual(before);
  });
  it("prepares before restart, publicly logs in the same human and denies every unsupported legacy surface", async () => {
    const f = await fixture(); if (!f.call) throw new Error("Missing public composition");
    expect(await f.composition.execute({ command: "auth-provider", action: "status" })).toMatchObject({ productionAccountModeAvailable: true });
    expect(await f.composition.execute({ command: "auth-provider", action: "status" })).not.toHaveProperty("owner");
    expect((await f.call("/api/auth/status")).body).toEqual({ mode: "better-auth", loginAvailable: true });
    const login = await f.call("/api/auth/sign-in/email", { email, password });
    expect(login.status).toBe(200); expect(JSON.stringify(login.body)).not.toMatch(/token|password|hash/);
    expect(login.headers.get("cache-control")).toBe("no-store");
    const session = await f.call("/api/auth/get-session"); expect(session.status).toBe(200); expect(JSON.stringify(session.body)).toContain(humanId);
    for (const path of ["/api/dashboard", "/api/events", "/api/backups", "/api/user-backups", "/api/metrics", "/api/directories", "/api/identity/bootstrap", "/api/identity/admin",
      "/api/projects/x/environment", "/api/projects/x/storage/cache", "/api/projects/x/godot-web", "/api/dev-vault", "/api/auth/sign-up/email", "/api/auth/revoke-sessions", "/api/auth/update-user"]) {
      expect((await f.call(path, {})).status, path).toBe(401);
    }
    expect((await f.call("/api/auth/get-session", undefined, { Authorization: `Bearer ${f.installation}` })).status).toBe(401);
    const old = f.cookie!.get("__Secure-wtc.session_token")!;
    expect((await f.call("/api/auth/sign-out", {})).status).toBe(200);
    expect((await f.call("/api/auth/get-session", undefined, { cookie: `__Secure-wtc.session_token=${old}` })).body).toMatchObject({ authenticated: false });
    expect(f.authentication.authenticateInstallation(f.installation)).toBeNull();
    expect(() => f.composition.identity.describeIdentity({ principalId: humanId, principalKind: "owner", credentialId: "retired-owner-session", authenticationMethod: "owner_session" } as never)).toThrow();
  });
  it("enforces integrated public TOTP enrollment/login replay and committed failed-guess budgets", async () => {
    const f = await fixture(); if (!f.call) throw new Error("Missing public composition");
    const clock = Date.now(); vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(clock);
    expect((await f.call("/api/auth/sign-in/email", { email, password })).status).toBe(200);
    const start = await f.call("/api/auth/two-factor/enable", { password }); expect(start.status).toBe(200);
    const authenticator = new Authenticator(start.body.totpURI as string);
    const code = authenticator.code();
    expect((await f.call("/api/auth/two-factor/verify-totp", { code })).status).toBe(200);
    f.cookie!.clear();
    expect((await f.call("/api/auth/sign-in/email", { email, password })).body).toMatchObject({ outcome: "challenge", authenticated: false, method: "totp" });
    expect((await f.call("/api/auth/two-factor/verify-totp", { code })).status).toBe(401);
    vi.setSystemTime(clock + 31_000);
    const next = authenticator.code(); expect((await f.call("/api/auth/two-factor/verify-totp", { code: next })).status).toBe(200);
    f.cookie!.clear(); await f.call("/api/auth/sign-in/email", { email, password });
    expect((await f.call("/api/auth/two-factor/verify-totp", { code: next })).status).toBe(401);
    vi.setSystemTime(clock + 120_000);
    f.cookie!.clear(); await f.call("/api/auth/sign-in/email", { email, password });
    for (let i = 0; i < 5; i++) expect((await f.call("/api/auth/two-factor/verify-totp", { code: "invalid" })).status).toBe(400);
    // Validly-shaped wrong codes enter native verification and roll its failed transaction back.
    const charged = async () => {
      const storage = f.store.authenticationProviderStorage(), connection = storage.createProviderConnection();
      try { return await storage.borrow(async () => (connection.prepare("SELECT coalesce(sum(charged),0) n FROM authentication_factor_budgets WHERE epoch=? AND scope='totp'").all([Math.floor(Date.now()/60_000)])[0] as {n:number}).n); }
      finally { connection.close(); }
    };
    const before = await charged();
    expect((await f.call("/api/auth/two-factor/verify-totp", { code: authenticator.wrong() })).status).toBe(401);
    expect(await charged()).toBe(before + 1);
    // The native limiter may refuse sooner than the controller ceiling. Neither
    // a native rollback nor a refused guess restores a committed controller charge.
    for (let i = 0; i < 5; i++) expect([401, 429]).toContain((await f.call("/api/auth/two-factor/verify-totp", { code: authenticator.wrong() })).status);
    expect((await f.call("/api/auth/two-factor/verify-totp", { code: authenticator.code() })).status).toBe(429);
    expect(await charged()).toBeLessThanOrEqual(5);
  });
});
