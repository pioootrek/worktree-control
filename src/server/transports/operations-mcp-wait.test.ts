// test-tier: heavy (network listeners)
import { createServer, request as httpRequest, type ClientRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OperationError, publicError } from "../modules/operations";
import { PROJECT_WAIT_DEFAULT_MS, PROJECT_WAIT_MAX_MS } from "@/shared/contracts/project-wait";
import { OPERATIONS_HTTP_LIMITS, type OperationsHttpRuntime } from "./operations-http";
import { createOperationsMcp, MCP_IDEMPOTENCY_ARGUMENT, operationsMcpCatalogue, OPERATIONS_MCP_TOOLS } from "./operations-mcp";

/**
 * D3-3c on `/mcp/operations`: the adapter side of `project_wait`, through the
 * real adapter over a stub composition. The stub's `waitRelease` stands for the
 * runner (its slots, phases, timeout and fresh decisions are covered by the
 * runner's suites): it records the raw input and the delivery options it was
 * handed, then stages and commits a fixed answer, refuses directly, or waits
 * for the request's signal. Only `project.wait` reaches it; every other read
 * keeps `readRelease`. The request timer samples the global `performance`
 * clock; the timer tests fake that clock alone, so it moves while the real
 * timers, armed for seconds, cannot have run.
 */
const NOW = 1_000_000;
const DEADLINE = OPERATIONS_HTTP_LIMITS.deadlineMs;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

type Reply = { status: number; body: Record<string, unknown> };
type WaitOptions = {
  deadline: number; signal?: AbortSignal; refusal?: unknown; expectedCanonical?: unknown;
  stage?: (value: object) => Promise<void>; commit: (value: object) => void; refuse?: (error: unknown) => void;
};
type WaitCall = { input: unknown; options: WaitOptions; aborted: boolean };
type Behaviour = "answer" | "refuse" | "hold";

const ANSWER = Object.freeze({ projectId: "project-a", epoch: "e1", cursor: "c2", retryAfterMs: 250, changed: false });

async function adapter(options: { behaviour?: Behaviour; deadlineMs?: number } = {}) {
  const ids = ["session.describe", "project.status", "project.wait"];
  const events: string[] = [];
  const waits: WaitCall[] = [];
  const counts = { eligible: 0 };
  const operationOf = (id: string) => ({ id, kind: id === "project.wait" ? "stream" : "read", parse: (raw: unknown) => raw });
  const runtime = {
    supported: true,
    mint: async () => ({ ok: true, context: {} }),
    largeRequestCredentials: () => ({ ok: true }),
    eligible: () => { counts.eligible++; return true; },
    providerSessionEligibility: () => "eligible",
    runtime: { now: () => NOW },
    registry: { get: (id: string) => ids.includes(id) ? operationOf(id) : undefined, idsOn: () => ids },
    runner: {
      readRelease: async (operation: ReturnType<typeof operationOf>, _context: unknown, _input: unknown, release: { commit(dto: object): void }) => {
        events.push(`read:${operation.id}`);
        release.commit(operation.id === "session.describe" ? { fullAuthority: false } : { projectId: "project-a" });
        return { status: "committed" };
      },
      queryRelease: async () => ({ status: "refused", error: publicError(new OperationError("invalid_request", "invalid_input")) }),
      mutationRelease: async () => ({ status: "refused", error: publicError(new OperationError("invalid_request", "invalid_input")) }),
      waitRelease: async (operation: ReturnType<typeof operationOf>, _context: unknown, input: unknown, release: WaitOptions) => {
        events.push(`wait:${operation.id}`);
        waits.push({ input, options: release, aborted: release.signal?.aborted ?? false });
        const behaviour = options.behaviour ?? "answer";
        if (behaviour === "refuse") {
          release.refuse?.(publicError(new OperationError("forbidden", "permission_denied")));
          return { status: "committed" };
        }
        if (behaviour === "hold") {
          await new Promise<void>(resolve => {
            if (release.signal?.aborted) resolve(); else release.signal?.addEventListener("abort", () => { resolve(); }, { once: true });
          });
          return { status: "refused", error: publicError(new OperationError("unavailable", "request_timed_out", { retry: "retry" })) };
        }
        await release.stage?.(ANSWER);
        release.commit(ANSWER);
        return { status: "committed" };
      },
    },
  } as unknown as OperationsHttpRuntime;
  const mcp = createOperationsMcp(options.deadlineMs === undefined ? { runtime } : { runtime, limits: { deadlineMs: options.deadlineMs } });
  const server: HttpServer = createServer((request, response) => { void mcp.handle(request, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { mcp.stop(); await mcp.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  /** Starts one request with `head` as the first part of its body; `end` sends the rest. */
  const open = (head: string) => {
    let call!: ClientRequest;
    const reply = new Promise<Reply>((resolve, reject) => {
      call = httpRequest({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/mcp/operations", method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, response => {
        const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => {
          try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }); } catch (error) { reject(error); }
        });
      });
      call.on("error", reject); call.write(head);
    });
    return { reply, end(rest: string) { call.end(rest); } };
  };
  const send = (message: unknown) => new Promise<Reply>((resolve, reject) => {
    const call = httpRequest({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/mcp/operations", method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }); } catch (error) { reject(error); }
      });
    });
    call.on("error", reject); call.end(JSON.stringify(message));
  });
  return { events, waits, counts, send, open };
}

const call = (args: unknown, id: number | string = 1) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "project_wait", arguments: args } });
/** A wait call split before its arguments' cursor: `head` goes first, `rest(timeoutMs)` completes it. */
const split = (id: number) => {
  const text = JSON.stringify(call({ projectId: "project-a", cursor: "c1", timeoutMs: 0 }, id));
  const at = text.indexOf(`"cursor"`);
  return { head: text.slice(0, at), rest: (timeoutMs: number) => text.slice(at).replace(`"timeoutMs":0`, `"timeoutMs":${timeoutMs}`) };
};

/** Real event-loop turns until `predicate` holds. */
async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < 20_000 && !predicate(); turn++) await new Promise<void>(resolve => { setImmediate(resolve); });
  expect(predicate()).toBe(true);
}

describe("project_wait on /mcp/operations (D3-3c)", () => {
  it("is listed after project_status for every caller, with the contract's input and no idempotency key", () => {
    const names = OPERATIONS_MCP_TOOLS.map(tool => tool.name);
    expect(names.indexOf("project_wait")).toBe(names.indexOf("project_status") + 1);
    expect(operationsMcpCatalogue(false).map(tool => tool.name)).toContain("project_wait");
    const tool = OPERATIONS_MCP_TOOLS.find(each => each.name === "project_wait")!;
    expect(tool.operation).toBe("project.wait");
    expect(tool.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
    expect([...(tool.inputSchema.required ?? [])].sort()).toEqual(["cursor", "projectId"]);
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual(["cursor", "projectId", "timeoutMs"]);
    expect(tool.inputSchema.properties).not.toHaveProperty(MCP_IDEMPOTENCY_ARGUMENT);
    expect(tool.inputSchema.properties.timeoutMs).toMatchObject({ type: "integer", minimum: 1, maximum: PROJECT_WAIT_MAX_MS });
    expect(Object.isFrozen(tool.inputSchema.properties.cursor)).toBe(true);
  });

  it("is released by waitRelease alone, staged and then committed as the tool's result", async () => {
    const mcp = await adapter();
    const args = { projectId: "project-a", cursor: "unobserved", timeoutMs: 500 };
    const reply = await mcp.send(call(args, 7));
    expect(reply.status).toBe(200);
    expect(reply.body.id).toBe(7);
    expect((reply.body.result as { structuredContent: unknown }).structuredContent).toEqual(ANSWER);
    expect(mcp.events).toEqual(["wait:project.wait"]);
    expect(mcp.waits).toHaveLength(1);
    const [{ input, options }] = mcp.waits;
    expect(input).toEqual(args);
    expect(typeof options.stage).toBe("function");
    expect(options.refusal).toBeUndefined();
    expect(options.expectedCanonical).toBeUndefined();
  });

  it("answers a refusal as a JSON-RPC -32000 error with the request's ID over HTTP 200", async () => {
    const mcp = await adapter({ behaviour: "refuse" });
    const reply = await mcp.send(call({ projectId: "project-a", cursor: "c1" }, "w-1"));
    expect(reply.status).toBe(200);
    expect(reply.body).not.toHaveProperty("result");
    expect(reply.body).toMatchObject({ id: "w-1", error: { code: -32000, message: "permission_denied", data: { reason: "permission_denied" } } });
  });

  it("extends the release deadline by the normalized timeout, from the request's start", async () => {
    const mcp = await adapter();
    await mcp.send(call({ projectId: "project-a", cursor: "c1", timeoutMs: PROJECT_WAIT_MAX_MS }));
    await mcp.send(call({ projectId: "project-a", cursor: "c1" }, 2));
    expect(mcp.waits.map(each => each.options.deadline)).toEqual([
      NOW + OPERATIONS_HTTP_LIMITS.deadlineMs + PROJECT_WAIT_MAX_MS,
      NOW + OPERATIONS_HTTP_LIMITS.deadlineMs + PROJECT_WAIT_DEFAULT_MS,
    ]);
  });

  it("adds nothing for an input the shared parser refuses", async () => {
    const mcp = await adapter();
    await mcp.send(call({ projectId: "project-a", cursor: "c1", timeoutMs: PROJECT_WAIT_MAX_MS + 1 }));
    expect(mcp.waits.map(each => each.options.deadline)).toEqual([NOW + OPERATIONS_HTTP_LIMITS.deadlineMs]);
  });

  it("keeps an explicit deadlineMs as a hard bound", async () => {
    const mcp = await adapter({ behaviour: "hold", deadlineMs: 200 });
    const started = Date.now();
    const reply = await mcp.send(call({ projectId: "project-a", cursor: "c1", timeoutMs: PROJECT_WAIT_MAX_MS }, 3));
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(mcp.waits.map(each => each.options.deadline)).toEqual([NOW + 200]);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ id: 3, error: { code: -32000, message: "request_timed_out" } });
  });

  it("refuses to extend a wait dispatched after the original deadline, before its callback could run, and expires it now", async () => {
    const mcp = await adapter({ behaviour: "hold" });
    vi.useFakeTimers({ toFake: ["performance"] });
    const started = Date.now();
    const parts = split(4);
    const sent = mcp.open(parts.head);
    // `eligible()` is asked synchronously before the body reader is attached, after the request timer started.
    await until(() => mcp.counts.eligible === 1);
    // The clock passed the ordinary deadline; the real 10 s callback has not run.
    vi.advanceTimersByTime(DEADLINE);
    sent.end(parts.rest(PROJECT_WAIT_MAX_MS));
    const reply = await sent.reply;
    expect(Date.now() - started).toBeLessThan(5_000);
    // Neither the timer nor the release deadline grew, and the wait was dispatched already stopped.
    expect(mcp.waits.map(each => [each.options.deadline, each.aborted])).toEqual([[NOW + DEADLINE, true]]);
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ id: 4, error: { code: -32000, message: "request_timed_out" } });
  });

  it("ends a wait dispatched just before the deadline at its total from the start, by the sampled clock alone", async () => {
    const mcp = await adapter({ behaviour: "hold" });
    vi.useFakeTimers({ toFake: ["performance"] });
    const parts = split(5);
    const sent = mcp.open(parts.head);
    await until(() => mcp.counts.eligible === 1);
    vi.advanceTimersByTime(DEADLINE - 1);
    sent.end(parts.rest(1));
    await until(() => mcp.waits.length === 1);
    expect(mcp.waits[0].options.deadline).toBe(NOW + DEADLINE + 1);
    expect(mcp.waits[0].aborted).toBe(false);
    // The real timer, armed for the 2 ms left, runs repeatedly; while the sampled clock stands still it only re-arms.
    await new Promise<void>(resolve => { setTimeout(resolve, 50); });
    expect(mcp.waits[0].options.signal?.aborted).toBe(false);
    vi.advanceTimersByTime(2);
    const reply = await sent.reply;
    expect(mcp.waits[0].options.signal?.aborted).toBe(true);
    expect(reply.body).toMatchObject({ id: 5, error: { code: -32000, message: "request_timed_out" } });
  });
});
