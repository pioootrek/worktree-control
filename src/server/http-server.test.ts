import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { AuthenticationRequestBudget } from "./bootstrap/authentication-request-budget";
import { createControllerOperationEligibility } from "./bootstrap/authentication-provider-lifetime";
import { buildOperationsRuntime } from "./bootstrap/operations-runtime";
import { createControllerServer, type ControllerServer } from "./http-server";
import { directAdmission } from "./database-admission";
import { AuthenticationService, type AuthenticationProviderRuntime } from "./modules/authentication";
import { SqliteStateStore } from "./sqlite-store";
import { AuthenticationHttp } from "./transports/authentication-http";
import { ownedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { storedCredentials } from "../../tests/support/stored-state";

const controllers: ControllerServer[] = [];
const stores: SqliteStateStore[] = [];
const directories: string[] = [];

async function fixture(options: Omit<Parameters<typeof createControllerServer>[0], "webRoot"> = {}) {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-http-"));
  directories.push(directory);
  writeFileSync(join(directory, "index.html"), "<!doctype html><title>Switcher</title>");
  writeFileSync(join(directory, "app.js"), "void 0;");
  const controller = createControllerServer({ ...options, webRoot: directory });
  controllers.push(controller);
  await new Promise<void>((resolve, reject) => {
    controller.server.once("error", reject);
    controller.server.listen(0, "127.0.0.1", resolve);
  });
  return { base: `http://127.0.0.1:${(controller.server.address() as AddressInfo).port}` };
}

/** The listener with the real operations over a store that holds an installation token and an agent's account token; `session` answers who it takes the caller for. */
async function sessionFixture(mode: "legacy" | "open" | "token" | "better-auth", publicOrigin?: string, browserAuthentication?: AuthenticationHttp) {
  const directory = mkdtempSync(join(tmpdir(), "worktree-control-http-store-"));
  directories.push(directory);
  const store = new SqliteStateStore(join(directory, "state.sqlite3"));
  stores.push(store);
  const installationToken = new AuthenticationService(store).generateToken("test").token;
  const agentId = randomUUID(), tokenId = randomUUID(), agentToken = `wts_${tokenId}_${randomBytes(32).toString("hex")}`;
  store.savePrincipal({ id: agentId, kind: "agent", status: "active" }, "fixture");
  store.accountAdministration().issueToken({ accountId: agentId, tokenId, label: "agent", verifierHash: createHash("sha256").update(agentToken, "utf8").digest("hex"),
    expiresAt: "2999-01-01T00:00:00.000Z", at: new Date().toISOString(), author: { principalId: "installation", authenticationMethod: "installation_token" } });
  const operations = buildOperationsRuntime({
    store, activeMode: mode, now: Date.now, logs: { controller() {} }, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
    eligibility: createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined }),
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    listeners: { api: () => true },
  });
  const { base } = await fixture({ publicOrigin, operations, browserAuthentication, authentication: { mode: () => mode } });
  const session = async (headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}/api/operations/session.describe`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{}" });
    const body = await response.json() as { actor?: { kind: string }; error?: { reason: string } };
    return [response.status, body.actor?.kind ?? body.error?.reason];
  };
  /** Every row this connection wrote since it opened, and the agent token's recorded use. */
  const written = () => ({ rows: ownedFixtureDatabase(store).prepare("SELECT total_changes()").pluck().get(), used: storedCredentials(store).getCredentialForAuthentication(tokenId)?.lastUsedAt });
  return { base, installationToken, agentToken, session, written };
}

afterEach(async () => {
  await Promise.all(controllers.splice(0).map((controller) => controller.close()));
  for (const store of stores.splice(0)) store.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** One request whose target is sent as written: fetch would resolve its dot segments first. An announced body is never sent. */
function raw(base: string, path: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const call = request(base, { path, method: options.method ?? "GET", headers: options.headers, agent: false }, response => {
      const chunks: Buffer[] = [];
      response.on("data", chunk => chunks.push(chunk));
      response.on("end", () => { resolve({ status: response.statusCode!, body: Buffer.concat(chunks).toString("utf8") }); call.destroy(); });
    });
    call.once("error", reject);
    if (options.headers?.["Content-Length"]) call.flushHeaders(); else call.end();
  });
}

/** The browser's sign-in as an account-mode controller mounts it, over a provider that must never be asked. */
function browserSignIn(unavailable: () => boolean = () => false) {
  const authenticateRequest = vi.fn<AuthenticationProviderRuntime["authenticateRequest"]>(), browser = vi.fn<AuthenticationProviderRuntime["browser"]>();
  const adapter = new AuthenticationHttp({ origin: "https://controller.test", admission: directAdmission, maintenance: unavailable,
    limits: { passwordBodyBytes: 4096, webAuthnBodyBytes: 32_768, cookieBytes: 8192, bodyTimeoutMs: 10_000, json: { maxDepth: 8, maxFields: 64 }, reservedCompletionSlots: 0 },
    runtime: { authenticateRequest, browser } as unknown as AuthenticationProviderRuntime, status: () => ({ mode: "better-auth", loginAvailable: true }) });
  return { adapter, untouched: () => { expect(authenticateRequest).not.toHaveBeenCalled(); expect(browser).not.toHaveBeenCalled(); } };
}

/** Written out here once, so that a change of the text is a change of this test. */
const NOT_FOUND = '{"code":"not_found","error":"This API path does not exist. Operations are at /api/operations/{id}."}';
/**
 * Paths an earlier release served, each with a body its handler accepted, so that only the missing route can
 * refuse it. None has an alias.
 */
const registration = { name: "App", repositoryPath: "/tmp/app", port: 3000, launchPreset: "godot-web", godotWeb: { exporter: { kind: "preset", preset: "Web" } } };
const REMOVED: ReadonlyArray<readonly [string, object]> = [
  ["/api/identity", {}], ["/api/identity?principal=agent-1", {}], ["/api/identity/bootstrap", { label: "First owner", sessionLifetimeSeconds: 300 }],
  ["/api/identity/admin", { action: "create-knowledge-project", name: "Shared" }],
  ["/api/runtime/read", { operation: "list-projects" }], ["/api/runtime/mutate", { operation: "claim" }], ["/api/runtime/tests", { operation: "enqueue" }],
  ["/api/runtime/configuration", {}], ["/api/runtime/configuration?operation=profiles", {}], ["/api/metrics", {}],
  ["/api/projects", registration], ["/api/projects?name=App", registration], ["/api/projects/project-1", {}], ["/api/projects/project%2F1", {}],
  ...["reservation", "operation", "tls", "environment", "environment-profiles", "environment-profile-selection", "test-environment-profiles", "test-preset-profiles",
    "test-preset-timeouts", "tests", "test-runs?limit=1", "test-runs/run-1", "test-metrics", "test-run-comparison", "godot-web/rebuild", "metadata/refresh"]
    .map(path => [`/api/projects/project-1/${path}`, {}] as const),
  ["/api/projects/project-1/godot-web", { config: null }],
  ["/api/projects/project-1/storage/refresh", { worktreePath: "/code/web-feature" }],
  ["/api/projects/project-1/storage/cache", { worktreePath: "/code/web-feature", cache: "next" }],
  ["/api/test-runs/run-1", {}], ["/api/test-runs/run-1/cancel", {}], ["/api/settings/test-queue", {}], ["/api/settings/capacity", { enabled: true, limit: 2 }],
  ["/api/knowledge", { operation: "archive_project", input: { projectId: "knowledge-1", expectedRevision: 1 } }],
  ["/api/knowledge?operation=link_runtime", { operation: "link_runtime", input: { projectId: "knowledge-1", runtimeProjectId: "project-1" } }],
  ["/api/mcp/diagnostics", {}], ["/api/directories?path=/home/test&files=certificates", {}],
  ["/api/dashboard", {}], ["/api/dashboard/live?project=project-1&section=runtime", {}], ["/api/events", {}],
  ["/api/dev-vault", { command: { projectId: "project-1", operation: "list" } }],
  ["/api/user-backups", { action: "status", idempotencyKey: "export-status" }],
  ["/api/backups", { action: "restore", backupId: "backup-11111111-1111-4111-8111-111111111111", idempotencyKey: "backup-restore", confirmation: "replace-entire-installation" }],
];
/** Paths no release served, among them the neighbours of removed ones and of the operations. */
const UNKNOWN = ["/api/", "/api/unknown", "/api/identity/", "/api/identityx", "/api/projects/", "/api/projects/project-1/metadata", "/api/knowledge/", "/api/runtime/reads",
  "/api/operations-old/session.describe"];
/** Targets whose parsed path is an API path, whatever the raw one looks like. */
const SPELLINGS = ["/./api/unknown", "/x/../api/unknown", "/x/%2e%2e/api/projects", "//other.invalid/api/unknown"];
const COOKIE = "__Secure-wtc.session_token=fixture";
const NO_HEADERS: Record<string, string> = {};

describe("controller access boundary", () => {
  it("serves the dashboard's files beside the API", async () => {
    const f = await fixture();
    const page = await fetch(f.base);
    expect([page.status, page.headers.get("cache-control"), page.headers.get("x-content-type-options")]).toEqual([200, "no-cache", "nosniff"]);
    expect(page.headers.get("content-security-policy")).toContain("default-src 'self'");
    const script = await fetch(`${f.base}/app.js`);
    expect([script.status, script.headers.get("content-type"), await script.text()]).toEqual([200, "text/javascript; charset=utf-8", "void 0;"]);
    expect((await fetch(`${f.base}/missing.js`)).status).toBe(404);
    expect((await fetch(`${f.base}/%`)).status).toBe(400);
    expect((await fetch(f.base, { method: "POST" })).status).toBe(405);
  });

  it("names its start mode to the browser, and refuses the status read without a supported one", async () => {
    const status = async (authentication?: { mode(): string }) => {
      const response = await fetch(`${(await fixture({ authentication })).base}/api/auth/status`);
      expect(response.headers.get("cache-control")).toBe("no-store");
      return [response.status, await response.json()];
    };
    for (const mode of ["open", "token", "better-auth"]) expect(await status({ mode: () => mode })).toEqual([200, { mode, loginAvailable: false }]);
    const refused = [503, { code: "auth_mode_unavailable" }];
    expect(await status()).toEqual(refused);
    for (const mode of ["legacy", "unknown", "Token", "", undefined]) expect(await status({ mode: () => mode as string }), String(mode)).toEqual(refused);
  });

  it("has no MCP address: with a provider cookie or without one it is a file nobody has", async () => {
    const f = await fixture();
    for (const path of ["/mcp", "/mcp/operations"]) for (const headers of [NO_HEADERS, { Cookie: COOKIE }]) {
      const missing = await fetch(`${f.base}${path}`, { headers });
      expect([missing.status, await missing.text()], path).toEqual([404, "Not found"]);
      expect((await fetch(`${f.base}${path}`, { method: "POST", headers, body: "{}" })).status, path).toBe(405);
    }
  });

  it("allows the inline bootstrap scripts required by a static Next.js export", async () => {
    const { base } = await fixture();
    const response = await fetch(base);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain("script-src 'self' 'unsafe-inline'");
  });

  it.each(["legacy", "open", "token"] as const)("takes the pairing token for no caller in %s mode, in either product header or both", async mode => {
    const { session } = await sessionFixture(mode);
    const expected = mode === "legacy" ? "unknown_mode" : "legacy_credential";
    for (const value of ["test-access-token", "wrong-token"]) for (const header of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
      expect(await session({ [header]: value }), `${header}: ${value}`).toEqual([401, expected]);
    }
    expect(await session({ "X-Worktree-Control-Token": "wrong-token", "X-Worktree-Switcher-Token": "test-access-token" }))
      .toEqual([401, mode === "legacy" ? "unknown_mode" : "mixed_credentials"]);
    expect(await session()).toEqual(mode === "open" ? [200, "installation"] : [401, mode === "legacy" ? "unknown_mode" : "credential_required"]);
  });

  it.each(["legacy", "open", "token", "better-auth"] as const)("answers every unknown API path in %s mode with one 404 that depends on no method, credential or body and writes nothing", async mode => {
    const f = await sessionFixture(mode);
    const wrong = `${f.installationToken.slice(0, -1)}${f.installationToken.endsWith("0") ? "1" : "0"}`;
    const credentials: Record<string, Record<string, string>> = {
      none: {},
      "agent token": { Authorization: `Bearer ${f.agentToken}` },
      "wrong agent token": { Authorization: `Bearer ${f.agentToken.slice(0, 41)}${"a".repeat(64)}` },
      "unrecognized bearer": { Authorization: "Bearer scoped-token" },
      "foreign origin": { Authorization: `Bearer ${f.agentToken}`, Origin: "https://attacker.invalid" },
      // Better-auth refuses these with its fixed 401 on every API path (the next test).
      ...(mode === "better-auth" ? {} : {
        "installation token": { Authorization: `Bearer ${f.installationToken}` },
        "installation token in the header": { "X-Worktree-Control-Token": f.installationToken },
        "wrong installation token": { Authorization: `Bearer ${wrong}` },
        "legacy secret": { "X-Worktree-Control-Token": "test-access-token" },
        "legacy secret in the pre-rename header": { "X-Worktree-Switcher-Token": "test-access-token" },
        "two credentials": { "X-Worktree-Control-Token": "test-access-token", Authorization: `Bearer ${f.installationToken}` },
      }),
    };
    const before = f.written();
    expect(before.used).toBeNull();
    let expected: Record<string, string> | undefined;
    const check = async (path: string, method: string, name: string, payload: object) => {
      const label = `${method} ${path} with ${name}`, bodyless = method === "GET" || method === "HEAD";
      const response = await fetch(`${f.base}${path}`, { method, headers: { ...credentials[name], ...(bodyless ? {} : { "Content-Type": "application/json" }) }, body: bodyless ? undefined : JSON.stringify(payload) });
      expect(response.status, label).toBe(404);
      expect(await response.text(), label).toBe(method === "HEAD" ? "" : NOT_FOUND);
      const headers = Object.fromEntries([...response.headers].filter(([header]) => !["date", "connection", "keep-alive", "content-length", "transfer-encoding"].includes(header)));
      expected ??= headers;
      expect(headers, label).toEqual(expected);
      expect(headers, label).toMatchObject({ "cache-control": "no-store" });
    };
    for (const [path, payload] of [...REMOVED, ...UNKNOWN.map(path => [path, {}] as const)]) {
      for (const name of Object.keys(credentials)) await check(path, "POST", name, payload);
      for (const method of ["GET", "HEAD", "PUT", "PATCH", "DELETE"]) await check(path, method, "agent token", payload);
    }
    for (const path of SPELLINGS) for (const name of Object.keys(credentials)) {
      expect(await raw(f.base, path, { headers: credentials[name] }), `${path} with ${name}`).toEqual({ status: 404, body: NOT_FOUND });
    }
    // Answered from the target alone: the announced body never arrives.
    expect(await raw(f.base, "/api/projects", { method: "POST", headers: { ...credentials["agent token"], "Content-Type": "application/json", "Content-Length": "1048576" } })).toEqual({ status: 404, body: NOT_FOUND });
    expect(f.written()).toEqual(before);
    // The same listener does take the mode's own credential for a caller; legacy mode has none on the operations.
    expect(await f.session(mode === "open" ? {} : { Authorization: `Bearer ${mode === "better-auth" ? f.agentToken : f.installationToken}` }))
      .toEqual(mode === "legacy" ? [401, "unknown_mode"] : [200, mode === "better-auth" ? "agent" : "installation"]);
    expect((await fetch(`${f.base}/`)).status).toBe(200);
  }, 60_000);

  it("keeps the fixed credential refusals ahead of the 404", async () => {
    const f = await sessionFixture("better-auth"), before = f.written();
    const refusedHeaders: Record<string, string>[] = [
      { "X-Worktree-Control-Token": "test-access-token" }, { "X-Worktree-Switcher-Token": "test-access-token" },
      { Authorization: `Bearer ${f.installationToken}` }, { Cookie: COOKIE, Authorization: `Bearer ${f.agentToken}` }, { Cookie: COOKIE },
    ];
    for (const path of ["/api/unknown", "/api/identity", "/api/projects", "/api/projects/project-1/tls", "/api/knowledge"]) for (const method of ["GET", "POST", "DELETE"]) for (const headers of refusedHeaders) {
      const refused = await fetch(`${f.base}${path}`, { method, headers });
      expect([refused.status, await refused.json()], `${method} ${path} ${Object.keys(headers).join("+")}`).toEqual([401, { code: "invalid_credential" }]);
    }
    // A provider cookie is refused on them in every mode.
    const token = await sessionFixture("token");
    for (const [path] of REMOVED) {
      const refused = await fetch(`${token.base}${path}`, { method: "POST", headers: { Cookie: COOKIE, Authorization: `Bearer ${token.installationToken}` }, body: "{}" });
      expect([refused.status, await refused.json()], path).toEqual([401, { code: "invalid_credential" }]);
    }
    expect(f.written()).toEqual(before);
  });

  it("lets the mounted browser sign-in answer an unknown path with `auth` in it, and still answers 404 for the others", async () => {
    let unavailable = false;
    const signIn = browserSignIn(() => unavailable), f = await sessionFixture("better-auth", "https://controller.test", signIn.adapter), before = f.written();
    const Host = "controller.test", agent = { Authorization: `Bearer ${f.agentToken}` };
    const claimed = ["/api/unauthorized", "/api/projects/x/author", "/api/authx", "/api/auth/unknown", "/api/unknown/auth"];
    const answer = async (path: string, headers: Record<string, string>, method = "GET") => {
      const response = await raw(f.base, path, { method, headers });
      return [response.status, response.body];
    };
    const refused = (code: string) => JSON.stringify({ code });
    for (const path of claimed) for (const credential of [NO_HEADERS, agent]) {
      for (const method of ["GET", "POST"]) expect(await answer(path, { Host, ...credential }, method), `${method} ${path}`).toEqual([401, refused("invalid_credential")]);
      // Sign-in's own boundary comes before that.
      expect(await answer(path, { Host: "other.test", ...credential }), path).toEqual([421, refused("invalid_authority")]);
      expect(await answer(path, { Host, Origin: "https://attacker.invalid", ...credential }), path).toEqual([403, refused("origin_forbidden")]);
      expect(await answer(`${path}?a=1`, { Host, ...credential }), path).toEqual([400, refused("invalid_request")]);
    }
    unavailable = true;
    for (const path of claimed) expect(await answer(path, { Host }), path).toEqual([503, refused("database_unavailable")]);
    // Without the word sign-in never looks at the request: not at its host and not at the database.
    for (const path of [...UNKNOWN, "/api/projects", "/api/knowledge"]) for (const credential of [NO_HEADERS, agent]) for (const host of [Host, "other.test"]) {
      expect(await answer(path, { Host: host, ...credential }), path).toEqual([404, NOT_FOUND]);
    }
    signIn.untouched();
    expect(f.written()).toEqual(before);
  });

  it.each(["legacy", "open", "token", "better-auth"] as const)("refuses every unknown path that begins with /api/auth in %s mode", async mode => {
    const f = await sessionFixture(mode), before = f.written();
    for (const path of ["/api/authx", "/api/auth", "/api/auth/", "/api/auth/unknown"]) for (const method of ["GET", "POST"]) for (const headers of [NO_HEADERS, { Authorization: `Bearer ${f.agentToken}` }]) {
      expect(await raw(f.base, path, { method, headers }), `${method} ${path}`).toEqual({ status: 401, body: JSON.stringify({ code: "invalid_credential" }) });
    }
    // Sign-in is not mounted here, so the word further on in a path means nothing.
    expect(await raw(f.base, "/api/unauthorized")).toEqual({ status: 404, body: NOT_FOUND });
    expect(f.written()).toEqual(before);
  });

  it("authorizes the configured HTTPS origin without trusting Host or forwarding headers", async () => {
    const { session, installationToken } = await sessionFixture("token", "https://switcher.example.test");
    const send = (headers: Record<string, string>) => session({ "X-Worktree-Control-Token": installationToken, ...headers });
    expect(await send({
      Origin: "https://switcher.example.test",
      Host: "forged.example.test",
      "Forwarded": "host=forged.example.test;proto=https",
      "X-Forwarded-Host": "forged.example.test",
      "X-Forwarded-Proto": "https",
    })).toEqual([200, "installation"]);
    expect(await send({
      Origin: "https://attacker.invalid",
      Host: "switcher.example.test",
      "X-Forwarded-Host": "switcher.example.test",
      "X-Forwarded-Proto": "https",
    })).toEqual([403, "origin_forbidden"]);
    expect(await send({ Origin: "null" })).toEqual([403, "origin_forbidden"]);
  });
});
