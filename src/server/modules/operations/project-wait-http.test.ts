// test-tier: heavy (network listeners, strict SQLite admission)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, request as httpRequest, type ClientRequest, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { SqliteStateStore } from "@/server/sqlite-store";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { resolveAppPaths } from "@/server/paths";
import { createOperationsHttp } from "@/server/transports/operations-http";
import { STATUS_WAIT_CLOSED, StatusWaitPool } from "../status";
import { hash, iso, NOW, token } from "./adapters/credential-verifier-fixture";
import { MAX_PROJECT_REGISTRATIONS } from "./project-reads";
import { PROJECT_WAIT_MAX_WAITERS } from "./project-wait";
import { addRegistration, storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D3-3c: `project.wait` released over real HTTP on the API, unix and worker
 * listeners, through the production composition (`buildOperationsRuntime`)
 * with strict SQLite admission, real grants and resolver, and the real shared
 * `StatusWaitPool`. It complements `operations-http-wait.test.ts` (adapter
 * over a stubbed runner) and `project-wait.test.ts` /
 * `runner.wait-release.test.ts` (runner over in-memory ports and a pool
 * double): here every observation reads the real catalog, every decision the
 * real grants, and the slots are the controller's one pool shared with legacy
 * run waits.
 *
 * Readiness is deterministic. The pool's `openProject` is instrumented: a wait
 * is parked once its source has been asked for a second read (the first
 * resolves at once). Only `setTimeout` and `setInterval` are faked, so the
 * pool's one-second sampling tick and the runner's wait timeout fire exactly
 * when a test advances the clock; sockets, `setImmediate` and the request
 * timer's `performance` clock stay real, so no request budget can expire
 * here. The unix listener is reached over TCP with the listener identity
 * `unix`, as the CLI's socket client presents it: the local operator.
 */
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const clean of cleanups.splice(0).reverse()) await clean();
  vi.restoreAllMocks();
});

type Listener = "api" | "unix" | "worker";
interface Received { status: number | null; text: string; complete: boolean }
interface Sent { tag: string; call: ClientRequest; reply: Promise<Received>; settled(): boolean }
interface Summary { registrationId: string; name: string; port: number }
interface StatusPage { projectId: string; compact: true; writable: boolean; registrationsTruncated: boolean; registrations: Summary[] }
interface WaitBody { projectId: string; epoch: string; cursor: string; retryAfterMs: number; changed: boolean; status?: StatusPage }

const CURSOR = /^[A-Za-z0-9_-]{43}$/;
const LONG = 20_000;
const refusal = (category: string, status: number, reason: string, retry = "none") => ({ error: { category, status, reason, retry, effect: null } });
const notFound = refusal("not_found", 404, "resource_not_found");
const tooMany = refusal("busy", 503, "too_many_waiters", "retry");
const waitUnavailable = refusal("unavailable", 503, "wait_unavailable", "retry");
const cancelled = refusal("unavailable", 503, "request_cancelled", "retry");
let ports = 0;
let tags = 0;

/** Real event-loop turns (never faked here) until `predicate` holds. */
async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 20_000 && !predicate(); turn++) await new Promise<void>(resolve => { setImmediate(resolve); });
  expect(predicate()).toBe(true);
}

async function fixture(setup: { agents?: number; extra?: number } = {}) {
  const root = mkdtempSync(join(tmpdir(), "project-wait-http-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict" });
  cleanups.push(() => store.close());
  const admission = store.admission;
  vi.spyOn(store, "admission", "get").mockReturnValue(admission);
  const db = ownedFixtureDatabase(store), installation = token("wsi");
  const agents = Array.from({ length: setup.agents ?? 1 }, () => token("wts"));
  const ids = await admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: "better-auth", token: { id: installation.slice(4, 40), prefix: installation.slice(0, 40), verifierHash: hash(installation), createdAt: iso(NOW) } }, "fixture", "fixture");
    agents.forEach((secret, index) => {
      store.savePrincipal({ id: `agent-${index}`, kind: "agent", status: "active" }, "fixture");
      storedCredentials(store).saveCredential({ id: secret.slice(4, 40), principalId: `agent-${index}`, kind: "agent_token", label: "fixture", tokenPrefix: secret.slice(0, 40), verifierHash: hash(secret), status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    });
    for (const id of ["project-a", "project-b", "project-empty"]) store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW) }, "fixture");
    const register = (name: string, parent: string) => {
      const id = addRegistration(store, { name, repositoryPath: `/repo/${name}`, port: 7600 + ports++, executable: "node", args: ["server.js"] }).id;
      db.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
      db.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
      return id;
    };
    const a = [register("alpha", "project-a")];
    for (let index = 0; index < (setup.extra ?? 0); index++) a.push(register(`alpha-${String(index).padStart(2, "0")}`, "project-a"));
    return { a, b: [register("beta", "project-b")] };
  });

  // The real pool, instrumented: every open (refusals too) and every read of each opened source.
  const pool = new StatusWaitPool();
  const opens: string[] = [];
  const refusedOpens: string[] = [];
  const sources: { projectId: string; reads: number }[] = [];
  const openProject = pool.openProject.bind(pool);
  pool.openProject = (projectId: string, sessionKey: string) => {
    opens.push(projectId);
    const opened = openProject(projectId, sessionKey);
    if (typeof opened === "string") { refusedOpens.push(opened); return opened; }
    const entry = { projectId, reads: 0 };
    sources.push(entry);
    const next = opened.next.bind(opened);
    opened.next = () => { entry.reads++; return next(); };
    return opened;
  };
  cleanups.push(() => pool.close());

  const logs = { controller: vi.fn() };
  const placement = { statusSummary: vi.fn(() => ({ phase: "stopped", worktreePath: null, startedAt: null })) };
  const git = { listTrees: vi.fn(async (path: string): Promise<readonly unknown[]> => [{ path }]), worktreeDirty: vi.fn(async () => false) };
  const eligibility = createControllerOperationEligibility({ maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined });
  const built = buildOperationsRuntime({ store, activeMode: "better-auth", now: Date.now, logs, provider: null, eligibility,
    projectReads: { placement, git, waitPool: pool },
    requestBudget: new AuthenticationRequestBudget(16, 4), listeners: { api: () => true, unix: () => true, worker: () => true, mcp: () => true } });
  if (!built.supported) throw new Error("unsupported");

  // Per request: each writeHead with the real gate's admitted count, and the adapter's handling promise.
  const written = new Map<string, { status: number; admitted: number }[]>();
  const handled = new Map<string, Promise<void>>();
  const servers = {} as Record<Listener, HttpServer>;
  const adapters = {} as Record<Listener, ReturnType<typeof createOperationsHttp>>;
  for (const listener of ["api", "unix", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime: built, listener });
    const server = createServer((request, response) => {
      const tag = String(request.headers["x-wait-test"] ?? "");
      const heads: { status: number; admitted: number }[] = [];
      written.set(tag, heads);
      const head = response.writeHead.bind(response) as (...args: unknown[]) => ServerResponse;
      response.writeHead = ((...args: unknown[]) => {
        heads.push({ status: args[0] as number, admitted: store.admissionSnapshot().coreActive });
        return head(...args);
      }) as ServerResponse["writeHead"];
      handled.set(tag, adapter.handle(request, response));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    servers[listener] = server;
    adapters[listener] = adapter;
  }

  /** One request: the API presents agent `agent`'s bearer token; unix and worker present nothing. */
  const send = (listener: Listener, operation: string, input: unknown, agent = 0): Sent => {
    const tag = `request-${++tags}`;
    let settled = false;
    let call!: ClientRequest;
    const reply = new Promise<Received>(resolve => {
      const settle = (value: Received) => { if (!settled) { settled = true; resolve(value); } };
      call = httpRequest({ host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port, path: `/api/operations/${operation}`, method: "POST", agent: false,
        headers: { "Content-Type": "application/json", "X-Wait-Test": tag, ...(listener === "api" ? { Authorization: `Bearer ${agents[agent]}` } : {}) } }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk));
        response.on("error", () => undefined);
        response.on("close", () => settle({ status: response.statusCode ?? null, text: Buffer.concat(chunks).toString("utf8"), complete: response.complete }));
      });
      call.on("error", () => settle({ status: null, text: "", complete: false }));
      call.end(JSON.stringify(input));
    });
    return { tag, call, reply, settled: () => settled };
  };
  /** A completed JSON response, or a failure naming what arrived instead. */
  const json = async (pending: Promise<Received>) => {
    const received = await pending;
    if (!received.complete || received.status === null) throw new Error(`incomplete response: ${JSON.stringify(received)}`);
    return { status: received.status, body: JSON.parse(received.text) as unknown };
  };
  const post = (listener: Listener, operation: string, input: unknown, agent = 0) => json(send(listener, operation, input, agent).reply);
  /** Sends a wait and returns once its source waits for the pool's next tick. */
  const park = async (listener: Listener, input: Record<string, unknown>, agent = 0) => {
    const index = sources.length;
    const sent = send(listener, "project.wait", input, agent);
    await until(() => sources[index]?.reads === 2 || sent.settled());
    expect(sent.settled(), `parked ${JSON.stringify(input)}`).toBe(false);
    return { ...sent, source: sources[index]! };
  };
  /** A fresh cursor for this caller: a never-issued cursor answers at once. */
  const seed = async (listener: Listener, projectId: string, agent = 0) => {
    const reply = await post(listener, "project.wait", { projectId, cursor: "unobserved" }, agent);
    expect(reply.status).toBe(200);
    const body = reply.body as WaitBody;
    expect(body).toMatchObject({ projectId, changed: true, cursor: expect.stringMatching(CURSOR) });
    return body;
  };
  const sql = (text: string, ...values: unknown[]) => admission.run(() => { db.prepare(text).run(...values); });
  const grant = (agent: number, role: string, projectId: string) =>
    sql("INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)", `agent-${agent}`, role, projectId, iso(NOW));
  const revoke = (agent: number) => sql("DELETE FROM account_grants WHERE account_id=?", `agent-${agent}`);
  /** The adapter finished handling the tagged request: its release returned. */
  const finished = async (tag: string) => { await until(() => handled.has(tag)); await handled.get(tag); };

  // Fake only the timers; every server above already listens.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"] });
  return { store, ids, pool, opens, refusedOpens, sources, logs, adapters, written, send, json, post, park, seed, sql, grant, revoke, finished };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Parked = Awaited<ReturnType<Fixture["park"]>>;

/** One pool sampling period: every parked project wait wakes once. */
const tick = () => { vi.advanceTimersByTime(1_000); };

describe("project.wait over real HTTP and SQLite (D3-3c)", () => {
  it("seeds a never-issued cursor with the first compact page, times out unchanged despite another project's change, and keeps cursors per caller", async () => {
    const f = await fixture();
    await f.grant(0, "reader", "project-a");
    const seed = await f.seed("api", "project-a");
    expect(Object.keys(seed).sort()).toEqual(["changed", "cursor", "epoch", "projectId", "retryAfterMs", "status"]);
    expect(seed).toMatchObject({ epoch: f.pool.epoch, retryAfterMs: 1_000 });
    expect(seed.status).toMatchObject({ projectId: "project-a", compact: true, writable: false, registrationsTruncated: false });
    expect(seed.status!.registrations.map(entry => entry.registrationId)).toEqual(f.ids.a);
    // The page is compact project.status for the same caller, read from the same SQLite catalog.
    expect(await f.post("api", "project.status", { projectId: "project-a", compact: true })).toEqual({ status: 200, body: seed.status });
    await until(() => f.pool.diagnostics().waiters === 0);

    const wait = await f.park("api", { projectId: "project-a", cursor: seed.cursor, timeoutMs: 1_500 });
    // Parked: no database admission held, one project slot in the shared pool.
    expect(f.store.admissionSnapshot().coreActive).toBe(0);
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 1, legacyWaiters: 0, projectWaiters: 1, targets: 1 });
    await f.sql("UPDATE projects SET port=7901 WHERE id=?", f.ids.b[0]);
    tick();
    // The wakeup was observed in an admitted phase and withheld; the source waits again.
    await until(() => wait.source.reads === 3);
    expect(wait.settled()).toBe(false);
    vi.advanceTimersByTime(500);
    expect(await f.json(wait.reply)).toEqual({ status: 200, body: { projectId: "project-a", epoch: f.pool.epoch, cursor: seed.cursor, retryAfterMs: 2_000, changed: false } });
    expect(f.written.get(wait.tag)).toEqual([{ status: 200, admitted: 1 }]);
    await until(() => f.pool.diagnostics().waiters === 0);

    // The local operator has another binding: the agent's cursor is a change for it, with full authority.
    const operator = await f.post("unix", "project.wait", { projectId: "project-a", cursor: seed.cursor });
    expect(operator).toMatchObject({ status: 200, body: { projectId: "project-a", epoch: f.pool.epoch, changed: true, status: { writable: true } } });
    expect((operator.body as WaitBody).cursor).not.toBe(seed.cursor);
    expect(f.logs.controller).not.toHaveBeenCalled();
  });

  it("wakes on a change beyond the first 16 registrations, leaves the rest to project.status, and observes an empty project", async () => {
    const f = await fixture({ extra: MAX_PROJECT_REGISTRATIONS });
    await f.grant(0, "reader", "project-a");
    await f.grant(0, "reader", "project-empty");
    const sorted = [...f.ids.a].sort();
    expect(sorted).toHaveLength(MAX_PROJECT_REGISTRATIONS + 1);
    const seed = await f.seed("api", "project-a");
    expect(seed.status!.registrationsTruncated).toBe(true);
    expect(seed.status!.registrations.map(entry => entry.registrationId)).toEqual(sorted.slice(0, MAX_PROJECT_REGISTRATIONS));
    const hidden = sorted[MAX_PROJECT_REGISTRATIONS]!;

    const wait = await f.park("api", { projectId: "project-a", cursor: seed.cursor, timeoutMs: LONG });
    await f.sql("UPDATE projects SET name='renamed' WHERE id=?", hidden);
    tick();
    const woke = await f.json(wait.reply);
    expect(woke).toMatchObject({ status: 200, body: { changed: true, retryAfterMs: 1_000 } });
    const body = woke.body as WaitBody;
    expect(body.cursor).toMatch(CURSOR);
    expect(body.cursor).not.toBe(seed.cursor);
    // The first page did not change; the caller reads the second page itself.
    expect(body.status).toEqual(seed.status);
    expect(f.written.get(wait.tag)).toEqual([{ status: 200, admitted: 1 }]);
    const rest = await f.post("api", "project.status", { projectId: "project-a", compact: true, afterRegistrationId: sorted[MAX_PROJECT_REGISTRATIONS - 1] });
    expect(rest).toMatchObject({ status: 200, body: { registrationsTruncated: false, registrations: [{ registrationId: hidden, name: "renamed" }] } });
    expect((rest.body as StatusPage).registrations).toHaveLength(1);

    const empty = await f.seed("api", "project-empty");
    expect(empty.status).toMatchObject({ projectId: "project-empty", registrations: [], registrationsTruncated: false });
    const quiet = await f.park("api", { projectId: "project-empty", cursor: empty.cursor, timeoutMs: 1 });
    vi.advanceTimersByTime(1);
    expect(await f.json(quiet.reply)).toEqual({ status: 200, body: { projectId: "project-empty", epoch: f.pool.epoch, cursor: empty.cursor, retryAfterMs: 2_000, changed: false } });
    await until(() => f.pool.diagnostics().waiters === 0);
  });

  it("decides a revocation during silence at the timeout, withholding the cursor and every status field, and opens nothing for the next wait", async () => {
    const f = await fixture();
    await f.grant(0, "reader", "project-a");
    const seed = await f.seed("api", "project-a");
    const wait = await f.park("api", { projectId: "project-a", cursor: seed.cursor, timeoutMs: 500 });
    await f.revoke(0);
    vi.advanceTimersByTime(500);
    expect(await f.json(wait.reply)).toEqual({ status: 404, body: notFound });
    expect(f.written.get(wait.tag)).toEqual([{ status: 404, admitted: 1 }]);
    await until(() => f.pool.diagnostics().waiters === 0);
    // A new wait is refused at its opening decision, before the pool is asked for a source.
    const opened = f.opens.length;
    expect(await f.post("api", "project.wait", { projectId: "project-a", cursor: seed.cursor })).toEqual({ status: 404, body: notFound });
    expect(f.opens).toHaveLength(opened);
    expect(f.logs.controller).not.toHaveBeenCalled();
  });

  it("wakes on a role change, then refuses a revocation that arrives with a change at the event", async () => {
    const f = await fixture();
    await f.grant(0, "reader", "project-a");
    const seed = await f.seed("api", "project-a");
    const upgraded = await f.park("api", { projectId: "project-a", cursor: seed.cursor, timeoutMs: LONG });
    await f.grant(0, "operator", "project-a");
    tick();
    const woke = await f.json(upgraded.reply);
    expect(woke).toMatchObject({ status: 200, body: { changed: true, status: { writable: true } } });
    const cursor = (woke.body as WaitBody).cursor;
    expect(cursor).not.toBe(seed.cursor);

    const revoked = await f.park("api", { projectId: "project-a", cursor, timeoutMs: LONG });
    await f.revoke(0);
    await f.sql("UPDATE projects SET port=7902 WHERE id=?", f.ids.a[0]);
    tick();
    const received = await revoked.reply;
    expect(await f.json(Promise.resolve(received))).toEqual({ status: 404, body: notFound });
    for (const text of [cursor, seed.cursor, f.pool.epoch, f.ids.a[0]!, "registrations", "7902"]) expect(received.text).not.toContain(text);
    expect(f.written.get(revoked.tag)).toEqual([{ status: 404, admitted: 1 }]);
    await until(() => f.pool.diagnostics().waiters === 0);
  });

  it("holds no admission while parked, refuses a fifth wait of one binding, frees its slot on abort, and cancels on listener shutdown", async () => {
    const f = await fixture();
    await f.grant(0, "reader", "project-a");
    const seed = await f.seed("api", "project-a");
    const input = { projectId: "project-a", cursor: seed.cursor, timeoutMs: LONG };
    const waits: Parked[] = [];
    for (let index = 0; index < 4; index++) waits.push(await f.park("api", input));
    expect(f.store.admissionSnapshot().coreActive).toBe(0);
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 4, projectWaiters: 4 });
    // An independent admitted operation of the same caller runs and commits while the waits are idle.
    const status = f.send("api", "project.status", { projectId: "project-a" });
    expect(await f.json(status.reply)).toMatchObject({ status: 200 });
    expect(f.written.get(status.tag)).toEqual([{ status: 200, admitted: 1 }]);
    // The binding's four slots are taken: the pool refuses the fifth, and retains nothing.
    expect(await f.post("api", "project.wait", input)).toEqual({ status: 503, body: tooMany });
    expect(f.refusedOpens).toEqual(["busy"]);
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 4, projectWaiters: 4 });

    // The client leaves: the request is cancelled, its source disposed and its slot freed for the next wait.
    const [left, ...rest] = waits;
    left!.call.destroy();
    await f.finished(left!.tag);
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 3, projectWaiters: 3 });
    rest.push(await f.park("api", input));
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 4, projectWaiters: 4 });

    // Listener shutdown cancels every open wait, never as a timeout, and gives every slot back.
    f.adapters.api.stop();
    for (const wait of rest) expect(await f.json(wait.reply)).toEqual({ status: 503, body: cancelled });
    await until(() => f.pool.diagnostics().waiters === 0);
    expect(f.logs.controller).not.toHaveBeenCalled();
    // The unix listener is unaffected.
    expect(await f.post("unix", "project.status", { projectId: "project-a" })).toMatchObject({ status: 200 });
  });

  it(`refuses the ${PROJECT_WAIT_MAX_WAITERS + 1}th project wait before admission while the shared pool keeps room for run waits, and closes all of them on shutdown`, async () => {
    const f = await fixture({ agents: 4 });
    for (const agent of [0, 1, 2, 3]) await f.grant(agent, "reader", "project-a");
    // Four bindings of four waits each: three agents on the API and the local operator on unix.
    const bindings: [Listener, number][] = [["api", 0], ["api", 1], ["api", 2], ["unix", 0]];
    const cursors = new Map<string, string>();
    for (const [listener, agent] of [...bindings, ["api", 3] as [Listener, number]]) cursors.set(`${listener}:${agent}`, (await f.seed(listener, "project-a", agent)).cursor);
    const input = (listener: Listener, agent: number, timeoutMs = LONG) => ({ projectId: "project-a", cursor: cursors.get(`${listener}:${agent}`)!, timeoutMs });
    const waits: Parked[] = [];
    // The first wait times out early to free one runner slot below.
    const early = await f.park("api", input("api", 0, 500));
    for (const [listener, agent] of bindings) {
      for (let index = listener === "api" && agent === 0 ? 1 : 0; index < 4; index++) waits.push(await f.park(listener, input(listener, agent), agent));
    }
    expect(waits).toHaveLength(PROJECT_WAIT_MAX_WAITERS - 1);
    expect(f.pool.diagnostics()).toMatchObject({ waiters: PROJECT_WAIT_MAX_WAITERS, projectWaiters: PROJECT_WAIT_MAX_WAITERS });

    // A fifth binding with no wait of its own: the runner refuses it before admission, so the pool is never asked.
    const opened = f.opens.length;
    expect(await f.post("api", "project.wait", input("api", 3), 3)).toEqual({ status: 503, body: tooMany });
    expect(f.opens).toHaveLength(opened);
    // The shared pool still admits a legacy run wait beside the sixteen project waits.
    const revoked: string[] = [];
    const legacy = f.pool.attachSampler(() => undefined).reserve("run-1", "legacy-session", message => { revoked.push(message); });
    expect(typeof legacy).toBe("object");
    expect(f.pool.diagnostics()).toMatchObject({ waiters: PROJECT_WAIT_MAX_WAITERS + 1, legacyWaiters: 1, projectWaiters: PROJECT_WAIT_MAX_WAITERS });

    // A timeout ends one wait; once its release returned, the freed runner slot serves the fifth binding.
    vi.advanceTimersByTime(500);
    expect(await f.json(early.reply)).toMatchObject({ status: 200, body: { changed: false } });
    await f.finished(early.tag);
    waits.push(await f.park("api", input("api", 3), 3));
    expect(f.pool.diagnostics()).toMatchObject({ waiters: PROJECT_WAIT_MAX_WAITERS + 1, legacyWaiters: 1, projectWaiters: PROJECT_WAIT_MAX_WAITERS });

    // Controller shutdown: every project wait ends unavailable, the run wait is revoked once, nothing stays counted.
    f.pool.close();
    for (const wait of waits) expect(await f.json(wait.reply)).toEqual({ status: 503, body: waitUnavailable });
    expect(revoked).toEqual([STATUS_WAIT_CLOSED]);
    await until(() => f.pool.diagnostics().waiters === 0);
    expect(f.pool.diagnostics()).toEqual({ waiters: 0, legacyWaiters: 0, projectWaiters: 0, targets: 0, samplerTimers: 0 });
    // A closed pool opens nothing more; reads still work.
    expect(await f.post("unix", "project.wait", input("unix", 0))).toEqual({ status: 503, body: waitUnavailable });
    expect(await f.post("unix", "project.status", { projectId: "project-a" })).toMatchObject({ status: 200 });
    expect(f.logs.controller).not.toHaveBeenCalled();
  });

  it("counts legacy run waits against the shared 128 waiters and 64 targets, and frees both kinds together on shutdown", async () => {
    const f = await fixture();
    await f.grant(0, "reader", "project-a");
    await f.grant(0, "reader", "project-empty");
    const agentCursor = (await f.seed("api", "project-a")).cursor;
    const operatorCursor = (await f.seed("unix", "project-b")).cursor;
    const revoked: string[] = [];
    const sampler = f.pool.attachSampler(() => undefined);
    const reserve = (target: string, session: string) => {
      const slot = sampler.reserve(target, session, message => { revoked.push(message); });
      if (typeof slot === "string") throw new Error(`legacy slot refused: ${slot}`);
      return slot;
    };
    let slots: { release(): void }[] = Array.from({ length: 127 }, (_, index) => reserve(`run-${index % 60}`, `legacy-${Math.floor(index / 4)}`));
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 127, legacyWaiters: 127, projectWaiters: 0, targets: 60 });

    const agentWaits: Parked[] = [await f.park("api", { projectId: "project-a", cursor: agentCursor, timeoutMs: LONG })];
    // The 128th slot went to the agent's wait: the operator's wait on another project is refused by the pool.
    expect(await f.post("unix", "project.wait", { projectId: "project-b", cursor: operatorCursor, timeoutMs: LONG })).toEqual({ status: 503, body: tooMany });
    expect(f.refusedOpens).toEqual(["busy"]);
    slots[0]!.release();
    const operatorWait = await f.park("unix", { projectId: "project-b", cursor: operatorCursor, timeoutMs: LONG });
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 128, legacyWaiters: 126, projectWaiters: 2, targets: 62 });

    // 62 legacy targets and the two project targets fill the target limit: a third project is refused, a known one is not.
    for (const slot of slots) slot.release();
    slots = Array.from({ length: 62 }, (_, index) => reserve(`target-${index}`, `targets-${Math.floor(index / 4)}`));
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 64, legacyWaiters: 62, projectWaiters: 2, targets: 64 });
    expect(await f.post("api", "project.wait", { projectId: "project-empty", cursor: "unobserved" })).toEqual({ status: 503, body: tooMany });
    expect(f.refusedOpens).toEqual(["busy", "busy"]);
    agentWaits.push(await f.park("api", { projectId: "project-a", cursor: agentCursor, timeoutMs: LONG }));
    expect(f.pool.diagnostics()).toMatchObject({ waiters: 65, legacyWaiters: 62, projectWaiters: 3, targets: 64 });
    expect(revoked).toEqual([]);

    f.pool.close();
    for (const wait of [...agentWaits, operatorWait]) expect(await f.json(wait.reply)).toEqual({ status: 503, body: waitUnavailable });
    expect(revoked).toEqual(Array.from({ length: 62 }, () => STATUS_WAIT_CLOSED));
    await until(() => f.pool.diagnostics().waiters === 0);
    expect(f.pool.diagnostics()).toEqual({ waiters: 0, legacyWaiters: 0, projectWaiters: 0, targets: 0, samplerTimers: 0 });
    // A slot released after shutdown changes nothing.
    slots[0]!.release();
    expect(f.pool.diagnostics().waiters).toBe(0);
  });

  it("serves no wait on the worker listener and refuses malformed input inside admission without opening a source", async () => {
    const f = await fixture();
    await f.grant(0, "reader", "project-a");
    expect(await f.post("worker", "project.wait", { projectId: "project-a", cursor: "unobserved" }))
      .toMatchObject({ status: 404, body: { error: { category: "not_found", reason: "operation_not_found" } } });
    const invalid = refusal("invalid_request", 400, "invalid_project_wait");
    for (const input of [
      { projectId: "project-a", cursor: "" },
      { projectId: "project-a", cursor: "x".repeat(129) },
      { projectId: "project-a", cursor: "x", timeoutMs: LONG + 1 },
      { projectId: "project-a", cursor: "x", timeoutMs: 0 },
      { projectId: "project-a" },
      { projectId: "project-a", cursor: "x", extra: 1 },
    ]) {
      for (const listener of ["api", "unix"] as const) {
        const sent = f.send(listener, "project.wait", input);
        expect(await f.json(sent.reply), `${listener} ${JSON.stringify(input)}`).toEqual({ status: 400, body: invalid });
        expect(f.written.get(sent.tag), `${listener} ${JSON.stringify(input)}`).toEqual([{ status: 400, admitted: 1 }]);
      }
    }
    // A project the agent cannot see is masked like a missing one; the local operator sees only that it is missing.
    expect(await f.post("api", "project.wait", { projectId: "project-b", cursor: "unobserved" })).toEqual({ status: 404, body: notFound });
    expect(await f.post("unix", "project.wait", { projectId: "nope", cursor: "unobserved" })).toEqual({ status: 404, body: notFound });
    expect(f.opens).toEqual([]);
    expect(f.pool.diagnostics().waiters).toBe(0);
  });
});
