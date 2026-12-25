// test-tier: heavy (network listeners, durable SQLite stores)
import { existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runSystemCommand } from "@/cli/system-commands";
import { listenAdminSocket } from "@/server/admin-socket";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { systemPorts, type SystemOptions } from "@/server/bootstrap/system";
import { acquireControllerLock } from "@/server/controller-lock";
import { DirectoryBrowser } from "@/server/directory-browser";
import { ProjectLaunchCommandResolver } from "@/server/launch-command";
import { nullLogWriter } from "@/server/log-writer";
import { GodotWebService } from "@/server/modules/godot-web";
import { ProjectLifecycle } from "@/server/modules/lifecycle";
import type { RuntimeStatusSummary } from "@/server/process-manager";
import { SESSION_COOKIE } from "@/server/transports/authentication-http-boundary";
import { createOperationsHttp, type OperationsHttpRuntime } from "@/server/transports/operations-http";
import { createOperationsMcp } from "@/server/transports/operations-mcp";
import { CAPACITY_RESOURCE_URI } from "@/server/transports/operations-mcp-resources";
import { SYSTEM_TOOLS } from "@/server/transports/system-expectations-fixture";
import { WorktreeStorageManager } from "@/server/worktree-storage";
import type { RuntimeSnapshot } from "@/shared/contracts";
import { parseGodotWebConfig, type WebExportStatus } from "@/shared/contracts/godot-web";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { systemMutationIds, type SystemOperationId } from "@/shared/contracts/system-operations";
import type { VerifiedProviderSession } from "../authentication";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture, type Mode } from "./knowledge-writes-fixture";

/**
 * The twelve system operations (D3-8a) as a caller sees them: the API listener
 * (bearer and provider cookie), `/mcp/operations`, the CLI over the real admin
 * socket and the worker listener, through the real composition, store,
 * retention, lifecycle, storage manager, cache cleaner and directory browser.
 * Git, the managed processes, the disk scan and a running Godot Web preview
 * are doubles.
 *
 * Covered elsewhere: every decision and commit point (`system.test.ts`), the
 * ports' own guards (`bootstrap/system.test.ts`) and the retired HTTP routes
 * and legacy tools (`http-server.test.ts`, `mcp-http-server.test.ts`).
 */
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account) => { database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account); },
};
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.restoreAllMocks();
});

const ORIGIN = "https://controller.test";
/** One registration in each of the fixture's two projects. */
const ALPHA = "11111111-1111-4111-8111-111111111111", BETA = "22222222-2222-4222-8222-222222222222";
const LOGS = ["log line one", "log line two", "log line three"];
const FAILURE_TEXT = "export failure text";
const CONFIG = parseGodotWebConfig({ exporter: { kind: "command", command: ["node", "export.mjs"], outputDirectory: "out" }, watch: { paths: ["src"] } });
const DIAGNOSTICS = { status: "disabled" as const, mcp: null, statusWaits: { waiters: 0, waiterTimers: 0 } };
const SERVER = { phase: "running" as const, endpoint: "http://127.0.0.1:4318/mcp", transport: "streamable-http" as const, network: "loopback" as const, authentication: "bearer" as const, activeSessions: 1 };
const WRITES: readonly string[] = systemMutationIds;

type Listener = "api" | "worker" | "mcp";
interface Answer { status: number; body: unknown }
interface Credentials { secret?: string; cookie?: string; origin?: string | null; key?: string }
const refusal = (category: string, status: number, reason: string, effect: string | null, retry = "none"): Answer =>
  ({ status, body: { error: answer(category, status, reason, retry, effect) } });
const effectOf = (operation: string) => WRITES.includes(operation) ? "not_started" : null;
const denied = (operation: string) => refusal("forbidden", 403, "permission_denied", effectOf(operation));
const masked = (operation: string) => refusal("not_found", 404, "resource_not_found", effectOf(operation));

async function world(mode: Mode) {
  const f = await knowledgeFixture(mode, { humans: mode === "better-auth", grants }); fixtures.push(f);
  const root = realpathSync(f.root), tree = join(root, "alpha"), other = join(root, "beta"), browse = join(root, "browse"), cache = join(tree, ".next");
  for (const directory of [join(cache, "cache"), join(tree, "src"), other, join(browse, "one"), join(browse, "two")]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(tree, "package.json"), JSON.stringify({ dependencies: { next: "16.0.0" } }));
  writeFileSync(join(tree, "project.godot"), "config_version=5\n");
  writeFileSync(join(tree, "export.mjs"), "");
  for (const name of ["site.pem", "notes.txt"]) writeFileSync(join(browse, name), "");
  const { store } = f;
  await f.admitted(() => {
    for (const [projectId, id, name, path, port] of [["project-a", ALPHA, "alpha", tree, 4100], ["project-b", BETA, "beta", other, 4101]] as const) {
      store.projectCreationWriter().attach(projectId, { id, name, repositoryPath: path, selectedWorktreePath: path, port,
        launchPreset: "node", godotWeb: null, executable: "node", args: ["server.js"] }, "fixture", iso(NOW));
    }
  });

  const running = new Map<string, string>();
  const statusSummary = (id: string): RuntimeStatusSummary => running.has(id)
    ? { phase: "running", worktreePath: running.get(id)!, startedAt: iso(NOW), failureCode: null, ownsProcess: true }
    : { phase: "stopped", worktreePath: null, startedAt: null, failureCode: null, ownsProcess: false };
  const processes = {
    statusSummary,
    snapshot: (id: string) => ({ ...statusSummary(id), pid: null, error: null, failure: null, logs: output(), resources: {} }) as unknown as RuntimeSnapshot,
  };
  const output = vi.fn(() => LOGS);
  const lifecycle = new ProjectLifecycle(store, processes);
  const scan = vi.fn(async (worktreePath: string) => ({ worktreePath, totalBytes: 100, nextBytes: 40, nextCacheBytes: 30, nodeModulesBytes: 20, topDirectories: [] }));
  const storage = new WorktreeStorageManager(store, lifecycle, { scan });
  cleanups.push(() => storage.close());
  const holder: { service?: GodotWebService } = {};
  const godotWeb = holder.service = new GodotWebService({
    storeRoot: join(root, "exports"), store, git: {} as never, processes, jobs: {} as never, lifecycle, logs: nullLogWriter, notify: () => undefined,
    commands: new ProjectLaunchCommandResolver({ executable: "node", args: ["preview.js"], publicDirectory: id => holder.service!.publicDirectory(id) }),
  });
  const rebuild = vi.spyOn(godotWeb, "rebuild").mockReturnValue("requested");
  /** Alpha runs a Godot Web preview whose last export failed. */
  const preview = async () => {
    await f.admitted(() => store.setProjectGodotWeb(ALPHA, { launchPreset: "godot-web", godotWeb: CONFIG, executable: "node", args: ["preview.js"] }, "fixture"));
    running.set(ALPHA, tree);
    const status: WebExportStatus = {
      state: "failed", watcher: "watching", worktreePath: tree, current: null, currentStale: false, activeRunId: null, pendingRebuild: false,
      lastRunId: null, lastChangeAt: null, lastFailure: { code: "export_failed", message: FAILURE_TEXT, runId: null, at: iso(NOW) },
    };
    vi.spyOn(godotWeb, "status").mockReturnValue(status);
    vi.spyOn(godotWeb, "previewWorktree").mockReturnValue(tree);
    vi.spyOn(godotWeb, "acceptsRebuild").mockReturnValue(true);
  };
  const git = { listTrees: vi.fn(async (path: string) => [{ path, prunable: false }]) };
  const diagnostics = vi.fn(async () => DIAGNOSTICS);
  const system = systemPorts(store, {
    lifecycle, git: git as unknown as SystemOptions["git"], processes, storage, godotWeb, directories: new DirectoryBrowser(browse),
    logs: f.logs, changed: () => undefined, now: () => f.clock.now, mcp: { diagnostics, listen: "127.0.0.1:4317", server: () => SERVER },
  });

  const composed = buildOperationsRuntime({ ...f.runtimeOptions(), system });
  if (!composed.supported) throw new Error("expected a supported mode");
  const sessions = new Map<string, VerifiedProviderSession>();
  const runtime: OperationsHttpRuntime = {
    ...composed,
    resolveSession: headers => {
      const session = sessions.get((headers.get("cookie") ?? "").slice(`${SESSION_COOKIE}=`.length));
      return { result: Promise.resolve(session ? { session } : null), settled: Promise.resolve() } as unknown as ReturnType<typeof composed.resolveSession>;
    },
  };
  const servers = {} as Record<Listener, HttpServer>;
  for (const listener of ["api", "worker", "mcp"] as const) {
    const adapter = listener === "mcp" ? createOperationsMcp({ runtime })
      : createOperationsHttp({ runtime, listener, ...(listener === "api" ? { cookieBoundary: { origin: ORIGIN, cookieBytes: 8192 } } : {}) });
    const server = servers[listener] = createServer((request: IncomingMessage, response: ServerResponse) => { void adapter.handle(request, response); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  }

  const send = (listener: Listener, path: string, body: unknown, { secret, cookie, origin, key }: Credentials, headers: Record<string, string> = {}) =>
    new Promise<Answer>((resolve, reject) => {
      const call = httpRequest({ host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port, path, method: "POST", headers: {
        "Content-Type": "application/json", ...headers,
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
        ...(cookie ? { Host: "controller.test", Cookie: `${SESSION_COOKIE}=${cookie}`, ...(origin === null ? {} : { Origin: origin ?? ORIGIN }) } : {}),
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") }); } catch (cause) { reject(cause); }
        });
      });
      call.on("error", reject); call.end(JSON.stringify(body));
    });
  const rpc = (method: string, params: object, credentials: Credentials = {}) =>
    send("mcp", "/mcp/operations", { jsonrpc: "2.0", id: 9, method, params }, credentials, { Accept: "application/json, text/event-stream" });
  /** One operation on a listener; a tool reply is mapped to the status and body the API gives for the same outcome. */
  const call = async (listener: Listener, operation: string, input: object, credentials: Credentials = {}): Promise<Answer> => {
    if (listener !== "mcp") return send(listener, `/api/operations/${operation}`, input, credentials);
    const { key, ...caller } = credentials;
    const reply = await rpc("tools/call", { name: operation.replace(".", "_"), arguments: { ...input, ...(key === undefined ? {} : { idempotencyKey: key }) } }, caller);
    if (reply.status !== 200) return reply;
    const { error, result } = reply.body as { error?: { data: PublicOperationError }; result?: { isError?: boolean; structuredContent: { error?: PublicOperationError } } };
    if (error) return { status: error.data.status, body: { error: error.data } };
    return { status: result!.isError ? result!.structuredContent.error!.status : 200, body: result!.structuredContent };
  };

  const agent = async (id: string, role?: "reader" | "operator") => {
    await f.agent(id, role ? [[role, "project-a"]] : []);
    return { secret: f.agents.get(id)! };
  };
  /** A human with an installation admin grant behind a provider cookie. */
  const admin = async () => {
    const { session } = await f.human("ada");
    await f.admitted(() => { f.database.prepare("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES('ada','admin','installation',NULL,?)").run(iso(NOW)); });
    sessions.set("c-ada", session);
    return { cookie: "c-ada" };
  };
  /** A valid input of each operation, on Alpha where it names a registration. */
  const inputs: Record<SystemOperationId, Record<string, unknown>> = {
    "storage.read": { registrationId: ALPHA },
    "storage.refresh": { registrationId: ALPHA, worktreePath: tree },
    "storage.cache_delete": { registrationId: ALPHA, worktreePath: tree, cache: "next" },
    "capacity.read": {}, "capacity.detail_read": {}, "capacity.set": { enabled: true, limit: 3 },
    "runtime_logs.read": { registrationId: ALPHA, limit: 2 },
    "diagnostics.mcp": {}, "directory.browse": {},
    "godot_web.configure": { registrationId: ALPHA, config: null },
    "godot_web.status": { registrationId: ALPHA }, "godot_web.rebuild": { registrationId: ALPHA },
  };
  const operations = Object.keys(inputs) as SystemOperationId[];
  /** What a refused write must leave as it was. */
  const state = () => f.admitted(() => ({
    capacity: store.getServerCapacitySettings(), launchPreset: store.getProject(ALPHA)?.launchPreset, config: store.getProject(ALPHA)?.godotWeb,
    cache: existsSync(cache), scans: scan.mock.calls.length, rebuilds: rebuild.mock.calls.length, diagnostics: diagnostics.mock.calls.length,
  }));
  const measured = () => expect.poll(async () => (await f.admitted(() => storage.snapshots(ALPHA, [tree])))[0].status).toBe("available");
  return { f, store, tree, other, browse, cache, running, output, preview, scan, rebuild, call, rpc, agent, admin, inputs, operations, state, measured, runtime };
}

describe("system operations on the mounted transports (D3-8a)", () => {
  it("lists each tool once, with a key on the four retained writes only and a destructive hint on the cache deletion only", async () => {
    const w = await world("open");
    const { tools } = ((await w.rpc("tools/list", {})).body as { result: { tools: Array<{ name: string; annotations?: object; inputSchema: { additionalProperties: boolean; properties: object } }> } }).result;
    const listed = tools.filter(tool => SYSTEM_TOOLS.includes(tool.name));
    expect(listed.map(tool => tool.name)).toEqual(SYSTEM_TOOLS);
    expect(listed.filter(tool => "idempotencyKey" in tool.inputSchema.properties).map(tool => tool.name))
      .toEqual(["godot_web_configure", "godot_web_rebuild", "storage_cache_delete", "storage_refresh"]);
    expect(listed.every(tool => tool.inputSchema.additionalProperties === false)).toBe(true);
    expect(listed.filter(tool => tool.annotations).map(tool => [tool.name, tool.annotations])).toEqual([["storage_cache_delete", { destructiveHint: true }]]);
    // The names that left the legacy listener have no alias here.
    for (const name of ["get_runtime_logs", "get_project_storage", "get_server_capacity", "configure_godot_web", "get_web_export_status", "rebuild_web_export"]) {
      const { body } = await w.rpc("tools/call", { name, arguments: { projectId: ALPHA } });
      const { error, result } = body as { error?: object; result?: { isError?: boolean } };
      expect(error ?? result?.isError, name).toBeTruthy();
    }
  });

  it("better-auth: decides each operation by role, alike on the API and MCP, and a refusal changes nothing", async () => {
    const w = await world("better-auth");
    await w.preview();
    const reads: readonly string[] = ["storage.read", "capacity.read", "runtime_logs.read", "godot_web.status"];
    const allowed: Record<string, readonly string[]> = { stranger: [], reader: reads, operator: [...reads, "godot_web.rebuild"] };
    const callers = { stranger: await w.agent("stranger"), reader: await w.agent("reader", "reader"), operator: await w.agent("runner", "operator") };
    const before = await w.state();
    for (const listener of ["api", "mcp"] as const) {
      for (const operation of w.operations) {
        expect(await w.call(listener, operation, w.inputs[operation]), `${listener} ${operation}`)
          .toEqual(refusal("unauthenticated", 401, "credential_required", null, "reauthenticate"));
        for (const [name, caller] of Object.entries(callers)) {
          const reply = await w.call(listener, operation, w.inputs[operation], caller), label = `${listener} ${name} ${operation}`;
          if (allowed[name].includes(operation)) expect(reply.status, label).toBe(200);
          // An account without a role on the project learns nothing about the registration.
          else expect(reply, label).toEqual(name === "stranger" && "registrationId" in w.inputs[operation] ? masked(operation) : denied(operation));
        }
        if (!("registrationId" in w.inputs[operation])) continue;
        // A role on one project: a registration of the other project and a missing one answer the same.
        for (const registrationId of [BETA, "33333333-3333-4333-8333-333333333333"]) {
          expect(await w.call(listener, operation, { ...w.inputs[operation], registrationId }, callers.operator), `${listener} ${operation} ${registrationId}`).toEqual(masked(operation));
        }
      }
    }
    expect(await w.state()).toEqual({ ...before, rebuilds: before.rebuilds + 2 });
  }, 30_000);

  it("better-auth: names the slot holders the caller manages, counts all of them, and serves the capacity resource as the same read", async () => {
    const w = await world("better-auth");
    w.running.set(ALPHA, w.tree); w.running.set(BETA, w.other);
    await w.f.admitted(() => w.store.setServerCapacitySettings({ enabled: true, limit: 3 }));
    const settings = { enabled: true, limit: 3, used: 2, available: 1 };
    const alpha = { registrationId: ALPHA, registrationName: "alpha", phase: "running" }, beta = { registrationId: BETA, registrationName: "beta", phase: "running" };
    const reader = await w.agent("reader", "reader"), operator = await w.agent("runner", "operator"), admin = await w.admin();
    for (const listener of ["api", "mcp"] as const) {
      expect(await w.call(listener, "capacity.read", {}, reader)).toEqual({ status: 200, body: { ...settings, holders: [] } });
      expect(await w.call(listener, "capacity.read", {}, operator)).toEqual({ status: 200, body: { ...settings, holders: [alpha] } });
    }
    const detail = (await w.call("api", "capacity.detail_read", {}, admin)).body as { holders: Array<{ registrationName: string }> };
    expect(detail).toMatchObject({ ...settings, holdersTruncated: false });
    expect(detail.holders.sort((a, b) => a.registrationName < b.registrationName ? -1 : 1)).toEqual([alpha, beta]);
    const resource = (await w.rpc("resources/read", { uri: CAPACITY_RESOURCE_URI }, operator)).body as { result: { contents: Array<{ text: string }> } };
    expect(JSON.parse(resource.result.contents[0].text)).toEqual({ ...settings, holders: [alpha] });
  });

  it("answers bounded logs and the Godot Web status, alike on the API and MCP", async () => {
    const w = await world("better-auth");
    await w.preview();
    const reader = await w.agent("reader", "reader");
    for (const listener of ["api", "mcp"] as const) {
      expect(await w.call(listener, "runtime_logs.read", w.inputs["runtime_logs.read"], reader), listener)
        .toMatchObject({ status: 200, body: { registrationId: ALPHA, lines: LOGS.slice(1), truncated: true } });
      expect(await w.call(listener, "godot_web.status", { registrationId: ALPHA }, reader), listener).toEqual({ status: 200, body: {
        registrationId: ALPHA, configured: true, config: CONFIG,
        export: { state: "failed", watcher: "watching", worktreePath: w.tree, current: null, currentStale: false, activeRunId: null, pendingRebuild: false,
          lastRunId: null, lastChangeAt: null, lastFailure: { code: "export_failed", message: FAILURE_TEXT, runId: null, at: iso(NOW) } },
      } });
    }
  });

  it("answers one snapshot of a server that keeps printing, over the API and MCP", async () => {
    const w = await world("better-auth"), reader = await w.agent("reader", "reader");
    let printed = 0;
    w.output.mockImplementation(() => [...LOGS, `request ${++printed}`]);
    for (const [index, listener] of (["api", "mcp"] as const).entries()) {
      expect(await w.call(listener, "runtime_logs.read", w.inputs["runtime_logs.read"], reader), listener)
        .toMatchObject({ status: 200, body: { lines: [LOGS[2], `request ${index + 1}`], truncated: true } });
    }
  });

  it("better-auth: an admin runs all writes over the cookie API, and a repeated key returns the first answer without a second effect", async () => {
    const w = await world("better-auth"), admin = await w.admin();
    const once = async (operation: SystemOperationId, input: object, expected: object) => {
      const first = await w.call("api", operation, input, { ...admin, key: `k-${operation}` });
      expect(first, operation).toEqual({ status: 200, body: expected });
      return () => w.call("api", operation, input, { ...admin, key: `k-${operation}` }).then(reply => expect(reply, operation).toEqual(first));
    };
    expect(await w.call("api", "capacity.set", { enabled: true, limit: 3 }, admin)).toEqual({ status: 200, body: { enabled: true, limit: 3, used: 0, available: 3 } });
    expect(await w.call("api", "capacity.set", { enabled: true, limit: 4 }, { ...admin, key: "k-capacity" }))
      .toMatchObject({ status: 400, body: { error: { reason: "idempotency_not_supported" } } });
    expect((await w.state()).capacity).toEqual({ enabled: true, limit: 3 });

    expect((await w.call("api", "storage.read", { registrationId: ALPHA }, admin)).body).toMatchObject({ snapshots: [{ worktreePath: w.tree, status: "unmeasured" }] });
    expect(w.scan).not.toHaveBeenCalled();
    const refreshAgain = await once("storage.refresh", w.inputs["storage.refresh"], { registrationId: ALPHA, worktreePath: w.tree, outcome: "queued" });
    await w.measured();
    await refreshAgain();
    expect(w.scan).toHaveBeenCalledTimes(1);
    expect((await w.call("api", "storage.read", { registrationId: ALPHA }, admin)).body)
      .toMatchObject({ snapshots: [{ status: "available", totalBytes: 100, scanFailed: false }], detail: { worktreePath: w.tree, history: [{ totalBytes: 100 }] } });

    const deleteAgain = await once("storage.cache_delete", w.inputs["storage.cache_delete"], { registrationId: ALPHA, worktreePath: w.tree, cache: "next", removed: true });
    expect(existsSync(w.cache)).toBe(false);
    // A build writes a new cache; the retry of the finished deletion must not take it.
    mkdirSync(w.cache);
    await deleteAgain();
    expect(existsSync(w.cache)).toBe(true);

    const configureAgain = await once("godot_web.configure", { registrationId: ALPHA, config: CONFIG }, { registrationId: ALPHA, configured: true });
    expect((await w.call("api", "godot_web.status", { registrationId: ALPHA }, admin)).body).toEqual({ registrationId: ALPHA, configured: true, export: null, config: CONFIG });
    expect((await w.call("api", "godot_web.configure", { registrationId: ALPHA, config: null }, { ...admin, key: "k-remove" })).body).toEqual({ registrationId: ALPHA, configured: false });
    await configureAgain();
    expect(await w.state()).toMatchObject({ launchPreset: "none", config: null });

    expect((await w.call("api", "directory.browse", {}, admin)).body).toEqual({ root: w.browse, current: w.browse, parent: null,
      directories: ["one", "two"].map(name => ({ name, path: join(w.browse, name) })), files: [], truncated: false });
    expect((await w.call("api", "directory.browse", { files: "certificates" }, admin)).body).toMatchObject({ files: [{ name: "site.pem", path: join(w.browse, "site.pem") }] });
    expect(await w.call("api", "directory.browse", { path: w.tree }, admin)).toEqual(refusal("forbidden", 403, "directory_not_allowed", null));
    expect((await w.call("api", "diagnostics.mcp", {}, admin)).body).toEqual({ server: SERVER, listen: "127.0.0.1:4317", ...DIAGNOSTICS });
  }, 30_000);

  it("better-auth: a provider cookie writes from the controller's own origin only and never on MCP", async () => {
    const w = await world("better-auth"), admin = await w.admin(), before = await w.state();
    for (const operation of systemMutationIds) {
      for (const origin of [null, "https://foreign.example"]) {
        expect(await w.call("api", operation, w.inputs[operation], { ...admin, origin }), `${operation} ${origin}`)
          .toMatchObject({ status: 403, body: { error: { reason: "origin_forbidden" } } });
      }
      expect(await w.call("mcp", operation, w.inputs[operation], { ...admin, origin: null }), operation).toMatchObject({ status: 401, body: { error: { reason: "provider_cookie_not_supported" } } });
    }
    expect(await w.state()).toEqual(before);
  });

  it("open: a key replays between MCP and the API and conflicts on another request; the worker listener serves none of the twelve", async () => {
    const w = await world("open");
    await w.preview();
    const first = await w.call("mcp", "godot_web.rebuild", { registrationId: ALPHA }, { key: "k-rebuild" });
    expect(first).toEqual({ status: 200, body: { registrationId: ALPHA, outcome: "requested" } });
    expect(await w.call("api", "godot_web.rebuild", { registrationId: ALPHA }, { key: "k-rebuild" })).toEqual(first);
    expect(await w.call("api", "godot_web.rebuild", { registrationId: BETA }, { key: "k-rebuild" })).toEqual(refusal("conflict", 409, "idempotency_conflict", "not_started"));
    expect(w.rebuild).toHaveBeenCalledTimes(1);
    const before = await w.state();
    for (const operation of w.operations) {
      expect(await w.call("worker", operation, w.inputs[operation]), operation).toEqual(refusal("not_found", 404, "operation_not_found", null));
    }
    // A misspelled name is no operation either.
    expect(await w.call("api", "storage.delete", {})).toMatchObject({ status: 404 });
    expect(await w.state()).toEqual(before);
  });

  it("open: the CLI reads what the API reads, replays a keyed write and reports a refusal, over the admin socket", async () => {
    const w = await world("open");
    await w.preview();
    const lock = acquireControllerLock(w.f.paths.controllerLockPath); cleanups.push(() => lock.release());
    const socket = await listenAdminSocket(w.f.paths.adminSocketPath, vi.fn(), w.runtime); cleanups.push(() => socket.close());
    const cli = async (operation: SystemOperationId, ...flags: string[]) => {
      const lines: string[] = [];
      await runSystemCommand([operation, "--input-stdin", ...flags, "--data-dir", w.f.paths.dataDirectory, "--state-dir", w.f.paths.stateDirectory],
        { write: line => { lines.push(line); }, reportError: line => { throw new Error(line); } }, (async function* () { yield JSON.stringify(w.inputs[operation]); })());
      return JSON.parse(lines.join("\n")) as unknown;
    };
    for (const operation of w.operations.filter(id => !WRITES.includes(id) && id !== "runtime_logs.read")) {
      expect(await cli(operation), operation).toEqual((await w.call("api", operation, w.inputs[operation])).body);
    }
    expect(await cli("runtime_logs.read")).toMatchObject({ lines: LOGS.slice(1), truncated: true });
    expect(await cli("capacity.set")).toEqual({ enabled: true, limit: 3, used: 1, available: 2 });
    const refreshed = await cli("storage.refresh", "--idempotency-key", "cli-1");
    expect(refreshed).toEqual({ registrationId: ALPHA, worktreePath: w.tree, outcome: "queued" });
    await w.measured();
    expect(await cli("storage.refresh", "--idempotency-key", "cli-1")).toEqual(refreshed);
    expect(w.scan).toHaveBeenCalledTimes(1);
    // The preview still runs in the worktree.
    await expect(cli("storage.cache_delete")).rejects.toMatchObject({ error: { category: "conflict", reason: "server_active", effect: "not_started" } });
    expect(existsSync(w.cache)).toBe(true);
  });
});
