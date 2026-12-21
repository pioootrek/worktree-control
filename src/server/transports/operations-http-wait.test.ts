// test-tier: heavy (network listeners)
import { createServer, request as httpRequest, type ClientRequest, type IncomingHttpHeaders, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationError, publicError } from "../modules/operations";
import type { PublicOperationError } from "@/shared/contracts/operations";
import { parseProjectWait, PROJECT_WAIT_DEFAULT_MS, PROJECT_WAIT_MAX_MS } from "@/shared/contracts/project-wait";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS, operationsWaitExtensionMs, type OperationsHttpRuntime } from "./operations-http";

/**
 * D3-3c: `project.wait` on the API and unix operations listeners. The adapter
 * routes it alone to `runner.waitRelease`, with the same release options,
 * commit, refusal, key, cancellation, authentication, coordination and
 * limits as a read. Only a valid wait input extends the request: its timer
 * and the runner's deadline grow once by the normalized `timeoutMs`, from the
 * request's start (default 10 s + 10 s, at most 10 s + 20 s). The body read,
 * every other request and an explicit `limits.deadlineMs` keep their
 * ordinary bound. The timer samples the global `performance` clock, which the
 * fake clock below replaces together with `setTimeout`, or alone to stand for
 * a callback that has not run yet. The runner is a stub;
 * `runner.wait-release.test.ts` covers the release itself.
 */
const NOW = 1_000_000;
const DEADLINE = OPERATIONS_HTTP_LIMITS.deadlineMs;
const OPERATOR = `${"a".repeat(64)}.token.1`;
const CONTEXT = Object.freeze({ fixture: "context" });
const ANSWER = Object.freeze({ projectId: "project-a", epoch: "epoch-1", cursor: "cursor-2", retryAfterMs: 2_000, changed: false });
const WAIT = Object.freeze({ projectId: "project-a", cursor: "unobserved" });
const error = (category: ConstructorParameters<typeof OperationError>[0], reason: string, retry?: "retry") =>
  publicError(new OperationError(category, reason, retry ? { retry } : undefined));
const invalid = error("invalid_request", "invalid_input");
const cancelled = error("unavailable", "request_cancelled", "retry");

type Listener = "api" | "unix" | "worker";
type Method = "readRelease" | "queryRelease" | "waitRelease";
type ReleaseOptions = {
  eligible(): boolean; connected(): boolean; deadline: number; signal: AbortSignal; idempotencyKey?: string;
  commit(value: object): void; refuse(error: PublicOperationError): void; stage?: unknown; refusal?: unknown; expectedCanonical?: unknown;
};
type Released = { status: "committed" | "commit_failed" } | { status: "refused"; error: PublicOperationError };
type Behaviour = (options: ReleaseOptions, input: unknown) => Promise<Released>;
type Call = { method: Method; operation: string; context: unknown; input: unknown; options: ReleaseOptions; eligible: boolean; connected: boolean };
type Reply = { status: number; headers: IncomingHttpHeaders; body: Record<string, unknown> };

/** The runner's own answer to a wait input: the fresh answer when it validates, the operation's refusal otherwise. */
const answer: Behaviour = async (options, input) => {
  try { parseProjectWait(input); } catch { options.refuse(invalid); return { status: "committed" }; }
  options.commit(ANSWER);
  return { status: "committed" };
};
/** Holds the release until the request's signal aborts, then answers as the runner does: cancelled. */
const hold: Behaviour = options => new Promise(resolve => {
  const stop = () => resolve({ status: "refused", error: cancelled });
  if (options.signal.aborted) stop(); else options.signal.addEventListener("abort", stop, { once: true });
});

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

async function fixture(options: { limits?: { deadlineMs?: number; responseBytes?: number }; mint?: "refuse" } = {}) {
  const ids = ["session.describe", "project.status", "project.worktrees", "project.wait"];
  const kinds: Record<string, string> = { "project.wait": "stream", "project.worktrees": "query" };
  const calls: Call[] = [];
  const order: string[] = [];
  const presentations: unknown[] = [];
  const counts = { eligible: 0, mint: 0 };
  let behaviour: Behaviour = answer;
  let eligible = true;
  const lease = {
    sessionId: "session-1", generation: 1, operatorBinding: OPERATOR,
    activity: vi.fn(async (_signal?: AbortSignal) => { order.push("activity"); }),
    release: vi.fn(() => { order.push("release"); }),
  };
  const release = (method: Method) => async (operation: { id: string }, context: unknown, input: unknown, given: ReleaseOptions) => {
    order.push(method);
    calls.push({ method, operation: operation.id, context, input, options: given, eligible: given.eligible(), connected: given.connected() });
    return behaviour(given, input);
  };
  const runtime = {
    supported: true,
    mint: async (_listener: string, _presented: unknown, _session: unknown, _options: unknown, presentation?: unknown) => {
      counts.mint++;
      presentations.push(presentation);
      if (options.mint === "refuse") return { ok: false, error: error("unauthenticated", "invalid_credential") };
      return { ok: true, context: CONTEXT, ...(presentation === undefined ? {} : { coordination: lease }) };
    },
    eligible: () => { counts.eligible++; return eligible; },
    providerSessionEligibility: () => "eligible",
    runtime: { now: () => NOW },
    registry: { get: (id: string) => ids.includes(id) ? { id, kind: kinds[id] ?? "read" } : undefined, idsOn: () => ids },
    runner: {
      readRelease: release("readRelease"), queryRelease: release("queryRelease"), waitRelease: release("waitRelease"),
      mutationRelease: async () => ({ status: "refused", error: invalid }),
    },
  } as unknown as OperationsHttpRuntime;
  const servers = {} as Record<Listener, HttpServer>;
  const adapters = {} as Record<Listener, ReturnType<typeof createOperationsHttp>>;
  for (const listener of ["api", "unix", "worker"] as const) {
    const adapter = createOperationsHttp({ runtime, listener, ...(options.limits ? { limits: options.limits } : {}) });
    const server = createServer((request, response) => { void adapter.handle(request, response); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => {
      vi.useRealTimers();
      adapter.stop(); await adapter.drain(); server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });
    servers[listener] = server;
    adapters[listener] = adapter;
  }
  /** Starts one request; `text` undefined leaves the body open for the caller. */
  const send = (listener: Listener, operation: string, text: string | undefined, headers: Record<string, string | string[]> = {}) => {
    let call!: ClientRequest;
    const reply = new Promise<Reply>((resolve, reject) => {
      call = httpRequest({ host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port, path: `/api/operations/${operation}`, method: "POST",
        headers: { "Content-Type": "application/json", ...headers } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try {
            resolve({ status: response.statusCode!, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> });
          } catch (failure) { reject(failure); }
        });
      });
      call.on("error", reject);
      if (text !== undefined) call.end(text);
    });
    return { call, reply };
  };
  const post = (listener: Listener, operation: string, body: unknown, headers?: Record<string, string | string[]>) =>
    send(listener, operation, typeof body === "string" ? body : JSON.stringify(body), headers).reply;
  return {
    calls, order, presentations, counts, lease, adapters, send, post,
    behave(next: Behaviour) { behaviour = next; },
    ineligible() { eligible = false; },
  };
}

/** Real event-loop turns (never faked here) until `predicate` holds. */
async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 20_000 && !predicate(); turn++) await new Promise<void>(resolve => { setImmediate(resolve); });
  expect(predicate()).toBe(true);
}

describe("operationsWaitExtensionMs (D3-3c)", () => {
  it("is the normalized timeout of a valid project.wait input and 0 for anything else", () => {
    expect(operationsWaitExtensionMs("project.wait", WAIT)).toBe(PROJECT_WAIT_DEFAULT_MS);
    expect(operationsWaitExtensionMs("project.wait", { ...WAIT, timeoutMs: 1 })).toBe(1);
    expect(operationsWaitExtensionMs("project.wait", { ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS })).toBe(PROJECT_WAIT_MAX_MS);
    for (const body of [{ ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS + 1 }, { ...WAIT, timeoutMs: 0 }, { ...WAIT, timeoutMs: 1.5 }, { ...WAIT, timeoutMs: "5000" },
      { ...WAIT, extra: true }, { projectId: "project-a" }, { ...WAIT, cursor: "" }, null, [], "project-a", undefined]) {
      expect(operationsWaitExtensionMs("project.wait", body), JSON.stringify(body)).toBe(0);
    }
    for (const operation of ["project.status", "project.worktrees", "test_run.wait", "project.wait.extra", "Project.wait"]) {
      expect(operationsWaitExtensionMs(operation, { ...WAIT, timeoutMs: 5_000 }), operation).toBe(0);
    }
    // The ordinary limits are unchanged.
    expect(OPERATIONS_HTTP_LIMITS.deadlineMs).toBe(10_000);
    expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationBodyBytes, "project.wait")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(OPERATIONS_HTTP_LIMITS.operationResponseBytes, "project.wait")).toBe(false);
  });
});

describe("project.wait on the operations HTTP listeners (D3-3c)", () => {
  it.each(["api", "unix"] as const)("%s: routes the wait alone to waitRelease with the read's release options and commits its answer", async listener => {
    const t = await fixture();
    const reply = await t.post(listener, "project.wait", WAIT);
    expect(reply).toMatchObject({ status: 200, body: ANSWER });
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(t.calls).toHaveLength(1);
    const [call] = t.calls;
    expect(call).toMatchObject({ method: "waitRelease", operation: "project.wait", input: WAIT, eligible: true, connected: true });
    expect(call.context).toBe(CONTEXT);
    expect(call.options.deadline).toBe(NOW + DEADLINE + PROJECT_WAIT_DEFAULT_MS);
    expect(call.options.signal).toBeInstanceOf(AbortSignal);
    expect(call.options.idempotencyKey).toBeUndefined();
    expect(typeof call.options.commit).toBe("function");
    expect(typeof call.options.refuse).toBe("function");
    // HTTP stages nothing and buffers no refusal.
    for (const key of ["stage", "refusal", "expectedCanonical"] as const) expect(call.options[key], key).toBeUndefined();
    // A read and a query keep their release and the ordinary deadline.
    expect(await t.post(listener, "project.status", { projectId: "project-a" })).toMatchObject({ status: 400, body: { error: invalid } });
    t.behave(async options => { options.commit({ ok: true }); return { status: "committed" }; });
    expect(await t.post(listener, "project.worktrees", { projectId: "project-a" })).toMatchObject({ status: 200, body: { ok: true } });
    expect(t.calls.map(each => [each.method, each.operation, each.options.deadline])).toEqual([
      ["waitRelease", "project.wait", NOW + DEADLINE + PROJECT_WAIT_DEFAULT_MS],
      ["readRelease", "project.status", NOW + DEADLINE],
      ["queryRelease", "project.worktrees", NOW + DEADLINE],
    ]);
    expect(t.counts.mint).toBe(3);
  });

  it("extends the runner deadline once by the normalized timeout of a valid wait input only", async () => {
    const t = await fixture();
    const cases: [unknown, number, number][] = [
      [WAIT, PROJECT_WAIT_DEFAULT_MS, 200],
      [{ ...WAIT, timeoutMs: 1 }, 1, 200],
      [{ ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS }, PROJECT_WAIT_MAX_MS, 200],
      [{ ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS + 1 }, 0, 400],
      [{ ...WAIT, timeoutMs: 0 }, 0, 400],
      [{ ...WAIT, timeoutMs: "5000" }, 0, 400],
      [{ ...WAIT, extra: 1 }, 0, 400],
      [{ projectId: "project-a" }, 0, 400],
    ];
    for (const [body, , status] of cases) {
      expect((await t.post("api", "project.wait", body)).status, JSON.stringify(body)).toBe(status);
    }
    // Every input still reaches the wait release, which refuses an invalid one within the ordinary deadline.
    expect(t.calls.map(each => each.method)).toEqual(cases.map(() => "waitRelease"));
    expect(t.calls.map(each => each.options.deadline)).toEqual(cases.map(([, extension]) => NOW + DEADLINE + extension));
    expect(Math.max(...t.calls.map(each => each.options.deadline))).toBe(NOW + 30_000);
  });

  it("keeps an explicit limits.deadlineMs as the hard total of a wait", async () => {
    const t = await fixture({ limits: { deadlineMs: 1_000 } });
    t.behave(hold);
    const started = performance.now();
    const reply = await t.post("api", "project.wait", { ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS });
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(reply).toMatchObject({ status: 503, body: { error: cancelled } });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].options.deadline).toBe(NOW + 1_000);
    expect(t.calls[0].options.signal.aborted).toBe(true);
  });

  it("writes the wait's own refusal once inside its phase, and a returned refusal outside it", async () => {
    const t = await fixture();
    const forbidden = error("forbidden", "forbidden");
    let second: unknown;
    t.behave(async options => {
      options.refuse(forbidden);
      try { options.commit(ANSWER); } catch (failure) { second = failure; }
      return { status: "committed" };
    });
    expect(await t.post("api", "project.wait", WAIT)).toMatchObject({ status: 403, body: { error: forbidden } });
    // At most one write: a second one in the same phase is the runner's failed delivery.
    expect(second).toBeInstanceOf(OperationError);
    expect((second as OperationError).reason).toBe("release_commit_failed");
    const notEligible = error("unavailable", "release_not_eligible", "retry");
    t.behave(async () => ({ status: "refused", error: notEligible }));
    const refused = await t.post("unix", "project.wait", WAIT);
    expect(refused).toMatchObject({ status: 503, body: { error: notEligible } });
    expect(refused.headers["retry-after"]).toBe("1");
  });

  it("terminates a failed delivery without a replacement and refuses an oversized answer inside the phase", async () => {
    const t = await fixture({ limits: { responseBytes: 512 } });
    t.behave(async () => ({ status: "commit_failed" }));
    await expect(t.post("api", "project.wait", WAIT)).rejects.toThrow();
    t.behave(async options => { options.commit({ ...ANSWER, cursor: "c".repeat(1_024) }); return { status: "committed" }; });
    expect(await t.post("api", "project.wait", WAIT)).toMatchObject({ status: 413, body: { error: { category: "payload_too_large", reason: "response_too_large" } } });
  });

  it("passes an idempotency key to the runner, which refuses it, and refuses a duplicated key header before mint", async () => {
    const t = await fixture();
    const notSupported = error("invalid_request", "idempotency_not_supported");
    t.behave(async options => {
      if (options.idempotencyKey !== undefined) { options.refuse(notSupported); return { status: "committed" }; }
      return answer(options, WAIT);
    });
    expect(await t.post("api", "project.wait", WAIT, { "Idempotency-Key": "key-1" })).toMatchObject({ status: 400, body: { error: notSupported } });
    expect(t.calls.map(each => each.options.idempotencyKey)).toEqual(["key-1"]);
    expect(await t.post("api", "project.wait", WAIT, { "Idempotency-Key": ["key-1", "key-2"] })).toMatchObject({ status: 400, body: { error: { reason: "invalid_request" } } });
    expect(t.counts.mint).toBe(1);
    expect(t.calls).toHaveLength(1);
  });

  it("authenticates and fences the wait as a read: cookies, mint refusals, eligibility, the worker listener and the body ceiling", async () => {
    const t = await fixture();
    expect(await t.post("unix", "project.wait", WAIT, { Cookie: "wtc.session_token=abc" }))
      .toMatchObject({ status: 401, body: { error: { reason: "provider_cookie_not_supported" } } });
    expect(await t.post("worker", "project.wait", WAIT)).toMatchObject({ status: 404, body: { error: { reason: "operation_not_found" } } });
    // The listener's default body ceiling, never extended for a wait: unix 16 KiB.
    const padded = (bytes: number) => { const text = JSON.stringify(WAIT); return text + " ".repeat(bytes - Buffer.byteLength(text)); };
    expect(await t.post("unix", "project.wait", padded(16 * 1024 + 1))).toMatchObject({ status: 413, body: { error: { reason: "request_too_large" } } });
    expect(t.counts.mint).toBe(0);
    expect(await t.post("unix", "project.wait", padded(16 * 1024))).toMatchObject({ status: 200, body: ANSWER });
    expect(t.counts.mint).toBe(1);
    t.ineligible();
    expect(await t.post("api", "project.wait", WAIT)).toMatchObject({ status: 503, body: { error: { reason: "release_not_eligible" } } });
    expect(t.counts.mint).toBe(1);
    const refusing = await fixture({ mint: "refuse" });
    expect(await refusing.post("api", "project.wait", WAIT)).toMatchObject({ status: 401, body: { error: { reason: "invalid_credential" } } });
    expect(refusing.calls).toEqual([]);
  });

  it.each(["api", "unix"] as const)("%s: a bound wait records qualifying use when it starts and settles, and gives its lease back after the response", async listener => {
    const t = await fixture();
    const headers: Record<string, string> = listener === "api"
      ? { "Coordination-Session": "secret" } : { "Coordination-Session": "secret", "Coordination-Operator": OPERATOR };
    expect(await t.post(listener, "project.wait", WAIT, headers)).toMatchObject({ status: 200, body: ANSWER });
    await until(() => t.lease.release.mock.calls.length === 1);
    expect(t.presentations).toEqual([{ kind: "active", secret: "secret" }]);
    expect(t.order).toEqual(["activity", "waitRelease", "activity", "release"]);
    // The start's activity is bounded by the request's signal; the settlement's is not.
    expect(t.lease.activity.mock.calls.map(args => args.length)).toEqual([1, 0]);
  });

  it("cancels a wait when the client leaves and on shutdown, writing nothing after a disconnect", async () => {
    const t = await fixture();
    t.behave(hold);
    const left = t.send("api", "project.wait", JSON.stringify(WAIT));
    left.reply.catch(() => undefined);
    await until(() => t.calls.length === 1);
    expect(t.calls[0].options.signal.aborted).toBe(false);
    left.call.destroy();
    await until(() => t.calls[0].options.signal.aborted);
    expect(t.calls[0].options.connected()).toBe(false);
    await t.adapters.api.drain();

    const stopped = t.send("unix", "project.wait", JSON.stringify(WAIT));
    await until(() => t.calls.length === 2);
    t.adapters.unix.stop();
    expect(await stopped.reply).toMatchObject({ status: 503, body: { error: cancelled } });
    expect(t.calls[1].options.signal.aborted).toBe(true);
    expect(t.calls[1].options.eligible()).toBe(false);
    await t.adapters.unix.drain();
  });
});

describe("project.wait request timer (D3-3c)", () => {
  /**
   * The adapter's and the body reader's timers and the sampled monotonic clock are faked together; sockets and
   * `setImmediate` stay real.
   */
  const fake = () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] }); };
  /** Only the sampled clock is faked: it moves while the real timers, armed for seconds, cannot have run. */
  const fakeClock = () => { vi.useFakeTimers({ toFake: ["performance"] }); };

  it.each([
    ["the default wait", WAIT, DEADLINE + PROJECT_WAIT_DEFAULT_MS],
    ["the longest wait", { ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS }, DEADLINE + PROJECT_WAIT_MAX_MS],
    ["the shortest wait", { ...WAIT, timeoutMs: 1 }, DEADLINE + 1],
    ["an invalid wait input", { ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS + 1 }, DEADLINE],
  ] as const)("%s ends at the ordinary deadline plus its normalized timeout", async (_name, body, total) => {
    const t = await fixture();
    t.behave(hold);
    fake();
    const sent = t.send("api", "project.wait", JSON.stringify(body));
    await until(() => t.calls.length === 1);
    await vi.advanceTimersByTimeAsync(total - 1);
    expect(t.calls[0].options.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls[0].options.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await sent.reply).toMatchObject({ status: 503, body: { error: cancelled } });
  });

  it("keeps the ordinary timer for a read", async () => {
    const t = await fixture();
    t.behave(hold);
    fake();
    const sent = t.send("api", "project.status", JSON.stringify({ projectId: "project-a", timeoutMs: PROJECT_WAIT_MAX_MS }));
    await until(() => t.calls.length === 1);
    await vi.advanceTimersByTimeAsync(DEADLINE - 1);
    expect(t.calls[0].options.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls[0].options.signal.aborted).toBe(true);
    vi.useRealTimers();
    await sent.reply;
  });

  it("counts the time before the body: the extension never resets elapsed time", async () => {
    const t = await fixture();
    t.behave(hold);
    fake();
    const sent = t.send("api", "project.wait", undefined);
    sent.call.write(`{"projectId":"project-a",`);
    // `eligible()` is asked synchronously before the body reader is attached.
    await until(() => t.counts.eligible === 1);
    await vi.advanceTimersByTimeAsync(4_000);
    sent.call.end(`"cursor":"unobserved","timeoutMs":${PROJECT_WAIT_MAX_MS}}`);
    await until(() => t.calls.length === 1);
    await vi.advanceTimersByTimeAsync(DEADLINE + PROJECT_WAIT_MAX_MS - 4_000 - 1);
    expect(t.calls[0].options.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls[0].options.signal.aborted).toBe(true);
    vi.useRealTimers();
    await sent.reply;
  });

  it("refuses to extend a wait dispatched after the original deadline, before its callback could run, and expires it now", async () => {
    const t = await fixture();
    t.behave(hold);
    fakeClock();
    const started = Date.now();
    const sent = t.send("api", "project.wait", undefined);
    sent.call.write(`{"projectId":"project-a",`);
    await until(() => t.counts.eligible === 1);
    // The clock passed the ordinary deadline; the real 10 s callback has not run.
    vi.advanceTimersByTime(DEADLINE);
    sent.call.end(`"cursor":"unobserved","timeoutMs":${PROJECT_WAIT_MAX_MS}}`);
    await until(() => t.calls.length === 1);
    // No extension of either the timer or the release deadline, and the wait starts already stopped.
    expect(t.calls[0].options.deadline).toBe(NOW + DEADLINE);
    expect(t.calls[0].connected).toBe(false);
    expect(t.calls[0].options.signal.aborted).toBe(true);
    vi.useRealTimers();
    expect(await sent.reply).toMatchObject({ status: 503, body: { error: cancelled } });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("ends a wait dispatched just before the deadline at its total from the start, by the sampled clock alone", async () => {
    const t = await fixture();
    t.behave(hold);
    fakeClock();
    const sent = t.send("api", "project.wait", undefined);
    sent.call.write(`{"projectId":"project-a",`);
    await until(() => t.counts.eligible === 1);
    vi.advanceTimersByTime(DEADLINE - 1);
    sent.call.end(`"cursor":"unobserved","timeoutMs":1}`);
    await until(() => t.calls.length === 1);
    expect(t.calls[0].options.deadline).toBe(NOW + DEADLINE + 1);
    // The real timer, armed for the 2 ms left, runs repeatedly; while the sampled clock stands still it only re-arms.
    await new Promise<void>(resolve => { setTimeout(resolve, 50); });
    expect(t.calls[0].options.signal.aborted).toBe(false);
    vi.advanceTimersByTime(2);
    await until(() => t.calls[0].options.signal.aborted);
    vi.useRealTimers();
    expect(await sent.reply).toMatchObject({ status: 503, body: { error: cancelled } });
  });

  it("never extends the body read of a wait", async () => {
    const t = await fixture();
    fake();
    const sent = t.send("api", "project.wait", undefined);
    sent.call.write(`{"projectId":"project-a","cursor":"unobserved","timeoutMs":${PROJECT_WAIT_MAX_MS}`);
    await until(() => t.counts.eligible === 1);
    await vi.advanceTimersByTimeAsync(DEADLINE);
    vi.useRealTimers();
    expect(await sent.reply).toMatchObject({ status: 503, body: { error: { reason: "request_timed_out" } } });
    expect(t.counts.mint).toBe(0);
    expect(t.calls).toEqual([]);
  });

  it("keeps an explicit limits.deadlineMs hard on the timer", async () => {
    const t = await fixture({ limits: { deadlineMs: 1_000 } });
    t.behave(hold);
    fake();
    const sent = t.send("api", "project.wait", JSON.stringify({ ...WAIT, timeoutMs: PROJECT_WAIT_MAX_MS }));
    await until(() => t.calls.length === 1);
    await vi.advanceTimersByTimeAsync(999);
    expect(t.calls[0].options.signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(t.calls[0].options.signal.aborted).toBe(true);
    vi.useRealTimers();
    await sent.reply;
  });
});
