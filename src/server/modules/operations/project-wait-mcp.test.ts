// test-tier: heavy (network listeners, SQLite stores, MCP SDK server)
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { STATUS_WAIT_CLOSED, StatusWaitPool } from "@/server/modules/status";
import { createOperationsMcp, MCP_SESSION_HEADER } from "@/server/transports/operations-mcp";
import type { OperationsHttpRuntime } from "@/server/transports/operations-http";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { PROJECT_WAIT_MAX_MS } from "@/shared/contracts/project-wait";
import { iso, NOW } from "./adapters/credential-verifier-fixture";
import { answer, knowledgeFixture, type GrantRows, type KnowledgeFixture } from "./knowledge-writes-fixture";
import { MAX_PROJECT_REGISTRATIONS } from "./project-reads";
import { PROJECT_WAIT_MAX_WAITERS } from "./project-wait";
import { addRegistration, storedCredentials } from "../../../../tests/support/stored-state";

/**
 * D3-3c `project_wait` on `/mcp/operations` through the real composition:
 * `buildOperationsRuntime` over a real SQLite store (better-auth mode, agent
 * tokens with project grants), the real runner and its `waitRelease`, the
 * real MCP adapter with its SDK server pair per request, and a real
 * `StatusWaitPool`. Raw HTTP plays the client, so each request has a label,
 * a server-side close and a count of its network writes (`writeHead`).
 *
 * Controls, never sleeps:
 *
 * - Only the pool's sampling interval is simulated (`setInterval`); `sample()`
 *   advances it by one period. Every other timer is real: a timeout case
 *   asks for `timeoutMs: 1`, whose answer does not depend on when it fires.
 * - The pool is passed through a recording wrapper: each `openProject` is
 *   recorded with its outcome, and `read(n)` resolves once the wait asked the
 *   pool for its n-th wakeup. The first is answered at once; every later one
 *   parks in the real pool until a sample, so `read(2)` means "parked".
 * - A stage hold wraps the adapter's `stage` of `waitRelease`: the real stage
 *   runs first (the SDK has buffered the answer, nothing is written), then the
 *   hold waits before the runner's final admitted phase. It records the staged
 *   answer and whether the request's own signal was aborted.
 *
 * The fixture clock is the runtime clock: it measures each request's release
 * deadline (its start plus 10 s plus the wait) and the coordination session's
 * lifetime, and a case that expires a session moves it 5 s, inside that budget.
 */
const fixtures: KnowledgeFixture[] = [];
const cleanups: (() => unknown | Promise<unknown>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean();
  for (const f of fixtures.splice(0)) f.cleanup();
  vi.useRealTimers();
});

/** The pool's sampling period (`status-wait-pool.ts`). */
const SAMPLE_MS = 1_000;
/** A coordination session's absolute lifetime (`coordination-session-queries.ts`). */
const LIFETIME_MS = 28_800_000;
/** Renewal spacing, inside the one-hour idle deadline, while a session is walked to the end of its lifetime. */
const RENEW_MS = 3_000_000;
/** The longest wait the contract accepts: a parked wait ends by a sample or by its caller, never by this timeout. */
const PARKED_MS = PROJECT_WAIT_MAX_MS;

const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account, role) => {
    if (role) database.prepare("DELETE FROM account_grants WHERE account_id=? AND role=?").run(account, role);
    else database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account);
  },
};

const call = (name: string, args: object, id: string | number) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
const initialize = (id: number) => ({ jsonrpc: "2.0", id, method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "project-wait-mcp", version: "1" } } });
const ping = (id: number) => ({ jsonrpc: "2.0", id, method: "ping" });
const cancelled = (requestId: number) => ({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId, reason: "test" } });
/** A refusal as the adapter writes it after engagement: JSON-RPC -32000 over HTTP 200 for the request's ID. */
const rpcError = (id: string | number, error: PublicOperationError) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: error.reason, data: error } });
const errors = Object.freeze({
  payloadChanged: answer("conflict", 409, "release_payload_changed", "none", null),
  hidden: answer("not_found", 404, "resource_not_found", "none", null),
  credentialGone: answer("unauthenticated", 401, "credential_no_longer_valid", "reauthenticate", null),
  notLive: answer("unauthenticated", 401, "coordination_session_not_live", "reauthenticate", null),
  sessionChanged: answer("unauthenticated", 401, "coordination_session_changed", "reauthenticate", null),
  cancelled: answer("unavailable", 503, "request_cancelled", "retry", null),
  busy: answer("busy", 503, "too_many_waiters", "retry", null),
  unavailable: answer("unavailable", 503, "wait_unavailable", "retry", null),
  tooLarge: answer("payload_too_large", 413, "response_too_large", "none", null),
});

// The wire payload is unknown JSON; each case checks the fields it relies on.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Reply = { status: number; headers: IncomingMessage["headers"]; text: string; body: any };
type Row = Record<string, unknown>;
type Supported = Extract<OperationsHttpRuntime, { supported: true }>;
/** A caller: an agent's token, and the coordination handle of one of its sessions when bound. */
interface Who { readonly agent: string; readonly credential: string; readonly handle?: string }
interface Sent { readonly label: string; readonly request: ClientRequest; readonly reply: Promise<Reply>; settled(): Promise<void>; closed(): Promise<void> }
/** One `openProject` of the pool, as the wrapper saw it. */
interface Opened {
  readonly projectId: string;
  readonly outcome: "open" | "busy" | "closed";
  /** Wakeups asked of the pool so far. */
  reads: number;
  /** Whether the wait gave its source back (`return()`). */
  returned: boolean;
  /** Resolves once the wait asked for its `count`-th wakeup. */
  read(count: number): Promise<void>;
}
interface Hold {
  /** The staged answer, after the adapter buffered it. */
  readonly reached: Promise<Record<string, unknown>>;
  resume(): void;
  /** Whether the held request's own signal was aborted. */
  aborted(): boolean;
}
interface Held { reach(value: Record<string, unknown>): void; readonly resumed: Promise<void>; resume(): void; signal?: AbortSignal }

/** `limits`: the adapter's own, such as a tighter `responseBytes`; the defaults otherwise. */
async function world(limits?: Parameters<typeof createOperationsMcp>[0]["limits"]) {
  // Only the pool's sampling interval is simulated; request timers, body reads and wait timeouts stay real.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const f = await knowledgeFixture("better-auth", { grants }); fixtures.push(f);
  const pool = new StatusWaitPool();
  cleanups.push(() => { pool.close(); });

  const opens: Opened[] = [];
  const opening: ((opened: Opened) => void)[] = [];
  const recordOpen = (projectId: string, outcome: Opened["outcome"]) => {
    const waiting: { count: number; reach: () => void }[] = [];
    const opened: Opened = {
      projectId, outcome, reads: 0, returned: false,
      read: count => opened.reads >= count ? Promise.resolve() : new Promise<void>(resolve => { waiting.push({ count, reach: resolve }); }),
    };
    opens.push(opened);
    for (const notify of opening.splice(0)) notify(opened);
    const counted = () => {
      opened.reads += 1;
      for (const waiter of waiting.filter(item => opened.reads >= item.count)) { waiting.splice(waiting.indexOf(waiter), 1); waiter.reach(); }
    };
    return { opened, counted };
  };
  // A pass-through of the real pool: the same epoch, slots, limits and wakeups; it only records what the wait asks.
  const waitPool = {
    epoch: pool.epoch,
    openProject(projectId: string, sessionKey: string): AsyncIterableIterator<void> | "busy" | "closed" {
      const source = pool.openProject(projectId, sessionKey);
      const { opened, counted } = recordOpen(projectId, typeof source === "string" ? source : "open");
      if (typeof source === "string") return source;
      const real: AsyncIterableIterator<void> = source;
      const iterator: AsyncIterableIterator<void> = {
        // The real pool registers the read first, so a case resumed by `read(n)` finds it parked.
        next() { const read = real.next(); counted(); return read; },
        return() {
          opened.returned = true;
          return real.return ? real.return() : Promise.resolve({ done: true as const, value: undefined });
        },
        [Symbol.asyncIterator]() { return iterator; },
      };
      return iterator;
    },
  };
  const options = f.runtimeOptions();
  const composed = buildOperationsRuntime({ ...options, projectReads: { ...options.projectReads, waitPool } });
  if (!composed.supported) throw new Error("expected a supported mode");

  const armed: Held[] = [], taken: Held[] = [];
  /** Holds the next staged `project_wait` answer after the real stage, before the runner's final admitted phase. */
  const arm = (): Hold => {
    let reach!: (value: Record<string, unknown>) => void, resume!: () => void;
    const reached = new Promise<Record<string, unknown>>(resolve => { reach = resolve; });
    const resumed = new Promise<void>(resolve => { resume = resolve; });
    const held: Held = { reach, resumed, resume };
    armed.push(held);
    return { reached, resume, aborted: () => held.signal?.aborted === true };
  };
  type WaitOptions = { signal?: AbortSignal; stage?: (value: object) => Promise<void> };
  const runner = {
    readRelease: composed.runner.readRelease.bind(composed.runner),
    queryRelease: composed.runner.queryRelease.bind(composed.runner),
    mutationRelease: composed.runner.mutationRelease.bind(composed.runner),
    waitRelease: (operation: unknown, context: unknown, input: unknown, options: WaitOptions) => {
      const stage = options.stage;
      const delivered = stage === undefined ? options : { ...options, async stage(value: object) {
        // The real stage first: the SDK buffers the answer, and nothing is written.
        await Reflect.apply(stage, options, [value]);
        const held = armed.shift();
        if (!held) return;
        held.signal = options.signal; taken.push(held);
        held.reach(structuredClone(value) as Record<string, unknown>);
        await held.resumed;
      } };
      return Reflect.apply(composed.runner.waitRelease, composed.runner, [operation, context, input, delivered]) as Promise<unknown>;
    },
  } as unknown as Supported["runner"];
  const runtime: OperationsHttpRuntime = { ...composed, runner };

  const adapter = createOperationsMcp({ runtime, ...(limits === undefined ? {} : { limits }) });
  const handles = new Map<string, Promise<void>>(), closes = new Map<string, Promise<void>>(), writes = new Map<string, number>();
  const pending = new Set<Promise<void>>();
  const server = createServer((request, response) => {
    const label = String(request.headers["x-test-label"]);
    closes.set(label, new Promise<void>(resolve => { response.once("close", () => resolve()); }));
    writes.set(label, 0);
    // Counts this request's network writes; each write itself is unchanged.
    const writeHead = response.writeHead;
    response.writeHead = ((...args: unknown[]) => {
      writes.set(label, (writes.get(label) ?? 0) + 1);
      return Reflect.apply(writeHead, response, args) as ServerResponse;
    }) as unknown as ServerResponse["writeHead"];
    const work = adapter.handle(request, response);
    pending.add(work);
    const forget = () => { pending.delete(work); }; void work.then(forget, forget);
    handles.set(label, work);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  cleanups.push(async () => { adapter.stop(); await adapter.drain(); await Promise.allSettled([...pending]); });
  // Runs first: a hold left by a failing case must not keep the drain waiting.
  cleanups.push(() => { for (const held of [...armed.splice(0), ...taken.splice(0)]) held.resume(); });
  const port = () => (server.address() as AddressInfo).port;

  let sent = 0, ids = 100, ports = 0;
  const nextId = () => ++ids;
  /** One raw request of `who`; its handler's settlement is `settled()`, its server-side response close `closed()`. */
  const send = (message: unknown, who: Who, extra: { method?: "POST" | "DELETE"; label?: string } = {}): Sent => {
    const label = extra.label ?? `request-${++sent}`;
    const method = extra.method ?? "POST";
    const body = message === undefined ? undefined : JSON.stringify(message);
    const headers: OutgoingHttpHeaders = {
      ...(method === "POST" ? { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } : {}),
      Authorization: `Bearer ${who.credential}`,
      ...(who.handle === undefined ? {} : { "Mcp-Session-Id": who.handle }),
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
    const settled = () => handles.get(label) ?? Promise.reject(new Error(`no request ${label}`));
    const closed = () => closes.get(label) ?? Promise.reject(new Error(`no request ${label}`));
    return { label, request, reply, settled, closed };
  };
  /** One request to its settlement: the reply, then every adapter step of it. */
  const exchange = async (message: unknown, who: Who, extra: { method?: "POST" | "DELETE" } = {}) => {
    const one = send(message, who, extra);
    const reply = await one.reply;
    await one.settled();
    return reply;
  };
  /** Waits for a barrier; a reply that settles first fails the case at once instead of hanging it. */
  const until = <T>(barrier: Promise<T>, request: Sent): Promise<T> => {
    const early = request.reply.then(
      reply => { throw new Error(`answered before the barrier: ${reply.text}`); },
      (error: unknown) => { throw new Error(`failed before the barrier: ${String(error)}`); },
    );
    void early.catch(() => undefined);
    return Promise.race([barrier, early]);
  };
  const nextOpen = () => new Promise<Opened>(resolve => { opening.push(resolve); });

  /** An agent principal with an active token and reader grants on both projects unless `roles` says otherwise. */
  const agent = async (id: string, roles: ReadonlyArray<[role: string, projectId: string]> = [["reader", "project-a"], ["reader", "project-b"]]): Promise<Who> => {
    await f.agent(id, roles);
    return { agent: id, credential: f.agents.get(id)! };
  };
  /** A fresh coordination session of `who`, by raw initialize. */
  const session = async (who: Who): Promise<Who> => {
    const reply = await exchange(initialize(nextId()), { agent: who.agent, credential: who.credential });
    expect(reply.status, reply.text).toBe(200);
    const handle = reply.headers[MCP_SESSION_HEADER];
    if (typeof handle !== "string") throw new Error("initialize returned no handle");
    return { ...who, handle };
  };
  const wait = (projectId: string, cursor: string, timeoutMs?: number) => ({ projectId, cursor, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  /** A never-issued cursor: the immediate first answer with a fresh cursor and the first compact status page. */
  const observe = async (who: Who, projectId = "project-a") => {
    const reply = await exchange(call("project_wait", wait(projectId, "unobserved"), nextId()), who);
    const result = reply.body?.result?.structuredContent;
    if (result?.changed !== true) throw new Error(`expected an immediate answer: ${reply.text}`);
    return result;
  };
  /** A wait of one millisecond, to its answer. */
  const briefly = async (who: Who, cursor: string, projectId = "project-a") =>
    (await exchange(call("project_wait", wait(projectId, cursor, 1), nextId()), who)).body.result.structuredContent;
  /** A wait parked in the pool: opened, answered nothing at its first wakeup, and waiting for the next sample. */
  const park = async (who: Who, cursor: string, projectId = "project-a") => {
    const id = nextId();
    const opened$ = nextOpen();
    const request = send(call("project_wait", wait(projectId, cursor, PARKED_MS), id), who);
    const opened = await until(opened$, request);
    await until(opened.read(2), request);
    return { id, label: request.label, sent: request, opened };
  };
  /** One sampling period of the pool: every parked wait gets one wakeup. */
  const sample = () => { vi.advanceTimersByTime(SAMPLE_MS); };
  /**
   * First use now, then renewals every 50 minutes, so that the session's absolute lifetime ends 5 s after the
   * clock this leaves: a case may then expire it inside one request's budget.
   */
  const walkToLifetimeEnd = async (who: Who) => {
    expect((await exchange(call("session_describe", {}, nextId()), who)).body.result.isError).toBeUndefined();
    // Renewed at 50, 100, ... 450 minutes: the last one moves the deadline to the absolute lifetime.
    for (let at = NOW + RENEW_MS; at < NOW + LIFETIME_MS - 5_000; at += RENEW_MS) {
      f.clock.now = at;
      const id = nextId();
      expect((await exchange(ping(id), who)).body).toEqual({ jsonrpc: "2.0", id, result: {} });
    }
    f.clock.now = NOW + LIFETIME_MS - 5_000;
  };

  /** Registrations of `parent`, each with its own mapping version. */
  const registerMany = (parent: string, count: number) => f.admitted(() => Array.from({ length: count }, (_, index) => {
    const id = addRegistration(f.store, { name: `${parent}-registration-${index}`, repositoryPath: `/repo/${parent}/${index}`, port: 7_400 + ports++,
      executable: "node", args: ["server.js"] }).id;
    f.database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1").run();
    f.database.prepare("UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1) WHERE id=?").run(parent, id);
    return id;
  }));
  /** A project's name through the store's own project write (the next revision). */
  const rename = (projectId: string, name: string) => f.admitted(() => {
    const existing = f.store.getKnowledgeProject(projectId);
    if (!existing) throw new Error("no such project");
    f.store.saveKnowledgeProject({ ...existing, name, revision: existing.revision + 1, updatedAt: iso(NOW) }, "fixture");
  });
  const renameRegistration = (id: string, name: string) => f.admitted(() => { f.database.prepare("UPDATE projects SET name=? WHERE id=?").run(name, id); });
  /** Another launch command: a registration change that no compact status shows. */
  const relaunch = (id: string) => f.admitted(() => {
    f.store.updateProjectLaunch(id, { tlsMode: "off", tlsKeyPath: null, tlsCertPath: null, tlsCaPath: null, executable: "node", args: ["other.js"] }, "fixture");
  });
  const revokeCredential = (who: Who) => f.admitted(() => {
    expect(storedCredentials(f.store).revokeCredential(who.credential.slice(4, 40), iso(f.clock.now), "fixture")).toBe(true);
  });
  const rows = () => f.admitted(() => f.database.prepare("SELECT id, closed_at AS closedAt FROM coordination_sessions ORDER BY id").all() as Row[]);

  return {
    f, pool, opens, arm, send, exchange, until, nextId, agent, session, observe, briefly, park, sample, walkToLifetimeEnd,
    registerMany, rename, renameRegistration, relaunch, revokeCredential, rows,
    writes: (label: string) => writes.get(label),
  };
}
type Parked = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["park"]>>;

/** Ends a request's client side and waits for the server to see it close. */
async function disconnect(request: Sent): Promise<void> {
  request.request.destroy();
  await expect(request.reply).rejects.toThrow();
  await request.closed();
}

type Ending = "none" | "state" | "grant" | "credential" | "close" | "expire" | "invalidate" | "cancel" | "abort";
const endings: ReadonlyArray<{ ending: Ending; error: PublicOperationError | null }> = [
  // Positive control: the staged answer is the one written.
  { ending: "none", error: null },
  // The compact state changed: the staged cursor and status are stale.
  { ending: "state", error: errors.payloadChanged },
  { ending: "grant", error: errors.hidden },
  { ending: "credential", error: errors.credentialGone },
  { ending: "close", error: errors.notLive },
  // The absolute lifetime ends 5 s after the request started: the final phase observes the expiry.
  { ending: "expire", error: errors.notLive },
  // Another request observed that expiry first and removed the row: the binding names no session any more.
  { ending: "invalidate", error: errors.sessionChanged },
  { ending: "cancel", error: errors.cancelled },
  // The caller left: nothing is written.
  { ending: "abort", error: null },
];
const staging = (["change", "timeout"] as const).flatMap(kind => endings.map(ending => ({ kind, ...ending })));

describe("project_wait answers held in MCP staging (D3-3c)", () => {
  it.each(staging)("a $kind answer, then $ending before the final admitted phase", async ({ kind, ending, error }) => {
    const w = await world();
    const who = await w.session(await w.agent("agent-a"));
    if (ending === "expire" || ending === "invalidate") await w.walkToLifetimeEnd(who);
    const cursor: string = kind === "change" ? "unobserved" : (await w.observe(who)).cursor;
    const opens = w.opens.length;
    const hold = w.arm();
    const id = w.nextId();
    const sent = w.send(call("project_wait", { projectId: "project-a", cursor, ...(kind === "timeout" ? { timeoutMs: 1 } : {}) }, id), who);
    const staged = await w.until(hold.reached, sent);
    if (kind === "change") {
      expect(staged).toMatchObject({ projectId: "project-a", epoch: w.pool.epoch, retryAfterMs: 1_000, changed: true,
        status: { projectId: "project-a", name: "project-a", compact: true, registrations: [], registrationsTruncated: false } });
      expect(staged.cursor).not.toBe(cursor);
    } else {
      expect(staged).toEqual({ projectId: "project-a", epoch: w.pool.epoch, cursor, retryAfterMs: 2_000, changed: false });
    }

    switch (ending) {
      case "none": break;
      case "state": await w.rename("project-a", "renamed"); break;
      case "grant": await w.f.revoke(who.agent); break;
      case "credential": await w.revokeCredential(who); break;
      case "close": expect((await w.exchange(undefined, who, { method: "DELETE" })).status).toBe(200); break;
      case "expire": w.f.clock.now = NOW + LIFETIME_MS; break;
      case "invalidate": {
        w.f.clock.now = NOW + LIFETIME_MS;
        const other = w.nextId();
        expect((await w.exchange(ping(other), who)).body).toEqual(rpcError(other, errors.notLive));
        expect(await w.rows()).toEqual([]);
        break;
      }
      case "cancel": expect((await w.exchange(cancelled(id), who)).status).toBe(202); break;
      case "abort": await disconnect(sent); break;
    }
    // Only a cancellation or the caller's departure aborts the held request; every other ending waits for the final phase.
    expect(hold.aborted()).toBe(ending === "cancel" || ending === "abort");
    hold.resume();

    if (ending !== "abort") {
      const reply = await sent.reply;
      expect(reply.status).toBe(200);
      if (error === null) {
        expect(reply.body.error).toBeUndefined();
        expect(reply.body.id).toBe(id);
        expect(reply.body.result.isError).toBeUndefined();
        expect(reply.body.result.structuredContent).toEqual(staged);
        expect(JSON.parse(reply.body.result.content[0].text)).toEqual(staged);
      } else {
        // No cursor, epoch or status of the staged answer survives a refusal.
        expect(reply.body).toEqual(rpcError(id, error));
        expect(reply.text).not.toContain(staged.cursor as string);
        expect(reply.text).not.toContain(w.pool.epoch);
        if (error.retry === "retry") expect(reply.headers["retry-after"]).toBe("1");
      }
    }
    await sent.settled();
    // At most one network write, one source opened once and given back, and no slot left in the pool.
    expect(w.writes(sent.label)).toBe(ending === "abort" ? 0 : 1);
    expect(w.opens.length - opens).toBe(1);
    expect(w.opens.at(-1)).toMatchObject({ projectId: "project-a", outcome: "open", returned: true });
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0 });
    if (ending === "expire") expect(await w.rows()).toEqual([]);
    if (ending === "none") {
      // The written cursor is the caller's current one: the same session's next wait times out unchanged with it.
      const { status: _status, ...rest } = staged;
      void _status;
      expect(await w.briefly(who, staged.cursor as string)).toEqual({ ...rest, retryAfterMs: 2_000, changed: false });
    }
  });
});

describe("parked project_wait on /mcp/operations (D3-3c)", () => {
  it("wakes for a change beyond the first page only; another project and a launch command wake nobody, and an admitted read runs meanwhile", async () => {
    const w = await world();
    const registrations = await w.registerMany("project-a", MAX_PROJECT_REGISTRATIONS + 1);
    const who = await w.session(await w.agent("agent-a"));
    // An empty project answers at once with no registrations.
    const empty = await w.observe(who, "project-b");
    expect(empty).toMatchObject({ projectId: "project-b", epoch: w.pool.epoch, retryAfterMs: 1_000, changed: true });
    expect(empty.status).toEqual({ projectId: "project-b", name: "project-b", status: "active", revision: 1, writable: false, compact: true,
      registrations: [], registrationsTruncated: false });
    const first = await w.observe(who);
    const page = first.status.registrations as { registrationId: string }[];
    expect(page).toHaveLength(MAX_PROJECT_REGISTRATIONS);
    expect(first.status.registrationsTruncated).toBe(true);
    const beyond = registrations.find(id => !page.some(entry => entry.registrationId === id));
    if (beyond === undefined) throw new Error("no registration beyond the first page");

    const opens = w.opens.length;
    const parked = await w.park(who, first.cursor);
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 1, projectWaiters: 1, samplerTimers: 1 });
    // Waiting holds no admission: an independent admitted read of the same session answers meanwhile, the wait's first page.
    const read = await w.exchange(call("project_status", { projectId: "project-a", compact: true }, w.nextId()), who);
    expect(read.body.result.isError).toBeUndefined();
    expect(read.body.result.structuredContent).toEqual(first.status);

    // Another project's change and a launch command are no change of this project: the sample withholds them and the wait parks again.
    await w.rename("project-b", "renamed-b");
    await w.relaunch(registrations[0]);
    w.sample();
    await w.until(parked.opened.read(3), parked.sent);

    // A change on the second page wakes it at the next sample, with a fresh cursor and the unchanged first page.
    await w.renameRegistration(beyond, "beyond-renamed");
    w.sample();
    const reply = await parked.sent.reply;
    const changed = reply.body.result.structuredContent;
    expect(changed).toMatchObject({ projectId: "project-a", epoch: first.epoch, retryAfterMs: 1_000, changed: true });
    expect(changed.cursor).not.toBe(first.cursor);
    expect(changed.status).toEqual(first.status);
    await parked.sent.settled();
    expect(w.writes(parked.label)).toBe(1);
    expect(w.opens.length - opens).toBe(1);
    expect(parked.opened).toMatchObject({ outcome: "open", reads: 3, returned: true });
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0, samplerTimers: 0 });
    // The caller reads the remaining page with project_status.
    const rest = await w.exchange(call("project_status", { projectId: "project-a", compact: true, afterRegistrationId: page.at(-1)!.registrationId }, w.nextId()), who);
    expect(rest.body.result.structuredContent.registrations).toEqual([expect.objectContaining({ registrationId: beyond, name: "beyond-renamed" })]);
    // The new cursor is current.
    expect(await w.briefly(who, changed.cursor)).toEqual({ projectId: "project-a", epoch: first.epoch, cursor: changed.cursor, retryAfterMs: 2_000, changed: false });
  });

  it.each([
    { ending: "grant", error: errors.hidden },
    { ending: "credential", error: errors.credentialGone },
    { ending: "close", error: errors.notLive },
  ] as const)("refuses a parked wait whose $ending ended meanwhile at its next sample, without cursor or status", async ({ ending, error }) => {
    const w = await world();
    const who = await w.session(await w.agent("agent-a"));
    const observed = await w.observe(who);
    const opens = w.opens.length;
    const parked = await w.park(who, observed.cursor);
    if (ending === "grant") await w.f.revoke(who.agent);
    else if (ending === "credential") await w.revokeCredential(who);
    else expect((await w.exchange(undefined, who, { method: "DELETE" })).status).toBe(200);
    // Nothing is decided before the wait's own next phase.
    expect(parked.opened.reads).toBe(2);
    w.sample();
    const reply = await parked.sent.reply;
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(rpcError(parked.id, error));
    expect(reply.text).not.toContain(observed.cursor);
    expect(reply.text).not.toContain(observed.epoch);
    await parked.sent.settled();
    expect(w.writes(parked.label)).toBe(1);
    expect(w.opens.length - opens).toBe(1);
    expect(parked.opened).toMatchObject({ reads: 2, returned: true });
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0, samplerTimers: 0 });
  });

  it.each(["notification", "disconnect"] as const)("a parked wait ended by %s answers no timeout and leaves both slots free", async how => {
    const w = await world();
    const who = await w.session(await w.agent("agent-a"));
    const observed = await w.observe(who);
    const opens = w.opens.length;
    const parked = await w.park(who, observed.cursor);
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 1, projectWaiters: 1 });
    if (how === "notification") {
      // The same session's validated notifications/cancelled names the wait by its typed ID.
      expect((await w.exchange(cancelled(parked.id), who)).status).toBe(202);
      const reply = await parked.sent.reply;
      expect(reply.status).toBe(200);
      expect(reply.headers["retry-after"]).toBe("1");
      expect(reply.body).toEqual(rpcError(parked.id, errors.cancelled));
    } else {
      await disconnect(parked.sent);
    }
    await parked.sent.settled();
    expect(w.writes(parked.label)).toBe(how === "notification" ? 1 : 0);
    expect(w.opens.length - opens).toBe(1);
    expect(parked.opened).toMatchObject({ reads: 2, returned: true });
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0, samplerTimers: 0 });
    // The same binding waits again: its cursor still describes the project.
    expect(await w.briefly(who, observed.cursor)).toEqual({ projectId: "project-a", epoch: observed.epoch, cursor: observed.cursor, retryAfterMs: 2_000, changed: false });
  });

  it("issues each binding its own cursor: the same session's cursor times out unchanged, another binding's answers with its own", async () => {
    const w = await world();
    const agent = await w.agent("agent-a");
    const one = await w.session(agent), two = await w.session(agent);
    const a = await w.observe(one), b = await w.observe(two), u = await w.observe(agent);
    expect(new Set([a.cursor, b.cursor, u.cursor]).size).toBe(3);
    for (const observed of [a, b, u]) expect(observed.epoch).toBe(w.pool.epoch);
    expect(b.status).toEqual(a.status); expect(u.status).toEqual(a.status);
    const unchanged = (observed: { epoch: string; cursor: string }) => ({ projectId: "project-a", epoch: observed.epoch, cursor: observed.cursor, retryAfterMs: 2_000, changed: false });
    // The same session's cursor: a successful timeout, with that cursor and no status.
    expect(await w.briefly(one, a.cursor)).toEqual(unchanged(a));
    // Another session of the same token, and the unbound principal, never accept it: each gets its own cursor at once.
    expect(await w.briefly(two, a.cursor)).toEqual(b);
    expect(await w.briefly(agent, a.cursor)).toEqual(u);
    expect(await w.briefly(one, u.cursor)).toEqual(a);
    expect(await w.briefly(two, b.cursor)).toEqual(unchanged(b));
    expect(await w.briefly(agent, u.cursor)).toEqual(unchanged(u));
    expect(await w.briefly(one, a.cursor)).toEqual(unchanged(a));
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0 });
  });
});

describe("project_wait slots on /mcp/operations (D3-3c)", () => {
  it("shares the pool's target budget with open run waits, and answers wait_unavailable once the pool shut down", async () => {
    const w = await world();
    const a = await w.agent("agent-a"), b = await w.agent("agent-b");
    // 63 run waits of the legacy sampler hold 63 of the 64 targets.
    const sampler = w.pool.attachSampler(() => undefined);
    const revoked: string[] = [];
    const runs = Array.from({ length: 63 }, (_, index) => sampler.reserve(`run-${index}`, `run-owner-${index % 16}`, message => { revoked.push(message); }));
    expect(runs.every(slot => typeof slot === "object")).toBe(true);
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 63, legacyWaiters: 63, projectWaiters: 0, targets: 63 });
    const observed = await w.observe(a);
    const parked = await w.park(a, observed.cursor);
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 64, legacyWaiters: 63, projectWaiters: 1, targets: 64 });

    // Another project would be a 65th target: refused at opening, with retry advice, its source never opened.
    const id = w.nextId();
    const busy = await w.exchange(call("project_wait", { projectId: "project-b", cursor: "unobserved" }, id), b);
    expect(busy.status).toBe(200);
    expect(busy.headers["retry-after"]).toBe("1");
    expect(busy.body).toEqual(rpcError(id, errors.busy));
    expect(w.opens.at(-1)).toMatchObject({ projectId: "project-b", outcome: "busy" });
    // The parked wait's target is shared: another caller still observes that project.
    expect((await w.observe(b)).status).toEqual(observed.status);

    // Shutdown of the shared pool: the parked wait and every run wait learn it at once.
    w.pool.close();
    const closed = await parked.sent.reply;
    expect(closed.headers["retry-after"]).toBe("1");
    expect(closed.body).toEqual(rpcError(parked.id, errors.unavailable));
    expect(closed.text).not.toContain(observed.cursor);
    await parked.sent.settled();
    expect(w.writes(parked.label)).toBe(1);
    expect(revoked).toEqual(Array.from({ length: 63 }, () => STATUS_WAIT_CLOSED));
    expect(w.pool.diagnostics()).toEqual({ waiters: 0, legacyWaiters: 0, projectWaiters: 0, targets: 0, samplerTimers: 0 });
    // A wait after shutdown is refused at opening.
    const after = w.nextId();
    expect((await w.exchange(call("project_wait", { projectId: "project-a", cursor: "unobserved" }, after), a)).body).toEqual(rpcError(after, errors.unavailable));
    expect(w.opens.at(-1)).toMatchObject({ projectId: "project-a", outcome: "closed" });
  });

  it("gives both slots back however a wait ends: afterwards 16 parked waits fill the runner and a 17th is busy until one leaves", async () => {
    const w = await world();
    const agents: Who[] = [];
    for (const id of ["agent-1", "agent-2", "agent-3", "agent-4", "agent-5", "agent-6"]) agents.push(await w.agent(id));
    const cursors = new Map<string, string>();
    for (const who of agents) cursors.set(who.agent, (await w.observe(who)).cursor);
    const cursorOf = (who: Who) => cursors.get(who.agent)!;

    // A timeout.
    expect((await w.briefly(agents[0], cursorOf(agents[0]))).changed).toBe(false);
    // Four parked waits of one binding fill its pool allowance; a fifth is refused by the pool, then all four leave.
    const four: Parked[] = [];
    for (let index = 0; index < 4; index++) four.push(await w.park(agents[0], cursorOf(agents[0])));
    const fifth = w.nextId();
    expect((await w.exchange(call("project_wait", { projectId: "project-a", cursor: cursorOf(agents[0]) }, fifth), agents[0])).body).toEqual(rpcError(fifth, errors.busy));
    expect(w.opens.at(-1)).toMatchObject({ outcome: "busy" });
    for (const parked of four) { await disconnect(parked.sent); await parked.sent.settled(); }
    // A grant revoked while parked, refused at the next sample.
    const hidden = await w.park(agents[5], cursorOf(agents[5]));
    await w.f.revoke(agents[5].agent);
    w.sample();
    expect((await hidden.sent.reply).body).toEqual(rpcError(hidden.id, errors.hidden));
    await hidden.sent.settled();
    // A bound wait cancelled by its session's notification.
    const bound = await w.session(agents[1]);
    const cancelling = await w.park(bound, (await w.observe(bound)).cursor);
    expect((await w.exchange(cancelled(cancelling.id), bound)).status).toBe(202);
    expect((await cancelling.sent.reply).body).toEqual(rpcError(cancelling.id, errors.cancelled));
    await cancelling.sent.settled();
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0 });

    // Every slot came back: four bindings of four park the runner's sixteen.
    const parked: Parked[] = [];
    for (const who of agents.slice(0, 4)) for (let index = 0; index < 4; index++) parked.push(await w.park(who, cursorOf(who)));
    expect(parked).toHaveLength(PROJECT_WAIT_MAX_WAITERS);
    expect(w.pool.diagnostics()).toMatchObject({ projectWaiters: PROJECT_WAIT_MAX_WAITERS });
    // A seventeenth, of a binding the pool would still admit, is refused by the runner before its source opens.
    const opens = w.opens.length;
    const seventeenth = w.nextId();
    const refused = await w.exchange(call("project_wait", { projectId: "project-a", cursor: "unobserved" }, seventeenth), agents[4]);
    expect(refused.headers["retry-after"]).toBe("1");
    expect(refused.body).toEqual(rpcError(seventeenth, errors.busy));
    expect(w.opens.length).toBe(opens);
    // One leaves; the same request then opens and answers at once.
    const leaving = parked.shift()!;
    await disconnect(leaving.sent); await leaving.sent.settled();
    expect((await w.observe(agents[4])).cursor).toBe(cursorOf(agents[4]));
    expect(w.opens.length).toBe(opens + 1);
    for (const one of parked) { await disconnect(one.sent); await one.sent.settled(); }
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0, samplerTimers: 0 });
  });
});

describe("an oversized project_wait answer on /mcp/operations (D3-3c)", () => {
  it("refuses a DTO past the response ceiling as a JSON-RPC -32000 error for its typed ID, never an isError result", async () => {
    // Measured under the default ceiling: a change answer with a full first page, and the empty project's.
    const measuring = await world();
    await measuring.registerMany("project-a", MAX_PROJECT_REGISTRATIONS);
    const measurer = await measuring.agent("agent-a");
    const full = Buffer.byteLength(JSON.stringify(await measuring.observe(measurer)));
    const small = Buffer.byteLength(JSON.stringify(await measuring.observe(measurer, "project-b")));
    expect(full - small).toBeGreaterThan(256);
    // A ceiling between them: the same answers of an identical world fall on either side of it.
    const responseBytes = Math.floor((full + small) / 2);
    const w = await world({ responseBytes });
    await w.registerMany("project-a", MAX_PROJECT_REGISTRATIONS);
    const who = await w.agent("agent-a");
    // Positive control: an answer under the ceiling is still the tool's result.
    const control = await w.observe(who, "project-b");
    expect(Buffer.byteLength(JSON.stringify(control))).toBeLessThanOrEqual(responseBytes);

    const opens = w.opens.length;
    const id = "oversized-wait";
    const sent = w.send(call("project_wait", { projectId: "project-a", cursor: "unobserved" }, id), who);
    const reply = await sent.reply;
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual(rpcError(id, errors.tooLarge));
    // No isError result, and nothing of the refused answer: no cursor, epoch or status page.
    expect(reply.body.result).toBeUndefined();
    expect(reply.text).not.toContain("isError");
    expect(reply.text).not.toContain('"cursor"');
    expect(reply.text).not.toContain(w.pool.epoch);
    expect(reply.text).not.toContain("registrations");
    expect(reply.text).not.toContain("project-a-registration");
    // The handler settles: one network write, the source opened once and given back, no slot left in the pool.
    await sent.settled();
    expect(w.writes(sent.label)).toBe(1);
    expect(w.opens.length - opens).toBe(1);
    expect(w.opens.at(-1)).toMatchObject({ projectId: "project-a", outcome: "open", returned: true });
    expect(w.pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0 });
    // A wait under the ceiling still answers afterwards: the control's cursor times out unchanged.
    expect(await w.briefly(who, control.cursor, "project-b")).toEqual({ projectId: "project-b", epoch: control.epoch, cursor: control.cursor,
      retryAfterMs: 2_000, changed: false });
  });
});
