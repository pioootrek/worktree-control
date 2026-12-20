// test-tier: heavy (network listeners, SQLite stores, MCP SDK client)
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { createOperationsMcp, MCP_SESSION_HEADER } from "@/server/transports/operations-mcp";
import type { OperationsHttpRuntime, OperationsMintResult } from "@/server/transports/operations-http";
import { NOW, token } from "./adapters/credential-verifier-fixture";
import { knowledgeFixture, type KnowledgeFixture } from "./knowledge-writes-fixture";

/**
 * D1c-2 on `/mcp/operations` at the adapter of ff7d71a2: the coordination
 * handle (`Mcp-Session-Id`), initialize open, DELETE close and bound
 * cross-request cancellation, through the real composition (registry, runner,
 * verifiers, retention, the coordination store and its shared budget) over a
 * real SQLite store, with raw HTTP and the pinned SDK client.
 *
 * Token mode unless a case says otherwise: the caller is the installation
 * token, so two sessions share one credential. The fixture clock is the
 * runtime clock, which also measures each request's release deadline (its
 * start plus `deadlineMs`); real time only drives the request timer and the
 * body read timeout.
 *
 * Controlled hooks, never sleeps: a recording wrapper around the real mint
 * (presentation kind, presented secret, each lease's `activity` and
 * `release`), and armed holds in front of the real runner. A `final` hold
 * waits before a read release's reproducing phase (`expectedCanonical`), an
 * `initial` hold before a read release without one (the initial describe
 * witness), only while one is armed; a `stage` hold wraps a mutation's
 * buffered `stage`, which the runner calls only after the effect committed
 * and its record completed. Each hold
 * exposes whether the held request's own signal was aborted. Neither changes
 * an answer: the real release runs unchanged once the hold resumes.
 */
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.restoreAllMocks();
});

const SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
const FIRST_USE_MS = 120_000, IDLE_MS = 3_600_000, RECEIPT_MS = 120_000;
const initialize = (id: string | number = 1) => ({ jsonrpc: "2.0", id, method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "coordination-mcp", version: "1" } } });
const call = (name: string, args: object, id: string | number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const describeCall = (id: string | number = 7) => call("session_describe", {}, id);
const statusCall = (id: string | number = 7) => call("project_status", { projectId: "project-a" }, id);
const threadCall = (key: string, id: number) => call("knowledge_create_thread", { projectId: "project-a", title: "Held", body: "Body", idempotencyKey: key }, id);
const list = (id: string | number = 7) => ({ jsonrpc: "2.0", id, method: "tools/list" });
const ping = (id: string | number = 7) => ({ jsonrpc: "2.0", id, method: "ping" });
const initialized = { jsonrpc: "2.0", method: "notifications/initialized" };
const cancelled = (requestId: unknown) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "test" } });
const statusView = { jsonrpc: "2.0", id: 8, method: "resources/read", params: { uri: "worktree-switcher://projects/project-a/status" } };
/** The public 401 of a coordination refusal, as a JSON-RPC -32000 error over HTTP 200 for the request `id`. */
const coordinationRefusal = (id: string | number, reason: string) => ({ jsonrpc: "2.0", id,
  error: { code: -32000, message: reason, data: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } } });
const httpRefusal = (category: string, status: number, reason: string, retry = "none") => ({ error: { category, status, reason, retry, effect: null } });
/** An authenticated notification's binding refusal: the HTTP 409 envelope with the exact reason, no retry, no effect. */
const notificationConflict = (reason: string) => httpRefusal("conflict", 409, reason);

// The wire payload is unknown JSON; each case checks the fields it relies on.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; headers: IncomingMessage["headers"]; text: string; body: any };
type Row = Record<string, unknown>;
type Supported = Extract<OperationsHttpRuntime, { supported: true }>;
type MintArgs = Parameters<Supported["mint"]>;
type Point = "initial" | "final" | "stage";
interface SendOptions {
  /** The presented handle; absent for an unbound request. */
  handle?: string;
  /** The bearer; `null` sends none. Defaults to the world's credential. */
  credential?: string | null;
  method?: string;
  accept?: string;
  label?: string;
}
interface Minted { kind: "open" | "active" | "close" | null; secret: string | null; refusal: string | null }
interface Held { operation: string; point: Point; reached: () => void; resume: () => void; resumed: Promise<void>; signal?: AbortSignal }

const deferred = () => { let done!: () => void; const promise = new Promise<void>(resolve => { done = resolve; }); return { promise, done }; };

async function world(mode: "token" | "better-auth" = "token") {
  const f = await knowledgeFixture(mode); fixtures.push(f);
  const composed = buildOperationsRuntime(f.runtimeOptions());
  if (!composed.supported) throw new Error("expected a supported mode");
  const mints: Minted[] = [];
  /** `activity:<lease>` and `release:<lease>`, in the order they happened; leases count from 1 in mint order. */
  const trace: string[] = [];
  let leases = 0;

  const armed: Held[] = [], taken: Held[] = [];
  /** Holds the next matching release; `aborted` reads the held request's own signal. */
  const arm = (operation: string, point: Point) => {
    const reached = deferred(), resume = deferred();
    const held: Held = { operation, point, reached: reached.done, resume: resume.done, resumed: resume.promise };
    armed.push(held);
    return { reached: reached.promise, resume: resume.done, aborted: () => held.signal?.aborted === true };
  };
  const take = (operation: string, point: Point, signal: AbortSignal | undefined): Promise<void> => {
    const index = armed.findIndex(held => held.operation === operation && held.point === point);
    if (index < 0) return Promise.resolve();
    const [held] = armed.splice(index, 1);
    held.signal = signal; taken.push(held); held.reached();
    return held.resumed;
  };
  type Released = { expectedCanonical?: string; signal?: AbortSignal; stage?: (value: object) => Promise<void> };
  const runner = {
    readRelease: async (operation: { id: string }, context: unknown, input: unknown, options: Released) => {
      if (options.expectedCanonical !== undefined) await take(operation.id, "final", options.signal);
      else if (armed.some(held => held.operation === operation.id && held.point === "initial")) await take(operation.id, "initial", options.signal);
      return Reflect.apply(composed.runner.readRelease, composed.runner, [operation, context, input, options]) as Promise<unknown>;
    },
    queryRelease: composed.runner.queryRelease.bind(composed.runner),
    mutationRelease: (operation: { id: string }, context: unknown, input: unknown, options: Released) => {
      const stage = options.stage;
      const delivered = stage === undefined ? options : { ...options, async stage(value: object) {
        await take(operation.id, "stage", options.signal);
        return Reflect.apply(stage, options, [value]) as Promise<void>;
      } };
      return Reflect.apply(composed.runner.mutationRelease, composed.runner, [operation, context, input, delivered]) as Promise<unknown>;
    },
  } as unknown as Supported["runner"];
  const runtime: OperationsHttpRuntime = {
    ...composed,
    mint: async (...args: MintArgs): Promise<OperationsMintResult> => {
      const [listener, presented, session, admission, presentation, operator] = args;
      const minted: OperationsMintResult = presentation === undefined
        ? await composed.mint(listener, presented, session, admission)
        : await composed.mint(listener, presented, session, admission, presentation, operator);
      mints.push({ kind: presentation?.kind ?? null, secret: presentation !== undefined && "secret" in presentation ? presentation.secret : null,
        refusal: minted.ok ? null : minted.error.reason });
      if (!minted.ok || !minted.coordination) return minted;
      const lease = minted.coordination, n = ++leases;
      return { ...minted, coordination: Object.freeze({ sessionId: lease.sessionId, generation: lease.generation, operatorBinding: lease.operatorBinding,
        activity: (signal?: AbortSignal) => { trace.push(`activity:${n}`); return lease.activity(signal); },
        release: () => { trace.push(`release:${n}`); lease.release(); } }) };
    },
    runner,
  };

  const adapter = createOperationsMcp({ runtime });
  const handles = new Map<string, Promise<void>>(), closes = new Map<string, Promise<void>>();
  const pending = new Set<Promise<void>>();
  const hooks: { beforeHandle?: (label: string | undefined, request: IncomingMessage, response: ServerResponse) => void } = {};
  const server = createServer((request, response) => {
    const header = request.headers["x-test-label"];
    const label = typeof header === "string" ? header : undefined;
    if (label) closes.set(label, new Promise<void>(resolve => { response.once("close", () => resolve()); }));
    hooks.beforeHandle?.(label, request, response);
    const work = adapter.handle(request, response);
    pending.add(work);
    const forget = () => { pending.delete(work); }; void work.then(forget, forget);
    if (label) handles.set(label, work);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  cleanups.push(async () => { adapter.stop(); await adapter.drain(); await Promise.allSettled([...pending]); });
  // Runs first: a hold left by a failing case must not keep the drain waiting.
  cleanups.push(() => { for (const held of [...armed.splice(0), ...taken.splice(0)]) held.resume(); });
  const port = () => (server.address() as AddressInfo).port;
  const credential = mode === "token" ? f.installationSecret : null;

  let sent = 0;
  /** One raw request; its handler's settlement is `settled()`, its server-side response close `closed()`. */
  const send = (message: unknown, options: SendOptions = {}) => {
    const label = options.label ?? `request-${++sent}`;
    const method = options.method ?? "POST";
    const body = message === undefined ? undefined : JSON.stringify(message);
    const bearer = options.credential === undefined ? credential : options.credential;
    const headers: OutgoingHttpHeaders = {
      ...(method === "POST" ? { "Content-Type": "application/json", Accept: options.accept ?? "application/json, text/event-stream" } : {}),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      ...(options.handle === undefined ? {} : { "Mcp-Session-Id": options.handle }),
      ...(body === undefined ? {} : { "Content-Length": String(Buffer.byteLength(body)) }),
      "X-Test-Label": label,
    };
    let request!: ClientRequest;
    const reply = new Promise<Reply>((resolve, reject) => {
      request = httpRequest({ host: "127.0.0.1", port: port(), path: "/mcp/operations", method, headers, agent: false }, response => {
        const chunks: Buffer[] = [];
        response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try { resolve({ status: response.statusCode!, headers: response.headers, text, body: text ? JSON.parse(text) : null }); } catch (error) { reject(error); }
        });
      });
      request.on("error", reject);
      if (body === undefined) request.end(); else request.end(body);
    });
    void reply.catch(() => undefined);
    return { request, reply, settled: () => settled(label), closed: () => closed(label) };
  };
  const settled = (label: string): Promise<void> => handles.get(label) ?? Promise.reject(new Error(`no request ${label}`));
  const closed = (label: string): Promise<void> => closes.get(label) ?? Promise.reject(new Error(`no request ${label}`));
  /** One request to its settlement: the reply, then every adapter step of it, its lease released. */
  const exchange = async (message: unknown, options: SendOptions = {}) => {
    const one = send(message, options);
    const reply = await one.reply;
    await one.settled();
    return reply;
  };
  /** A fresh session by raw initialize: the handle from the response header alone. */
  const open = async (options: SendOptions = {}) => {
    const reply = await exchange(initialize(), options);
    expect(reply.status, reply.text).toBe(200);
    const handle = reply.headers[MCP_SESSION_HEADER];
    if (typeof handle !== "string") throw new Error("initialize returned no handle");
    const match = SECRET.exec(handle);
    if (!match) throw new Error("the handle is not a coordination secret");
    return { reply, secret: handle, sessionId: match[1] };
  };
  /** The pinned SDK client; with `sessionId` it reconnects with that presentation and sends no initialize. */
  const client = async (options: { sessionId?: string } = {}) => {
    const sdk = new Client({ name: "coordination-mcp", version: "1" });
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port()}/mcp/operations`),
      { sessionId: options.sessionId, requestInit: { headers: credential ? { Authorization: `Bearer ${credential}` } : {} } });
    cleanups.push(() => sdk.close());
    await sdk.connect(transport);
    return { sdk, transport };
  };
  const rows = () => f.admitted(() => f.database.prepare(
    "SELECT id,listener,path,created_at,first_used_at,last_activity_at,expires_at,closed_at FROM coordination_sessions ORDER BY created_at, id").all() as Row[]);
  const counts = (at: number) => f.admitted(() => f.store.coordinationSessions().counts(at));
  const activities = (from = 0) => trace.slice(from).filter(event => event.startsWith("activity:"));
  const releases = (from = 0) => trace.slice(from).filter(event => event.startsWith("release:"));
  return { f, composed, mints, trace, hooks, arm, send, exchange, settled, closed, open, client, rows, counts, activities, releases };
}

describe("coordination handle on /mcp/operations (D1c-2)", () => {
  it("a successful initialize alone delivers the handle; the SDK never receives it and nothing records it", async () => {
    const w = await world();
    const handled = vi.spyOn(WebStandardStreamableHTTPServerTransport.prototype, "handleRequest");
    const { reply, secret, sessionId } = await w.open();
    expect(reply.body.result.protocolVersion).toBe("2025-03-26");
    expect(reply.text).not.toContain(secret);
    expect(reply.headers["coordination-session"]).toBeUndefined(); expect(reply.headers["coordination-operator"]).toBeUndefined();
    expect(await w.rows()).toEqual([{ id: sessionId, listener: "mcp", path: "installation_token", created_at: NOW,
      first_used_at: null, last_activity_at: null, expires_at: NOW + FIRST_USE_MS, closed_at: null }]);
    const bound = await w.exchange(describeCall(), { handle: secret });
    expect(bound.status).toBe(200);
    expect(bound.body.result.structuredContent).toMatchObject({ mode: "token", listener: "mcp" });
    expect(bound.headers[MCP_SESSION_HEADER]).toBeUndefined();
    expect(bound.text).not.toContain(secret);
    // The SDK pair of each request gets only media negotiation: no handle, no credential, no secret in the parsed body.
    expect(handled).toHaveBeenCalledTimes(2);
    for (const [request, extra] of handled.mock.calls) {
      expect([...request.headers.keys()].sort()).toEqual(["accept", "content-type"]);
      expect(JSON.stringify(extra?.parsedBody)).not.toContain("wcs_");
    }
    expect(JSON.stringify(w.f.logs.lines)).not.toContain("wcs_");
    expect(w.mints.map(minted => [minted.kind, minted.secret === secret])).toEqual([["open", false], ["active", true]]);
  });

  it("opens only on the SDK's own successful negotiation; a refused, malformed or handle-carrying initialize opens nothing", async () => {
    const w = await world();
    // The SDK refuses a negotiation that does not accept event streams (406): the open mint is followed by an unbound release.
    const refused = await w.exchange(initialize(), { accept: "application/json" });
    expect(refused.status).toBe(406);
    expect(refused.body.result).toBeUndefined(); expect(refused.headers[MCP_SESSION_HEADER]).toBeUndefined();
    expect(w.mints.map(minted => minted.kind)).toEqual(["open", null]);
    // A malformed initialize never mints an open presentation: the SDK answers its error unbound.
    const malformed = await w.exchange({ ...initialize(), params: { capabilities: {}, clientInfo: { name: "x", version: "1" } } });
    expect(malformed.status).toBe(200);
    expect(typeof malformed.body.error.code).toBe("number"); expect(malformed.body.result).toBeUndefined();
    expect(malformed.headers[MCP_SESSION_HEADER]).toBeUndefined();
    expect(w.mints.map(minted => minted.kind)).toEqual(["open", null, null]);
    expect(await w.rows()).toEqual([]);
    // An initialize with any handle, a real one included, is invalid before mint: never resumed, never ignored.
    const { secret, sessionId } = await w.open();
    const mints = w.mints.length;
    const resumed = await w.exchange(initialize(2), { handle: secret });
    expect(resumed.status).toBe(401);
    expect(resumed.body).toEqual(httpRefusal("unauthenticated", 401, "invalid_coordination_presentation", "reauthenticate"));
    expect(resumed.headers[MCP_SESSION_HEADER]).toBeUndefined();
    expect(w.mints).toHaveLength(mints);
    expect((await w.rows()).map(row => row.id)).toEqual([sessionId]);
    // The session it named is untouched.
    expect((await w.exchange(describeCall(), { handle: secret })).body.result.structuredContent.listener).toBe("mcp");
  });

  it("a lost initialize answer leaves one unused orphan that expires exactly at its first-use deadline; a new initialize is independent", async () => {
    const w = await world();
    w.hooks.beforeHandle = (label, _request, response) => {
      if (label === "lost") response.writeHead = (() => { throw new Error("network write failed"); }) as ServerResponse["writeHead"];
    };
    const lost = w.send(initialize(), { label: "lost" });
    await expect(lost.reply).rejects.toThrow();
    await lost.settled();
    const [orphan, ...none] = await w.rows();
    expect(none).toEqual([]);
    expect(orphan).toEqual({ id: expect.any(String), listener: "mcp", path: "installation_token", created_at: NOW,
      first_used_at: null, last_activity_at: null, expires_at: NOW + FIRST_USE_MS, closed_at: null });
    expect(w.activities()).toEqual([]); expect(w.releases()).toEqual(["release:1"]);
    expect(JSON.stringify(w.f.logs.lines)).not.toContain("wcs_");
    w.f.clock.now = NOW + 1;
    const fresh = await w.open();
    expect(fresh.sessionId).not.toBe(orphan.id);
    expect(await w.counts(NOW + FIRST_USE_MS - 1)).toEqual({ mcp: 2, other: 0 });
    expect(await w.counts(NOW + FIRST_USE_MS)).toEqual({ mcp: 1, other: 0 });
    expect(await w.counts(NOW + 1 + FIRST_USE_MS)).toEqual({ mcp: 0, other: 0 });
  });

  it("discovery, keepalive and GET are no qualifying use; a tool call and a resource read record use at start and at settlement", async () => {
    const w = await world();
    const { secret, sessionId } = await w.open();
    const mints = w.mints.length;
    for (const body of [initialized, list(), { jsonrpc: "2.0", id: 7, method: "resources/list" }, { jsonrpc: "2.0", id: 7, method: "resources/templates/list" }, ping()]) {
      const reply = await w.exchange(body, { handle: secret });
      expect(reply.status, JSON.stringify(body)).toBe("id" in body ? 200 : 202);
      expect(reply.body?.error, JSON.stringify(body)).toBeUndefined();
      expect(reply.headers[MCP_SESSION_HEADER]).toBeUndefined();
    }
    const get = await w.exchange(undefined, { handle: secret, method: "GET" });
    expect(get.status).toBe(405); expect(get.headers.allow).toBe("POST, DELETE");
    expect(w.mints).toHaveLength(mints + 5);
    expect(w.activities()).toEqual([]);
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, first_used_at: null, last_activity_at: null, expires_at: NOW + FIRST_USE_MS })]);

    // A tool call: use at the accepted dispatch (before its final release), and again at settlement.
    w.f.clock.now = NOW + 1_000;
    const from = w.trace.length;
    const describing = w.arm("session.describe", "final");
    const described = w.send(describeCall(), { handle: secret });
    await describing.reached;
    expect(await w.rows()).toEqual([expect.objectContaining({ first_used_at: NOW + 1_000, last_activity_at: NOW + 1_000, expires_at: NOW + 1_000 + IDLE_MS })]);
    w.f.clock.now = NOW + 2_000;
    describing.resume();
    expect((await described.reply).body.result.structuredContent.listener).toBe("mcp");
    await described.settled();
    expect(await w.rows()).toEqual([expect.objectContaining({ first_used_at: NOW + 1_000, last_activity_at: NOW + 2_000, expires_at: NOW + 2_000 + IDLE_MS })]);
    expect(w.activities(from)).toHaveLength(2);

    // A resource read: the same two records.
    w.f.clock.now = NOW + 3_000;
    const reading = w.arm("project.status", "final");
    const read = w.send(statusView, { handle: secret });
    await reading.reached;
    expect(await w.rows()).toEqual([expect.objectContaining({ first_used_at: NOW + 1_000, last_activity_at: NOW + 3_000 })]);
    w.f.clock.now = NOW + 4_000;
    reading.resume();
    expect((await read.reply).body.result.contents).toHaveLength(1);
    await read.settled();
    expect(await w.rows()).toEqual([expect.objectContaining({ first_used_at: NOW + 1_000, last_activity_at: NOW + 4_000, expires_at: NOW + 4_000 + IDLE_MS })]);
    expect(w.activities(from)).toHaveLength(4);

    // After the first use a bound ping renews the deadline without recording activity.
    w.f.clock.now = NOW + 5_000;
    const renewed = w.trace.length;
    expect((await w.exchange(ping(9), { handle: secret })).body).toEqual({ jsonrpc: "2.0", id: 9, result: {} });
    expect(await w.rows()).toEqual([expect.objectContaining({ first_used_at: NOW + 1_000, last_activity_at: NOW + 4_000, expires_at: NOW + 5_000 + IDLE_MS })]);
    expect(w.activities(renewed)).toEqual([]);
  });

  it("first use expires at 120 s whatever discovery or ping did; the authenticated caller's refusal is JSON-RPC, a bad credential's the ordinary 401", async () => {
    const w = await world();
    const { secret, sessionId } = await w.open();
    w.f.clock.now = NOW + FIRST_USE_MS - 1;
    expect((await w.exchange(ping(), { handle: secret })).body).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect((await w.exchange(list(), { handle: secret })).body.result.tools.length).toBeGreaterThan(0);
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, first_used_at: null, expires_at: NOW + FIRST_USE_MS })]);
    w.f.clock.now = NOW + FIRST_USE_MS;
    const connect = vi.spyOn(Server.prototype, "connect");
    // A credential that fails authentication is the ordinary HTTP 401, and cannot clean up the session.
    const wrong = await w.exchange(describeCall(), { handle: secret, credential: token("wsi") });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual(httpRefusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
    expect(await w.rows()).toHaveLength(1);
    // The owner observes the expiry: JSON-RPC -32000 over HTTP 200 carrying the public 401, the row removed, no SDK pair.
    const late = await w.exchange(describeCall(9), { handle: secret });
    expect(late.status).toBe(200); expect(late.headers["retry-after"]).toBeUndefined();
    expect(late.body).toEqual(coordinationRefusal(9, "coordination_session_not_live"));
    expect(await w.rows()).toEqual([]);
    // Without a JSON-RPC ID the refusal is an HTTP 409 conflict, never a 401 or 404; the handle now names no session.
    const silent = await w.exchange(initialized, { handle: secret });
    expect(silent.status).toBe(409);
    expect(silent.body).toEqual(notificationConflict("invalid_coordination_session"));
    expect((await w.exchange(ping(10), { handle: secret })).body).toEqual(coordinationRefusal(10, "invalid_coordination_session"));
    expect(connect).not.toHaveBeenCalled();
    expect(w.activities()).toEqual([]);
  });

  it("a binding that expires after a successful mint, at the initial describe witness, is the JSON-RPC refusal of listing, session_describe and the M† gate; a notification keeps 409", async () => {
    const w = await world();
    const connect = vi.spyOn(Server.prototype, "connect");
    const cases: [string, Record<string, unknown>, Record<string, unknown>][] = [
      ["tools/list", list(11), coordinationRefusal(11, "coordination_session_not_live")],
      ["session_describe", describeCall("describe-12"), coordinationRefusal("describe-12", "coordination_session_not_live")],
      ["M† gate", call("account_list", {}, 13), coordinationRefusal(13, "coordination_session_not_live")],
      ["notification", initialized, notificationConflict("coordination_session_not_live")],
    ];
    for (const [index, [label, body, expected]] of cases.entries()) {
      // A fresh session per case, each later than the last: every earlier row was removed by its observed expiry.
      const at = NOW + index * 2 * FIRST_USE_MS;
      w.f.clock.now = at;
      const { secret, sessionId } = await w.open();
      const mints = w.mints.length, pairs = connect.mock.calls.length;
      // The bound request starts 1 ms before the first-use deadline, so its own request deadline (runtime clock
      // plus 10 s) stays ahead of the one-millisecond step to expiry below.
      w.f.clock.now = at + FIRST_USE_MS - 1;
      const witness = w.arm("session.describe", "initial");
      // The case label stays out of the request: a header value must be ASCII, and the default label is unique.
      const sent = w.send(body, { handle: secret });
      // A reply or rejection before the initial hold fails this case at once, without exposing the response.
      const early = sent.reply.then(
        () => { throw new Error(`${label}: reply settled before the initial describe witness`); },
        () => { throw new Error(`${label}: request failed before the initial describe witness`); },
      );
      void early.catch(() => undefined);
      await Promise.race([witness.reached, early]);
      // The bound mint succeeded; only then does the first-use deadline pass, before the witness's admitted phase.
      expect(w.mints.slice(mints), label).toEqual([{ kind: "active", secret, refusal: null }]);
      w.f.clock.now = at + FIRST_USE_MS;
      witness.resume();
      const reply = await sent.reply;
      await sent.settled();
      // One write: the exact answer, never the 401 that starts a proxy's reauthorization, with no retry and no handle.
      expect(reply.status, label).toBe("id" in body ? 200 : 409);
      expect(reply.body, label).toEqual(expected);
      expect(reply.headers["retry-after"], label).toBeUndefined(); expect(reply.headers[MCP_SESSION_HEADER], label).toBeUndefined();
      expect(witness.aborted(), label).toBe(false);
      expect(w.mints, label).toHaveLength(mints + 1);
      expect((await w.rows()).filter(row => row.id === sessionId), label).toEqual([]);
      // The witness precedes SDK dispatch: no pair was constructed for the refused request.
      expect(connect.mock.calls.length, label).toBe(pairs);
    }
    // Nothing recorded qualifying use.
    expect(w.activities()).toEqual([]);
    // Controls: a live bound listing still answers, and a bad credential beside a handle keeps the ordinary 401.
    w.f.clock.now = NOW + cases.length * 2 * FIRST_USE_MS;
    const { secret } = await w.open();
    expect((await w.exchange(list(14), { handle: secret })).body.result.tools.length).toBeGreaterThan(0);
    const wrong = await w.exchange(list(15), { handle: secret, credential: token("wsi") });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual(httpRefusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
  });

  it("another account's valid token cannot use a handle: a coordination refusal before dispatch; the owner's session is intact", async () => {
    const w = await world("better-auth");
    await w.f.agent("agent-a"); await w.f.agent("agent-b");
    const a = w.f.agents.get("agent-a")!, b = w.f.agents.get("agent-b")!;
    const { secret, sessionId } = await w.open({ credential: a });
    const connect = vi.spyOn(Server.prototype, "connect");
    expect(await w.exchange(describeCall(), { handle: secret, credential: b })).toMatchObject({ status: 200, body: coordinationRefusal(7, "invalid_coordination_session") });
    const unknown = await w.exchange(describeCall(), { handle: secret, credential: token("wts") });
    expect(unknown.status).toBe(401); expect(unknown.body).toEqual(httpRefusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
    const anonymous = await w.exchange(describeCall(), { handle: secret, credential: null });
    expect(anonymous.status).toBe(401); expect(anonymous.body.error.category).toBe("unauthenticated");
    expect(anonymous.body.error.reason).not.toContain("coordination");
    expect(connect).not.toHaveBeenCalled();
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, first_used_at: null, closed_at: null })]);
    const own = await w.exchange(describeCall(), { handle: secret, credential: a });
    expect(own.body.result.structuredContent.actor).toMatchObject({ kind: "agent", accountId: "agent-a" });
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, path: "agent_token", first_used_at: NOW, closed_at: null })]);
  });
});

describe("DELETE close on /mcp/operations (D1c-2)", () => {
  it("needs a handle and an empty body, answers an empty 200, repeats the receipt, and the closed handle binds nothing", async () => {
    const w = await world();
    const { secret, sessionId } = await w.open();
    const mints = w.mints.length;
    const missing = await w.exchange(undefined, { method: "DELETE" });
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual(httpRefusal("unauthenticated", 401, "invalid_coordination_presentation", "reauthenticate"));
    const withBody = await w.exchange(describeCall(), { method: "DELETE", handle: secret });
    expect(withBody.status).toBe(413); expect(withBody.body.error).toMatchObject({ category: "payload_too_large", reason: "request_too_large" });
    expect(w.mints).toHaveLength(mints);
    const wrong = await w.exchange(undefined, { method: "DELETE", handle: secret, credential: token("wsi") });
    expect(wrong.status).toBe(401); expect(wrong.body).toEqual(httpRefusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, closed_at: null })]);

    w.f.clock.now = NOW + 1_000;
    const closed = await w.exchange(undefined, { method: "DELETE", handle: secret });
    expect(closed.status).toBe(200); expect(closed.text).toBe(""); expect(closed.headers["content-length"]).toBe("0");
    expect(closed.headers[MCP_SESSION_HEADER]).toBeUndefined();
    expect(w.mints.at(-1)).toEqual({ kind: "close", secret, refusal: null });
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, first_used_at: null, closed_at: NOW + 1_000 })]);
    w.f.clock.now = NOW + 2_000;
    const repeat = await w.exchange(undefined, { method: "DELETE", handle: secret });
    expect(repeat.status).toBe(200); expect(repeat.text).toBe("");
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, closed_at: NOW + 1_000 })]);

    // Closed: a JSON-RPC refusal before the SDK for a call and a ping alike, never an unbound success or a renewal.
    const connect = vi.spyOn(Server.prototype, "connect");
    expect((await w.exchange(describeCall(), { handle: secret })).body).toEqual(coordinationRefusal(7, "coordination_session_not_live"));
    expect((await w.exchange(ping(), { handle: secret })).body).toEqual(coordinationRefusal(7, "coordination_session_not_live"));
    expect(connect).not.toHaveBeenCalled();
    expect(w.activities()).toEqual([]);
    // After the receipt's retention a close cannot confirm: removed and refused, never a replacement session.
    w.f.clock.now = NOW + 1_000 + RECEIPT_MS;
    const expired = await w.exchange(undefined, { method: "DELETE", handle: secret });
    expect(expired.status).toBe(401);
    expect(expired.body).toEqual(httpRefusal("unauthenticated", 401, "coordination_session_not_live", "reauthenticate"));
    expect(await w.rows()).toEqual([]);
  });

  it("a DELETE during held work closes at once; the held request is refused at its final phase and records no later use", async () => {
    const w = await world();
    const { secret, sessionId } = await w.open();
    const held = w.arm("project.status", "final");
    const target = w.send(statusCall(), { handle: secret, label: "target" });
    await held.reached;
    expect(await w.rows()).toEqual([expect.objectContaining({ first_used_at: NOW, last_activity_at: NOW })]);
    w.f.clock.now = NOW + 1_000;
    expect((await w.exchange(undefined, { method: "DELETE", handle: secret })).status).toBe(200);
    // A close is no cancellation: the held request keeps running to its own final phase.
    expect(held.aborted()).toBe(false);
    held.resume();
    const refused = await target.reply;
    expect(refused.status).toBe(200);
    expect(refused.body).toEqual(coordinationRefusal(7, "coordination_session_not_live"));
    await target.settled();
    // Its settlement record could not use the closed row: the start's record stands.
    expect(await w.rows()).toEqual([expect.objectContaining({ id: sessionId, first_used_at: NOW, last_activity_at: NOW, closed_at: NOW + 1_000 })]);
  });

  it("the real SDK client presents the handle, closes it with terminateSession, and a reconnect with the same valid presentation resumes it", async () => {
    const w = await world();
    const seen: { method: string | undefined; handle: string | string[] | undefined }[] = [];
    w.hooks.beforeHandle = (_label, request) => { seen.push({ method: request.method, handle: request.headers[MCP_SESSION_HEADER] }); };
    const first = await w.client();
    const secret = first.transport.sessionId;
    expect(secret).toMatch(SECRET);
    const described = await first.sdk.callTool({ name: "session_describe", arguments: {} });
    expect(described.isError).not.toBe(true);
    expect(JSON.stringify(described)).not.toContain(secret!);
    // initialize carried no handle; notifications/initialized and the call carried exactly the delivered one.
    expect(seen.filter(each => each.method === "POST").map(each => each.handle)).toEqual([undefined, secret, secret]);
    expect(seen.filter(each => each.method === "GET").every(each => each.handle === secret)).toBe(true);
    expect(w.mints.map(minted => minted.kind)).toEqual(["open", "active", "active"]);
    expect(w.mints.slice(1).every(minted => minted.secret === secret)).toBe(true);
    expect(await w.rows()).toEqual([expect.objectContaining({ first_used_at: NOW, closed_at: null })]);

    // A second client with the same presentation sends no initialize and continues the same session.
    const second = await w.client({ sessionId: secret });
    const resumed = await second.sdk.callTool({ name: "session_describe", arguments: {} });
    expect(resumed.isError).not.toBe(true);
    expect(w.mints.filter(minted => minted.kind === "open")).toHaveLength(1);
    expect(await w.rows()).toHaveLength(1);
    await second.transport.terminateSession();
    expect(second.transport.sessionId).toBeUndefined();
    expect(w.mints.at(-1)).toMatchObject({ kind: "close", secret });
    expect(await w.rows()).toEqual([expect.objectContaining({ closed_at: NOW })]);

    // Closed for every client that holds it, and a fresh client on the closed handle does not revive it.
    const stale = { code: -32000, data: { category: "unauthenticated", status: 401, reason: "coordination_session_not_live" } };
    await expect(first.sdk.callTool({ name: "session_describe", arguments: {} })).rejects.toMatchObject(stale);
    const third = await w.client({ sessionId: secret });
    await expect(third.sdk.callTool({ name: "session_describe", arguments: {} })).rejects.toMatchObject(stale);
    expect(await w.rows()).toEqual([expect.objectContaining({ closed_at: NOW })]);
    expect(w.mints.filter(minted => minted.kind === "open")).toHaveLength(1);
  });
});

describe("bound cross-request cancellation on /mcp/operations (D1c-2)", () => {
  const cancelledReply = (id: string | number) => ({ jsonrpc: "2.0", id,
    error: { code: -32000, message: "request_cancelled", data: { category: "unavailable", status: 503, reason: "request_cancelled", retry: "retry", effect: null } } });

  it("only a validated notification of the same session cancels a request it names by its typed ID; a duplicate never steals the registration", async () => {
    const w = await world();
    const one = await w.open(), two = await w.open();
    const held = w.arm("project.status", "final");
    const target = w.send(statusCall(7), { handle: one.secret, label: "target" });
    await held.reached;
    const quiet: [unknown, SendOptions][] = [
      [cancelled(7), { handle: two.secret }],
      [cancelled("7"), { handle: one.secret }],
      [cancelled(8), { handle: one.secret }],
      [cancelled(7), {}],
      [cancelled(7), { handle: one.secret, credential: token("wsi") }],
      [cancelled(7), { handle: one.secret, credential: null }],
      [{ ...cancelled(7), jsonrpc: "1.0" }, { handle: one.secret }],
      [{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: true } }, { handle: one.secret }],
      [{ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: null } }, { handle: one.secret }],
    ];
    for (const [body, options] of quiet) {
      await w.exchange(body, options);
      expect(held.aborted(), JSON.stringify([body, Object.keys(options)])).toBe(false);
    }
    // The same typed ID again in this session is refused before the SDK; the original keeps its registration.
    const duplicate = await w.exchange(statusCall(7), { handle: one.secret });
    expect(duplicate.status).toBe(400);
    expect(duplicate.body).toEqual(httpRefusal("invalid_request", 400, "duplicate_request_id"));
    // The number in another session, and the string "7" in this one, are other requests.
    expect((await w.exchange(statusCall(7), { handle: two.secret })).body.result.isError).toBeUndefined();
    expect((await w.exchange(statusCall("7"), { handle: one.secret })).body.result.isError).toBeUndefined();
    expect(held.aborted()).toBe(false);

    // The owner session's validated notification cancels it inside its own committed answer.
    const notice = await w.exchange(cancelled(7), { handle: one.secret });
    expect(notice.status).toBe(202);
    expect(held.aborted()).toBe(true);
    held.resume();
    const answered = await target.reply;
    expect(answered.status).toBe(200); expect(answered.headers["retry-after"]).toBe("1");
    expect(answered.body).toEqual(cancelledReply(7));
    await target.settled();
    // Its registration ended with its settlement: the ID is free again, and a late cancellation of it does nothing.
    expect((await w.exchange(cancelled(7), { handle: one.secret })).status).toBe(202);
    const again = await w.exchange(statusCall(7), { handle: one.secret });
    expect(again.body.result.isError).toBeUndefined();
  });

  it("snapshots its exact target: one that completed while the notification awaited its witness, and its successor under the same ID, are left alone", async () => {
    const w = await world();
    const { secret } = await w.open();
    const first = w.arm("project.status", "final");
    const target = w.send(statusCall(7), { handle: secret, label: "target" });
    await first.reached;
    const witness = w.arm("session.describe", "final");
    const notice = w.send(cancelled(7), { handle: secret, label: "notice" });
    await witness.reached;
    // Nothing is cancelled before the notification's own commit: the target completes.
    first.resume();
    expect((await target.reply).body.result.isError).toBeUndefined();
    await target.settled();
    const second = w.arm("project.status", "final");
    const successor = w.send(statusCall(7), { handle: secret, label: "successor" });
    await second.reached;
    witness.resume();
    expect((await notice.reply).status).toBe(202);
    await notice.settled();
    expect(first.aborted()).toBe(false); expect(second.aborted()).toBe(false);
    second.resume();
    const answered = await successor.reply;
    expect(answered.body.error).toBeUndefined(); expect(answered.body.result.isError).toBeUndefined();
  });

  it("a notification refused at its own release cancels nothing", async () => {
    const w = await world();
    const { secret } = await w.open();
    const held = w.arm("project.status", "final");
    const target = w.send(statusCall(7), { handle: secret, label: "target" });
    await held.reached;
    const witness = w.arm("session.describe", "final");
    const notice = w.send(cancelled(7), { handle: secret, label: "notice" });
    await witness.reached;
    notice.request.destroy();
    await expect(notice.reply).rejects.toThrow();
    await notice.closed();
    witness.resume();
    await notice.settled();
    expect(witness.aborted()).toBe(true); expect(held.aborted()).toBe(false);
    held.resume();
    expect((await target.reply).body.result.isError).toBeUndefined();
  });

  it("a bound notification refused for its binding answers 409 at mint and at its held final release and cancels nothing; a credential failure keeps 401", async () => {
    const w = await world();
    const { secret } = await w.open();
    const held = w.arm("project.status", "final");
    const target = w.send(statusCall(7), { handle: secret, label: "target" });
    await held.reached;
    // Missing or wrong credential beside the live handle: the ordinary 401, never the binding answer.
    const missing = await w.exchange(cancelled(7), { handle: secret, credential: null });
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual(httpRefusal("unauthenticated", 401, "credential_required", "reauthenticate"));
    const wrong = await w.exchange(cancelled(7), { handle: secret, credential: token("wsi") });
    expect(wrong.status).toBe(401);
    expect(wrong.body).toEqual(httpRefusal("unauthenticated", 401, "invalid_credential", "reauthenticate"));
    // A verified caller: a handle failing the secret grammar, and one with this session's ID but a wrong secret.
    const forged = secret.slice(0, -1) + (secret.endsWith("0") ? "1" : "0");
    for (const [handle, reason] of [["forged", "invalid_coordination_presentation"], [forged, "invalid_coordination_session"]] as const) {
      const reply = await w.exchange(cancelled(7), { handle });
      expect(reply.status, reason).toBe(409);
      expect(reply.body, reason).toEqual(notificationConflict(reason));
      expect(reply.headers["retry-after"], reason).toBeUndefined(); expect(reply.headers[MCP_SESSION_HEADER], reason).toBeUndefined();
    }
    expect(held.aborted()).toBe(false);

    // Held at its final witnessed release while its own session closes: the refusal is the conflict, and its
    // cancellation, which applies only after a delivered answer, never reaches the target.
    const witness = w.arm("session.describe", "final");
    const notice = w.send(cancelled(7), { handle: secret, label: "notice" });
    await witness.reached;
    expect((await w.exchange(undefined, { method: "DELETE", handle: secret })).status).toBe(200);
    witness.resume();
    const refused = await notice.reply;
    expect(refused.status).toBe(409);
    expect(refused.body).toEqual(notificationConflict("coordination_session_not_live"));
    expect(refused.headers["retry-after"]).toBeUndefined();
    await notice.settled();
    expect(witness.aborted()).toBe(false); expect(held.aborted()).toBe(false);
    // The target, a request with an ID, keeps the JSON-RPC refusal over HTTP 200 at its own final phase.
    held.resume();
    const answered = await target.reply;
    expect(answered.status).toBe(200);
    expect(answered.body).toEqual(coordinationRefusal(7, "coordination_session_not_live"));
    await target.settled();

    // A stale notifications/cancelled and notifications/initialized on the closed handle: 409 at mint, before any SDK pair.
    const connect = vi.spyOn(Server.prototype, "connect");
    for (const body of [cancelled(7), initialized]) {
      const stale = await w.exchange(body, { handle: secret });
      expect(stale.status, body.method).toBe(409);
      expect(stale.body, body.method).toEqual(notificationConflict("coordination_session_not_live"));
      expect(w.mints.at(-1), body.method).toEqual({ kind: "active", secret, refusal: "coordination_session_not_live" });
    }
    // A malformed notification is no notification: the same stale handle keeps the 401.
    const malformed = await w.exchange({ ...cancelled(7), jsonrpc: "1.0" }, { handle: secret });
    expect(malformed.status).toBe(401);
    expect(malformed.body).toEqual(httpRefusal("unauthenticated", 401, "coordination_session_not_live", "reauthenticate"));
    // A request with an ID, and DELETE, keep their own answers.
    expect((await w.exchange(ping(9), { handle: secret })).body).toEqual(coordinationRefusal(9, "coordination_session_not_live"));
    expect((await w.exchange(undefined, { method: "DELETE", handle: secret })).status).toBe(200);
    expect(connect).not.toHaveBeenCalled();
    // Only the target's start and settlement records: no notification is qualifying use.
    expect(w.activities()).toHaveLength(2);
  });

  it("a disconnected request keeps its registration and its lease until its handler settles", async () => {
    const w = await world();
    const { secret } = await w.open();
    const held = w.arm("project.status", "final");
    const target = w.send(statusCall(7), { handle: secret, label: "target" });
    await held.reached;
    let done = false;
    void target.settled().then(() => { done = true; });
    const from = w.trace.length;
    target.request.destroy();
    await expect(target.reply).rejects.toThrow();
    await target.closed();
    expect(held.aborted()).toBe(true);
    // Still the owner of its typed ID in that session.
    expect((await w.exchange(statusCall(7), { handle: secret })).body).toEqual(httpRefusal("invalid_request", 400, "duplicate_request_id"));
    expect(done).toBe(false);
    expect(w.releases(from)).toHaveLength(1);
    held.resume();
    await target.settled();
    expect(done).toBe(true); expect(w.releases(from)).toHaveLength(2);
    expect((await w.exchange(statusCall(7), { handle: secret })).body.result.isError).toBeUndefined();
  });

  it("an accepted thread survives cancellation, DELETE and disconnect during its held release: never rolled back, never replayed, labeled committed", async () => {
    const w = await world();
    const one = await w.open();
    const ids = async () => (await w.f.threads()).map(row => row.id);

    // Cancelled while its buffered answer is staged: the runner stops waiting at the abort, the effect stands.
    const staging = w.arm("knowledge.create_thread", "stage");
    const first = w.send(threadCall("k-1", 11), { handle: one.secret, label: "first" });
    await staging.reached;
    expect(await ids()).toHaveLength(1);
    expect((await w.exchange(cancelled(11), { handle: one.secret })).status).toBe(202);
    expect(staging.aborted()).toBe(true);
    const answered = await first.reply;
    expect(answered.status).toBe(200); expect(answered.headers["retry-after"]).toBeUndefined();
    expect(answered.body).toEqual({ jsonrpc: "2.0", id: 11,
      error: { code: -32000, message: "request_cancelled", data: { category: "unavailable", status: 503, reason: "request_cancelled", retry: "none", effect: "committed" } } });
    await first.settled();
    staging.resume();
    const [thread1] = await ids();
    const replay1 = await w.exchange(threadCall("k-1", 12), { handle: one.secret });
    expect(replay1.body.result.isError).toBeUndefined();
    expect(replay1.body.result.structuredContent.thread.id).toBe(thread1);
    expect(await ids()).toEqual([thread1]);

    // Closed while staged: the final phase refuses under the closed binding; the thread is not rolled back.
    const closing = w.arm("knowledge.create_thread", "stage");
    const second = w.send(threadCall("k-2", 13), { handle: one.secret, label: "second" });
    await closing.reached;
    expect(await ids()).toHaveLength(2);
    expect((await w.exchange(undefined, { method: "DELETE", handle: one.secret })).status).toBe(200);
    expect(closing.aborted()).toBe(false);
    closing.resume();
    const refused = await second.reply;
    expect(refused.body).toEqual({ jsonrpc: "2.0", id: 13,
      error: { code: -32000, message: "coordination_session_not_live", data: { category: "unauthenticated", status: 401, reason: "coordination_session_not_live", retry: "none", effect: "committed" } } });
    await second.settled();
    const thread2 = (await ids()).find(id => id !== thread1);
    // The retained result answers a replay without a session: no second effect.
    const replay2 = await w.exchange(threadCall("k-2", 14), {});
    expect(replay2.body.result.structuredContent.thread.id).toBe(thread2);
    expect(await ids()).toHaveLength(2);

    // Disconnected while staged: the request settles without waiting for the abandoned stage; the effect and its record stand.
    const two = await w.open();
    const leaving = w.arm("knowledge.create_thread", "stage");
    const third = w.send(threadCall("k-3", 15), { handle: two.secret, label: "third" });
    await leaving.reached;
    third.request.destroy();
    await expect(third.reply).rejects.toThrow();
    await third.closed(); await third.settled();
    expect(leaving.aborted()).toBe(true);
    leaving.resume();
    expect(await ids()).toHaveLength(3);
    const records = await w.f.records();
    expect(records).toHaveLength(3);
    expect(records.every(record => record.endsWith(" completed"))).toBe(true);
    const thread3 = (await ids()).find(id => id !== thread1 && id !== thread2);
    const replay3 = await w.exchange(threadCall("k-3", 16), { handle: two.secret });
    expect(replay3.body.result.structuredContent.thread.id).toBe(thread3);
    expect(await ids()).toHaveLength(3);
  });
});
