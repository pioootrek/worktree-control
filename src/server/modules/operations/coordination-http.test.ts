// test-tier: heavy (network listeners, durable SQLite stores)
import { createServer, request as httpRequest, type IncomingMessage, type OutgoingHttpHeaders, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import {
  createOperationsHttp, type OperationsCoordinationLease, type OperationsCoordinationPresentation, type OperationsHttpRuntime, type OperationsMintResult,
} from "@/server/transports/operations-http";
import { OperationError, publicError } from "./errors";
import { knowledgeFixture, type KnowledgeFixture } from "./knowledge-writes-fixture";

/**
 * D1c-2 on the HTTP operations adapter: `coordination.open`, `renew` and
 * `close` and bound ordinary requests through the real composition (registry,
 * runner, verifiers, retention, the coordination store and its budget) on the
 * API listener, a unix listener mounted on a real socket and the worker
 * listener. Token mode: the API caller is the installation token, the unix
 * caller the local operator. A recording wrapper around the real mint shows
 * which presentation reached the runtime and when each lease was used and
 * released; it never changes an answer unless a test says so.
 */
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
});

const ORIGIN = "https://controller.test";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
const OPERATOR = /^[0-9a-f]{64}\.token\.(?:0|[1-9][0-9]*)$/;
type Listener = "api" | "unix" | "worker";
type Reply = { status: number; body: Record<string, unknown>; text: string; headers: IncomingMessage["headers"] };
type Row = Record<string, unknown>;
type Supported = Extract<OperationsHttpRuntime, { supported: true }>;
type MintArgs = Parameters<Supported["mint"]>;
interface MintCall { listener: string; kind: OperationsCoordinationPresentation["kind"] | null; secret: boolean; operator: string | undefined; arity: number }
/** Replaces the real mint's answer, for the lease-guard and retry-guidance cases. */
type Transform = (minted: OperationsMintResult, presentation: OperationsCoordinationPresentation | undefined) => OperationsMintResult;

const invalidPresentation = { error: { category: "unauthenticated", status: 401, reason: "invalid_coordination_presentation" } };

async function world(options: { transform?: Transform } = {}) {
  const f = await knowledgeFixture("token"); fixtures.push(f);
  const composed = buildOperationsRuntime(f.runtimeOptions());
  if (!composed.supported) throw new Error("expected a supported mode");
  const calls: MintCall[] = [];
  /** Lease events and response completions, in the order they happened. */
  const trace: string[] = [];
  const counts = { work: 0, resolve: 0 };
  const providerHeaders: string[] = [];
  const recorded = (lease: OperationsCoordinationLease): OperationsCoordinationLease => Object.freeze({
    sessionId: lease.sessionId, generation: lease.generation, operatorBinding: lease.operatorBinding,
    activity: (signal?: AbortSignal) => { trace.push(signal === undefined ? "activity" : "activity:signal"); return lease.activity(signal); },
    release: () => { trace.push("release"); lease.release(); },
  });
  const counted = <A extends unknown[], R>(call: (...args: A) => R) => (...args: A): R => { counts.work++; return call(...args); };
  const runtime: OperationsHttpRuntime = {
    ...composed,
    mint: async (...args: MintArgs) => {
      const [listener, presented, session, admission, presentation, operator] = args;
      calls.push({ listener, kind: presentation?.kind ?? null, secret: presentation !== undefined && "secret" in presentation, operator, arity: args.length });
      const minted: OperationsMintResult = presentation === undefined
        ? await composed.mint(listener, presented, session, admission)
        : await composed.mint(listener, presented, session, admission, presentation, operator);
      const answer = options.transform ? options.transform(minted, presentation) : minted;
      return answer.ok && answer.coordination ? { ...answer, coordination: recorded(answer.coordination) } : answer;
    },
    resolveSession: (headers, resolveOptions) => {
      counts.resolve++;
      headers.forEach(value => { providerHeaders.push(value); });
      return composed.resolveSession(headers, resolveOptions);
    },
    runner: {
      readRelease: counted(composed.runner.readRelease.bind(composed.runner)),
      queryRelease: counted(composed.runner.queryRelease.bind(composed.runner)),
      mutationRelease: counted(composed.runner.mutationRelease.bind(composed.runner)),
    } as unknown as Supported["runner"],
  };

  const servers = {} as Record<Listener, HttpServer>;
  const pending = new Set<Promise<void>>();
  const mount = async (listener: Listener, server: HttpServer, adapter: ReturnType<typeof createOperationsHttp>, listen: (done: () => void) => void) => {
    server.on("request", (request: IncomingMessage, response: ServerResponse) => {
      response.once("finish", () => { trace.push("finish"); });
      const work = adapter.handle(request, response);
      pending.add(work);
      const forget = () => { pending.delete(work); }; work.then(forget, forget);
    });
    await new Promise<void>(resolve => listen(resolve));
    cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); await Promise.allSettled([...pending]); });
    servers[listener] = server;
  };
  const originAllowed = (request: IncomingMessage) => request.headers.origin === undefined || request.headers.origin === ORIGIN;
  for (const listener of ["api", "worker"] as const) {
    const server = createServer();
    await mount(listener, server, createOperationsHttp({ runtime, listener, ...(listener === "api" ? { originAllowed } : {}) }),
      done => server.listen(0, "127.0.0.1", done));
  }
  const socketPath = join(f.root, "operations.sock");
  const unix = createServer();
  await mount("unix", unix, createOperationsHttp({ runtime, listener: "unix", externallyOwned: true }), done => unix.listen(socketPath, done));

  const replies: Reply[] = [];
  const send = (listener: Listener, path: string, body: string, headers: OutgoingHttpHeaders) => new Promise<Reply>((resolve, reject) => {
    const target = listener === "unix" ? { socketPath } : { host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port };
    const call = httpRequest({ ...target, path, method: "POST", headers }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        try {
          const reply = { status: response.statusCode!, headers: response.headers, text, body: JSON.parse(text || "null") as Record<string, unknown> };
          replies.push(reply); resolve(reply);
        } catch (cause) { reject(cause); }
      });
    });
    call.on("error", reject); call.end(body);
  });
  /** One request and its settlement: every adapter call it started has finished, its lease released. */
  const post = async (listener: Listener, operation: string, headers: OutgoingHttpHeaders = {}, input: unknown = {}) => {
    const reply = await send(listener, `/api/operations/${operation}`, JSON.stringify(input), {
      "Content-Type": "application/json",
      ...(listener === "unix" ? {} : { Authorization: `Bearer ${f.installationSecret}` }),
      ...headers,
    });
    await Promise.allSettled([...pending]);
    return reply;
  };
  const rows = () => f.admitted(() => f.database.prepare(
    "SELECT id,listener,path,installation_id,mode,policy_generation,first_used_at,last_activity_at,expires_at,closed_at FROM coordination_sessions ORDER BY id").all() as Row[]);
  /** A fresh session on `listener`: its secret, ID and the unix operator binding the adapter returned. */
  const open = async (listener: "api" | "unix", key?: string) => {
    const reply = await post(listener, "coordination.open", key === undefined ? {} : { "Idempotency-Key": key });
    expect(reply.status, reply.text).toBe(200);
    const secret = reply.body.secret as string, sessionId = reply.body.sessionId as string;
    expect(secret).toMatch(SECRET);
    expect(SECRET.exec(secret)![1]).toBe(sessionId);
    const operator = reply.headers["coordination-operator"];
    return { reply, secret, sessionId, operator: typeof operator === "string" ? operator : undefined };
  };
  const bound = (secret: string, operator?: string): OutgoingHttpHeaders => ({ "Coordination-Session": secret, ...(operator === undefined ? {} : { "Coordination-Operator": operator }) });
  return { f, composed, runtime, calls, trace, counts, providerHeaders, replies, post, rows, open, bound };
}
type World = Awaited<ReturnType<typeof world>>;

/** The lease events and response completions recorded since `from`. */
function settledTail(w: World, from: number): string[] { return w.trace.slice(from); }

describe("coordination open, renew and close on the HTTP adapter", () => {
  it("API open delivers the secret once in the body without Coordination-Operator; a keyed replay is the receipt alone", async () => {
    const w = await world();
    const first = await w.open("api", "open-1");
    expect(Object.keys(first.reply.body).sort()).toEqual(["expiresAt", "secret", "sessionId"]);
    expect(first.sessionId).toMatch(UUID);
    expect(first.operator).toBeUndefined();
    const replay = await w.post("api", "coordination.open", { "Idempotency-Key": "open-1" });
    expect(replay.status, replay.text).toBe(200);
    expect(replay.body).toEqual({ sessionId: first.sessionId });
    expect(replay.headers["coordination-operator"]).toBeUndefined();
    expect(replay.text).not.toContain(first.secret);
    const stored = await w.rows();
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: first.sessionId, listener: "api", first_used_at: null, closed_at: null });
    // Each open reached mint with an `open` presentation and nothing else; neither recorded qualifying use.
    expect(w.calls.map(call => [call.kind, call.secret, call.operator])).toEqual([["open", false, undefined], ["open", false, undefined]]);
    expect(w.trace.filter(event => event.startsWith("activity"))).toEqual([]);
    expect(w.trace.filter(event => event === "release")).toHaveLength(2);
  });

  it("renew needs the session header, extends without qualifying use and keeps the identity", async () => {
    const w = await world();
    const { secret, sessionId } = await w.open("api");
    const missing = await w.post("api", "coordination.renew");
    expect(missing).toMatchObject({ status: 401, body: invalidPresentation });
    w.f.clock.now += 1_000;
    const from = w.trace.length;
    const renewed = await w.post("api", "coordination.renew", w.bound(secret));
    expect(renewed.status, renewed.text).toBe(200);
    expect(Object.keys(renewed.body).sort()).toEqual(["expiresAt", "sessionId"]);
    expect(renewed.body.sessionId).toBe(sessionId);
    expect(renewed.text).not.toContain(secret);
    expect(w.calls.at(-1)).toMatchObject({ kind: "active", secret: true, operator: undefined });
    expect(settledTail(w, from).filter(event => event.startsWith("activity"))).toEqual([]);
    expect((await w.rows())[0]).toMatchObject({ id: sessionId, first_used_at: null, closed_at: null });
  });

  it("own close returns the terminal result, a repeat close the same one, and the closed secret binds nothing", async () => {
    const w = await world();
    const { secret, sessionId } = await w.open("api");
    const missing = await w.post("api", "coordination.close");
    expect(missing).toMatchObject({ status: 401, body: invalidPresentation });
    w.f.clock.now += 1_000;
    const closed = await w.post("api", "coordination.close", w.bound(secret));
    expect(closed.status, closed.text).toBe(200);
    expect(Object.keys(closed.body).sort()).toEqual(["closedAt", "sessionId"]);
    expect(closed.body.sessionId).toBe(sessionId);
    expect(w.calls.at(-1)).toMatchObject({ kind: "close", secret: true });
    const repeat = await w.post("api", "coordination.close", w.bound(secret));
    expect(repeat.status, repeat.text).toBe(200);
    expect(repeat.body).toEqual(closed.body);
    const before = await w.rows();
    for (const [operation, headers] of [["coordination.renew", w.bound(secret)], ["project.list", w.bound(secret)], ["session.describe", w.bound(secret)]] as const) {
      const refused = await w.post("api", operation, headers);
      expect(refused.status, `${operation} ${refused.text}`).toBe(401);
      expect((refused.body.error as { category: string }).category).toBe("unauthenticated");
      expect(refused.text).not.toContain(secret);
    }
    expect(await w.rows()).toEqual(before);
    // The unbound path is unaffected.
    expect((await w.post("api", "project.list")).status).toBe(200);
  });
});

describe("bound ordinary requests", () => {
  it("record qualifying use at start and settlement, answer exactly as unbound, and release the lease once after the response", async () => {
    const w = await world();
    const unbound = await w.post("api", "project.list");
    expect(unbound.status, unbound.text).toBe(200);
    expect(w.calls.at(-1)).toEqual({ listener: "api", kind: null, secret: false, operator: undefined, arity: 4 });
    const { secret, sessionId } = await w.open("api");
    w.f.clock.now += 1_000;
    const from = w.trace.length, work = w.counts.work;
    const used = await w.post("api", "project.list", w.bound(secret));
    expect(used.status, used.text).toBe(200);
    expect(used.body).toEqual(unbound.body);
    expect(w.counts.work).toBe(work + 1);
    expect(w.calls.at(-1)).toMatchObject({ listener: "api", kind: "active", secret: true, operator: undefined, arity: 6 });
    const tail = settledTail(w, from);
    expect(tail.filter(event => event !== "finish")).toEqual(["activity:signal", "activity", "release"]);
    expect(tail.indexOf("finish")).toBeGreaterThanOrEqual(0);
    expect(tail.indexOf("finish")).toBeLessThan(tail.indexOf("release"));
    const [row] = await w.rows();
    expect(row).toMatchObject({ id: sessionId, closed_at: null });
    expect(row!.first_used_at).not.toBeNull();
    expect(row!.last_activity_at).not.toBeNull();
    // An unbound request after it writes nothing and takes no lease.
    const rows = await w.rows(), events = w.trace.length;
    expect((await w.post("api", "project.list")).body).toEqual(unbound.body);
    expect(await w.rows()).toEqual(rows);
    expect(w.trace.slice(events).filter(event => event !== "finish")).toEqual([]);
  });

  it("session.describe with a presentation is no qualifying use", async () => {
    const w = await world();
    const { secret, sessionId } = await w.open("api");
    const from = w.trace.length;
    const described = await w.post("api", "session.describe", w.bound(secret));
    expect(described.status, described.text).toBe(200);
    expect(described.text).not.toContain(secret);
    expect(settledTail(w, from).filter(event => event !== "finish")).toEqual(["release"]);
    expect((await w.rows())[0]).toMatchObject({ id: sessionId, first_used_at: null });
  });

  it("an expired presentation is refused, its exact row removed, and nothing runs", async () => {
    const w = await world();
    const { secret } = await w.open("api");
    // Past the 120-second first-use deadline of a never-used session.
    w.f.clock.now += 121_000;
    const work = w.counts.work;
    const refused = await w.post("api", "project.list", w.bound(secret));
    expect(refused.status, refused.text).toBe(401);
    expect(w.counts.work).toBe(work);
    expect(await w.rows()).toEqual([]);
    expect((await w.post("api", "project.list")).status).toBe(200);
  });
});

describe("presentation faults are refused before mint, the body and any session write", () => {
  it("refuses duplicate, unexpected, missing, cross-surface and worker presentations", async () => {
    const w = await world();
    const api = await w.open("api"), unix = await w.open("unix");
    expect(unix.operator).toMatch(OPERATOR);
    const before = await w.rows(), calls = w.calls.length, work = w.counts.work;
    const cases: Array<[Listener, string, OutgoingHttpHeaders]> = [
      ["api", "coordination.open", w.bound(api.secret)],
      ["api", "coordination.renew", {}],
      ["api", "coordination.close", {}],
      ["api", "project.list", { "Coordination-Session": [api.secret, api.secret] }],
      ["api", "coordination.renew", { "Coordination-Session": [api.secret, api.secret] }],
      ["api", "project.list", { "Mcp-Session-Id": api.secret }],
      ["api", "project.list", { ...w.bound(api.secret), "Mcp-Session-Id": "handle" }],
      ["api", "project.list", w.bound(api.secret, unix.operator)],
      ["api", "coordination.open", { "Coordination-Operator": unix.operator! }],
      ["worker", "session.describe", w.bound(api.secret)],
      ["worker", "session.describe", { "Coordination-Operator": unix.operator! }],
      ["unix", "project.list", w.bound(unix.secret)],
      ["unix", "project.list", { "Coordination-Operator": unix.operator! }],
      ["unix", "coordination.open", { "Coordination-Operator": unix.operator! }],
      ["unix", "coordination.open", w.bound(unix.secret, unix.operator)],
      ["unix", "coordination.renew", {}],
      ["unix", "project.list", w.bound(unix.secret, "not-a-binding")],
      ["unix", "project.list", { "Coordination-Session": unix.secret, "Coordination-Operator": [unix.operator!, unix.operator!] }],
    ];
    for (const [listener, operation, headers] of cases) {
      const reply = await w.post(listener, operation, headers);
      expect(reply, `${listener} ${operation} ${JSON.stringify(Object.keys(headers))}`).toMatchObject({ status: 401, body: invalidPresentation });
      expect(reply.headers["coordination-operator"]).toBeUndefined();
      expect(reply.text).not.toContain(api.secret);
      expect(reply.text).not.toContain(unix.secret);
    }
    expect(w.calls.length).toBe(calls);
    expect(w.counts.work).toBe(work);
    expect(await w.rows()).toEqual(before);
  });

  it("origin and transport preconditions come first: a forbidden origin never reaches mint or the session", async () => {
    const w = await world();
    const { secret } = await w.open("api");
    const before = await w.rows(), calls = w.calls.length;
    const forbidden = await w.post("api", "project.list", { ...w.bound(secret), Origin: "https://elsewhere.test" });
    expect(forbidden).toMatchObject({ status: 403, body: { error: { category: "forbidden", reason: "origin_forbidden" } } });
    const duplicateType = await w.post("api", "project.list", { ...w.bound(secret), "Content-Type": ["application/json", "application/json"] });
    expect(duplicateType.status).toBe(400);
    const wrongType = await w.post("api", "project.list", { ...w.bound(secret), "Content-Type": "text/plain" });
    expect(wrongType.status).toBe(400);
    expect(w.calls.length).toBe(calls);
    expect(await w.rows()).toEqual(before);
  });

  it("takes the secret from the header alone: a secret in JSON is invalid input and creates nothing", async () => {
    const w = await world();
    const { secret } = await w.open("api");
    const before = await w.rows();
    const smuggled = await w.post("api", "coordination.open", {}, { secret });
    expect(smuggled.status).toBe(400);
    expect((smuggled.body.error as { category: string }).category).toBe("invalid_request");
    expect(smuggled.text).not.toContain(secret);
    const renewal = await w.post("api", "coordination.renew", {}, { secret });
    expect(renewal).toMatchObject({ status: 401, body: invalidPresentation });
    expect(await w.rows()).toEqual(before);
    expect(w.counts.resolve).toBe(0);
    expect(w.providerHeaders.some(value => value.includes("wcs_"))).toBe(false);
  });
});

describe("wrong listener and binding", () => {
  it("an API session never binds on unix and a unix session never binds on the API", async () => {
    const w = await world();
    const api = await w.open("api"), unix = await w.open("unix");
    const before = await w.rows(), work = w.counts.work;
    const onUnix = await w.post("unix", "project.list", w.bound(api.secret, unix.operator));
    expect(onUnix.status, onUnix.text).toBe(401);
    const onApi = await w.post("api", "project.list", w.bound(unix.secret));
    expect(onApi.status, onApi.text).toBe(401);
    expect(w.counts.work).toBe(work);
    expect(await w.rows()).toEqual(before);
  });

  it("unix open returns the trusted Coordination-Operator once; a replay carries none; bound requests need the exact binding", async () => {
    const w = await world();
    const opened = await w.open("unix", "unix-open");
    const [row] = await w.rows();
    expect(row).toMatchObject({ id: opened.sessionId, listener: "unix", path: "operator_unix", mode: "token" });
    expect(opened.operator).toBe(`${String(row!.installation_id)}.token.${String(row!.policy_generation)}`);
    expect(w.calls.at(-1)).toMatchObject({ listener: "unix", kind: "open", operator: undefined });
    const replay = await w.post("unix", "coordination.open", { "Idempotency-Key": "unix-open" });
    expect(replay.status, replay.text).toBe(200);
    expect(replay.body).toEqual({ sessionId: opened.sessionId });
    expect(replay.headers["coordination-operator"]).toBeUndefined();

    const policy = Number(row!.policy_generation);
    const wrong = [
      `${String(row!.installation_id)}.token.${policy + 1}`,
      `${"0".repeat(64)}.token.${policy}`,
      `${String(row!.installation_id)}.open.${policy}`,
    ];
    const work = w.counts.work;
    for (const operator of wrong) {
      const refused = await w.post("unix", "project.list", w.bound(opened.secret, operator));
      expect(refused.status, `${operator} ${refused.text}`).toBe(401);
      expect(refused.headers["coordination-operator"]).toBeUndefined();
    }
    expect(w.counts.work).toBe(work);
    expect((await w.rows())[0]).toMatchObject({ first_used_at: null });

    w.f.clock.now += 1_000;
    const used = await w.post("unix", "project.list", w.bound(opened.secret, opened.operator));
    expect(used.status, used.text).toBe(200);
    expect(used.headers["coordination-operator"]).toBeUndefined();
    expect(w.calls.at(-1)).toMatchObject({ listener: "unix", kind: "active", operator: opened.operator });
    expect((await w.rows())[0]!.first_used_at).not.toBeNull();
    const closed = await w.post("unix", "coordination.close", w.bound(opened.secret, opened.operator));
    expect(closed.status, closed.text).toBe(200);
    expect(closed.headers["coordination-operator"]).toBeUndefined();
  });
});

describe("lease guards", () => {
  it("refuses a presented request whose mint returned no lease, before any work and without a session", async () => {
    const w = await world({ transform: (minted, presentation) => {
      if (!minted.ok || presentation === undefined) return minted;
      minted.coordination?.release();
      return { ok: true, context: minted.context };
    } });
    const work = w.counts.work;
    const open = await w.post("api", "coordination.open");
    expect(open).toMatchObject({ status: 500, body: { error: { category: "internal", reason: "coordination_lease_missing" } } });
    expect(open.text).not.toMatch(/wcs_/);
    expect(w.counts.work).toBe(work);
    expect(await w.rows()).toEqual([]);
    expect((await w.post("api", "project.list")).status).toBe(200);
  });

  it("gives back at once a lease returned for an unbound request, which then answers unchanged", async () => {
    const events: string[] = [];
    const stray: OperationsCoordinationLease = {
      sessionId: null, generation: null, operatorBinding: null,
      activity: async () => { events.push("activity"); },
      release: () => { events.push("release"); },
    };
    const w = await world({ transform: (minted, presentation) => minted.ok && presentation === undefined ? { ...minted, coordination: stray } : minted });
    const reply = await w.post("api", "project.list");
    expect(reply.status, reply.text).toBe(200);
    expect(events).toEqual(["release"]);
  });

  it("a failed start of qualifying use refuses before any work; a failed settlement is best effort", async () => {
    let failures: Array<"start" | "settlement"> = [];
    const w = await world({ transform: (minted, presentation) => {
      if (!minted.ok || !minted.coordination || presentation?.kind !== "active") return minted;
      const lease = minted.coordination;
      let calls = 0;
      return { ...minted, coordination: {
        sessionId: lease.sessionId, generation: lease.generation, operatorBinding: lease.operatorBinding,
        activity: async (signal?: AbortSignal) => {
          const phase = calls++ === 0 ? "start" : "settlement";
          if (failures.includes(phase)) throw new OperationError("unauthenticated", "coordination_session_not_live");
          return lease.activity(signal);
        },
        release: () => { lease.release(); },
      } };
    } });
    const { secret } = await w.open("api");
    w.f.clock.now += 1_000;
    failures = ["start"];
    const work = w.counts.work, from = w.trace.length;
    const refused = await w.post("api", "project.list", w.bound(secret));
    expect(refused).toMatchObject({ status: 401, body: { error: { category: "unauthenticated", reason: "coordination_session_not_live" } } });
    expect(w.counts.work).toBe(work);
    expect(settledTail(w, from).filter(event => event !== "finish")).toEqual(["activity:signal", "release"]);
    expect((await w.rows())[0]).toMatchObject({ first_used_at: null });
    failures = ["settlement"];
    const answered = await w.post("api", "project.list", w.bound(secret));
    expect(answered.status, answered.text).toBe(200);
    expect(w.counts.work).toBe(work + 1);
    expect((await w.rows())[0]!.first_used_at).not.toBeNull();
  });

  it("writes a mint refusal's bounded retry guidance and ignores unbounded guidance", async () => {
    let retryAfterSeconds = 7;
    const w = await world({ transform: (minted, presentation) => {
      if (presentation === undefined) return minted;
      if (minted.ok) minted.coordination?.release();
      return { ok: false, error: publicError(new OperationError("busy", "coordination_capacity", { retry: "retry" })), retryAfterSeconds };
    } });
    const guided = await w.post("api", "coordination.open");
    expect(guided).toMatchObject({ status: 503, body: { error: { category: "busy", reason: "coordination_capacity" } } });
    expect(guided.headers["retry-after"]).toBe("7");
    retryAfterSeconds = 10 ** 9;
    const unbounded = await w.post("api", "coordination.open");
    expect(unbounded.headers["retry-after"]).toBe("1");
    expect(await w.rows()).toEqual([]);
  });
});

describe("secret hygiene", () => {
  it("only a fresh open's body carries a secret; no other answer, log line or provider header does", async () => {
    const w = await world();
    const api = await w.open("api"), unix = await w.open("unix");
    w.f.clock.now += 1_000;
    await w.post("api", "project.list", w.bound(api.secret));
    await w.post("api", "coordination.renew", w.bound(api.secret));
    await w.post("api", "project.list", { "Coordination-Session": [api.secret, api.secret] });
    await w.post("unix", "project.list", w.bound(unix.secret, unix.operator));
    await w.post("api", "coordination.close", w.bound(api.secret));
    await w.post("api", "project.list", w.bound(api.secret));
    const fresh = new Set([api.reply, unix.reply]);
    for (const reply of w.replies.filter(each => !fresh.has(each))) {
      expect(reply.text).not.toMatch(/wcs_/);
      expect(JSON.stringify(reply.headers)).not.toMatch(/wcs_/);
    }
    expect(JSON.stringify(w.f.logs.lines)).not.toMatch(/wcs_/);
    expect(w.providerHeaders.some(value => value.includes("wcs_"))).toBe(false);
  });
});
