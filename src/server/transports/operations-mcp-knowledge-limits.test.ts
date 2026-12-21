// test-tier: heavy (network listeners)
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OperationError, publicError } from "../modules/operations";
import { isKnowledgeContentWrite, knowledgeContentNames, parseKnowledgeContent } from "@/shared/contracts/knowledge-content";
import { TASK_STATE_MAX_SOURCES } from "@/shared/contracts/knowledge-task-state";
import { OPERATIONS_HTTP_LIMITS, type OperationsHttpRuntime } from "./operations-http";
import { createOperationsMcp, MCP_IDEMPOTENCY_ARGUMENT, OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES, OPERATIONS_MCP_TOOLS } from "./operations-mcp";
import { OPERATIONS_LARGE_BODY_BYTES } from "./operations-large-body";

/**
 * D3-2b on `/mcp/operations`: a valid content write passes its operation's
 * raw byte and JSON shape allowances only as an SDK-valid `tools/call` of its
 * tool, without task metadata. Every other message, also one carrying the same
 * arguments, keeps the default ceilings and is refused before mint. The
 * runtime is a stub whose mutation release runs the real content parser.
 * A body past `OPERATIONS_LARGE_BODY_BYTES` first asks the composition's
 * credential-only check (`largeRequestCredentials`) before a large slot.
 */
const KIB = 1024;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Reply = { status: number; body: Record<string, unknown> };
type Released = { operation: string; input: unknown; key: unknown };
type LargeCheck = { listener: unknown; session: unknown };

const toolOf = (operation: string) => {
  const tool = OPERATIONS_MCP_TOOLS.find(each => each.operation === operation);
  if (!tool) throw new Error(`no tool for ${operation}`);
  return tool.name;
};

/**
 * A stub composition: every mint succeeds; a mutation release parses with the real content parser and commits `{ ok: true }`.
 * Its credential-only large-request check admits every caller and records each call; `largeCheck: false` is a
 * composition without that optional method.
 */
async function adapter(options: { largeCheck?: boolean } = {}) {
  const ids = ["session.describe", "project.status", ...knowledgeContentNames.map(name => `knowledge.${name}`)];
  const minted = { count: 0 };
  const released: Released[] = [];
  const largeChecks: LargeCheck[] = [];
  const operationOf = (id: string) => {
    const name = knowledgeContentNames.find(each => `knowledge.${each}` === id);
    return { id, kind: name !== undefined && isKnowledgeContentWrite(name) ? "mutation" : "read",
      parse: (raw: unknown) => name === undefined ? raw : parseKnowledgeContent(name, raw) };
  };
  const invalid = publicError(new OperationError("invalid_request", "invalid_input"));
  const runtime = {
    supported: true,
    mint: async () => { minted.count++; return { ok: true, context: {} }; },
    ...(options.largeCheck === false ? {} : {
      largeRequestCredentials: (listener: unknown, _presented: unknown, session: unknown) => { largeChecks.push({ listener, session }); return { ok: true }; },
    }),
    eligible: () => true,
    providerSessionEligibility: () => "eligible",
    runtime: { now: () => Date.now() },
    registry: { get: (id: string) => ids.includes(id) ? operationOf(id) : undefined, idsOn: () => ids },
    runner: {
      readRelease: async () => ({ status: "refused", error: invalid }),
      queryRelease: async () => ({ status: "refused", error: invalid }),
      mutationRelease: async (operation: ReturnType<typeof operationOf>, _context: unknown, input: unknown,
        options: { idempotencyKey?: unknown; stage?: (value: object) => Promise<void>; commit: (value: object) => void }) => {
        try { operation.parse(input); } catch { return { status: "refused", error: invalid }; }
        released.push({ operation: operation.id, input, key: options.idempotencyKey });
        const value = { ok: true };
        await options.stage?.(value);
        options.commit(value);
        return { status: "committed" };
      },
    },
  } as unknown as OperationsHttpRuntime;
  const mcp = createOperationsMcp({ runtime });
  const server: HttpServer = createServer((request, response) => { void mcp.handle(request, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(async () => { mcp.stop(); await mcp.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  // A refusal before the body is not drained and closes its connection, so an error after a response began is ignored.
  const send = (text: string) => new Promise<Reply>((resolve, reject) => {
    let answered = false;
    const call = httpRequest({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, path: "/mcp/operations", method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" } }, response => {
      answered = true;
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }); } catch (error) { reject(error); }
      });
    });
    call.on("error", error => { if (!answered) reject(error); }); call.end(text);
  });
  return { minted, released, largeChecks, send };
}

const call = (name: string, args: unknown, id: number | string = 1, params: Record<string, unknown> = {}) =>
  ({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args, ...params } });
/** The message's JSON text, padded with trailing whitespace to exactly `bytes`. */
const padded = (message: unknown, bytes: number) => {
  const text = JSON.stringify(message);
  const missing = bytes - Buffer.byteLength(text);
  if (missing < 0) throw new Error("message larger than the padded size");
  return text + " ".repeat(missing);
};
const tooLarge = { status: 413, body: { error: { category: "payload_too_large", reason: "request_too_large", status: 413 } } };
const invalidRequest = { status: 400, body: { error: { category: "invalid_request", reason: "invalid_request", status: 400 } } };
/** An object of `fields` fields in total. */
const flat = (fields: number) => Object.fromEntries(Array.from({ length: fields }, (_, index) => [`f${index}`, index]));
/** `levels` nested containers. */
const nested = (levels: number): Record<string, unknown> => levels <= 1 ? {} : { next: nested(levels - 1) };

/** A valid `knowledge.update_task_state` input with 60 unique repository sources: over 128 fields, under 16 KiB. */
function sixtySourceTaskState() {
  const sources = Array.from({ length: TASK_STATE_MAX_SOURCES }, (_, index) => ({
    kind: "repository", sourceId: `source-${index}`, repository: "github.com/example/project", commit: "a".repeat(40), path: `docs/evidence-${index}.md` }));
  return {
    projectId: "project-a", taskId: "task-1", expectedRevision: 3,
    state: {
      changeNote: "Recorded the review evidence.",
      outcome: { known: true, text: "Evidence recorded.", sources: sources.slice(0, 20) },
      blockers: [],
      nextStep: { known: true, action: "Merge the pull request.", actor: "agent", sources: sources.slice(20, 40) },
      ownerDecision: { state: "not_needed" },
      delivery: {
        merge: { applies: true, state: "pr_open", observedAt: "2026-12-20T10:00:00.000Z", sources: sources.slice(40, 60) },
        ci: { applies: false }, review: { known: false }, evidence: { applies: false }, deploy: { applies: false },
      },
    },
  };
}
/** A valid memory write at its largest shape: every top-level field, 20 tags and 20 repository sources of 5 fields. */
function largestMemory(operation: "create_memory" | "update_memory") {
  const sources = Array.from({ length: 20 }, (_, index) => ({
    kind: "repository", sourceId: `source-${index}`, repository: "github.com/example/project", commit: "a".repeat(40), path: `docs/evidence-${index}.md` }));
  return {
    projectId: "project-a", ...(operation === "update_memory" ? { memoryId: "memory-1", expectedRevision: 3 } : {}),
    title: "Decision", body: "Evidence.", category: "decision", tags: Array.from({ length: 20 }, (_, index) => `tag-${index}`), legacyId: "legacy-1", sources,
  };
}
const memory = (body = "Evidence.") => ({ projectId: "project-a", title: "Decision", body, category: "note", tags: [], legacyId: null,
  sources: [{ kind: "thread", id: "thread-1", revision: 1 }] });

describe("operations MCP Knowledge content request allowances", () => {
  it("releases a valid task state with 60 sources, over the default field ceiling, through its tool call", async () => {
    const t = await adapter();
    const input = sixtySourceTaskState();
    const reply = await t.send(JSON.stringify(call(toolOf("knowledge.update_task_state"), { ...input, [MCP_IDEMPOTENCY_ARGUMENT]: "state-1" })));
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ jsonrpc: "2.0", id: 1, result: { structuredContent: { ok: true } } });
    expect(t.minted.count).toBe(1);
    expect(t.released).toEqual([{ operation: "knowledge.update_task_state", input, key: "state-1" }]);
  });

  it("keeps the default JSON ceiling, before mint, for every other message carrying the same arguments", async () => {
    const t = await adapter();
    const args = sixtySourceTaskState();
    const tool = toolOf("knowledge.update_task_state");
    const messages: ReadonlyArray<[string, string]> = [
      ["a listing", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { arguments: args } })],
      ["a read tool", JSON.stringify(call(toolOf("knowledge.task_state"), args))],
      ["a content write without a declared shape", JSON.stringify(call(toolOf("knowledge.create_reply"), args))],
      ["a memory create", JSON.stringify(call(toolOf("knowledge.create_memory"), args))],
      ["a memory update", JSON.stringify(call(toolOf("knowledge.update_memory"), args))],
      ["an unrelated tool", JSON.stringify(call(toolOf("project.status"), args))],
      ["an unknown tool", JSON.stringify(call("knowledge_update_task_states", args))],
      ["empty task metadata", JSON.stringify(call(tool, args, 1, { task: {} }))],
      ["populated task metadata", JSON.stringify(call(tool, args, 1, { task: { ttl: 1 } }))],
      ["a notification", JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: tool, arguments: args } })],
      ["a null ID", JSON.stringify({ ...call(tool, args), id: null })],
      ["a fractional ID", JSON.stringify(call(tool, args, 1.5))],
      ["a wrong jsonrpc value", JSON.stringify({ ...call(tool, args), jsonrpc: "1.0" })],
      ["an extra envelope field", JSON.stringify({ ...call(tool, args), extra: true })],
      ["arguments as an array", JSON.stringify(call(tool, [args]))],
      ["the shape outside arguments", JSON.stringify(call(tool, {}, 1, { _meta: args }))],
      ["a duplicate key in arguments", JSON.stringify(call(tool, args)).replace('"projectId":"project-a"', '"projectId":"project-a","projectId":"project-b"')],
    ];
    for (const [name, text] of messages) expect(await t.send(text), name).toMatchObject(invalidRequest);
    expect(t.minted.count).toBe(0);
    expect(t.released).toEqual([]);
  });

  it("releases the largest valid memory writes with the key and a 16-field envelope under the default ceiling, and refuses a field over 128 before mint", async () => {
    const t = await adapter();
    // Outside arguments: jsonrpc, id, method, params, name and _meta with ten fields, the 16 of a normal envelope.
    for (const [index, operation] of (["create_memory", "update_memory"] as const).entries()) {
      const args = { ...largestMemory(operation), [MCP_IDEMPOTENCY_ARGUMENT]: `${operation}-1` };
      const reply = await t.send(JSON.stringify(call(toolOf(`knowledge.${operation}`), args, index + 1, { _meta: flat(10) })));
      expect(reply.status, operation).toBe(200);
      expect(reply.body, operation).toMatchObject({ jsonrpc: "2.0", id: index + 1, result: { structuredContent: { ok: true } } });
    }
    expect(t.released).toEqual([
      { operation: "knowledge.create_memory", input: largestMemory("create_memory"), key: "create_memory-1" },
      { operation: "knowledge.update_memory", input: largestMemory("update_memory"), key: "update_memory-1" },
    ]);
    expect(t.minted.count).toBe(2);
    // The update is 127 fields: 110 arguments, the arguments key and 16 more. No extra allowance: 128 is released, 129 never reaches mint.
    const tool = toolOf("knowledge.update_memory");
    const update = (meta: number, key: string) => JSON.stringify(call(tool, { ...largestMemory("update_memory"), [MCP_IDEMPOTENCY_ARGUMENT]: key }, 3, { _meta: flat(meta) }));
    expect((await t.send(update(11, "update_memory-2"))).status).toBe(200);
    expect(t.minted.count).toBe(3);
    expect(await t.send(update(12, "update_memory-3"))).toMatchObject(invalidRequest);
    // Also inside arguments, where a shaped operation would admit 4096 fields: 13 more arguments without _meta make 129.
    const extra = Object.fromEntries(Array.from({ length: 13 }, (_, index) => [`extra${index}`, index]));
    expect(await t.send(JSON.stringify(call(tool, { ...largestMemory("update_memory"), [MCP_IDEMPOTENCY_ARGUMENT]: "update_memory-4", ...extra }, 4)))).toMatchObject(invalidRequest);
    expect(t.minted.count).toBe(3);
    expect(t.released.map(each => each.key)).toEqual(["create_memory-1", "update_memory-1", "update_memory-2"]);
  });

  it("bounds the arguments of a shaped call exactly: 4096 fields and 8 levels reach the operation, one more is refused before mint", async () => {
    const t = await adapter();
    const tool = toolOf("knowledge.update_task_state");
    // Past the transport, the content parser refuses these arguments: a JSON-RPC error over HTTP 200, after mint.
    for (const args of [flat(4096), nested(8)]) {
      const reply = await t.send(JSON.stringify(call(tool, args)));
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ jsonrpc: "2.0", id: 1, error: { data: { reason: "invalid_input" } } });
    }
    expect(t.minted.count).toBe(2);
    for (const args of [flat(4097), nested(9)]) expect(await t.send(JSON.stringify(call(tool, args)))).toMatchObject(invalidRequest);
    // The envelope allowance: 16 fields outside arguments within the default depth.
    const meta = (fields: number) => JSON.stringify(call(tool, flat(200), 1, { _meta: flat(fields) }));
    // jsonrpc, id, method, params, name and _meta are six of the sixteen.
    expect((await t.send(meta(10))).status).toBe(200);
    expect(await t.send(meta(11))).toMatchObject(invalidRequest);
    expect(await t.send(JSON.stringify(call(tool, flat(200), 1, { _meta: nested(7) })))).toMatchObject(invalidRequest);
    expect(t.minted.count).toBe(3);
    expect(t.released).toEqual([]);
  });

  it("admits 256 KiB plus the envelope for each content write and keeps 64 KiB for reads and other messages", async () => {
    const t = await adapter();
    const outer = 256 * KIB + OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES;
    for (const operation of ["knowledge.create_memory", "knowledge.update_memory", "knowledge.create_reply", "knowledge.approve_memory", "knowledge.update_task_state"]) {
      expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes[operation], operation).toBe(256 * KIB);
    }
    const create = toolOf("knowledge.create_memory");
    // The outer allowance of a content write is exactly the large-body threshold: reaching it asks no large check.
    expect(outer).toBe(OPERATIONS_LARGE_BODY_BYTES);
    expect((await t.send(padded(call(create, { ...memory(), [MCP_IDEMPOTENCY_ARGUMENT]: "m-1" }, 1), outer))).status).toBe(200);
    expect(t.largeChecks).toEqual([]);
    expect(t.minted.count).toBe(1);
    // One byte more crosses it: the admitted credential check runs once, on MCP without a session, and the byte
    // ceiling still refuses the body before mint and before any operation.
    expect(await t.send(padded(call(create, memory(), 2), outer + 1))).toMatchObject(tooLarge);
    expect(t.largeChecks).toEqual([{ listener: "mcp", session: null }]);
    expect(t.minted.count).toBe(1);
    expect(t.released.map(each => each.key)).toEqual(["m-1"]);
    // A valid body near the field limit of 64 KiB, as a JSON string: bytes, not only shape, are widened.
    const large = memory("x".repeat(60 * KIB));
    expect((await t.send(padded(call(create, { ...large, [MCP_IDEMPOTENCY_ARGUMENT]: "m-2" }, 3), 128 * KIB))).status).toBe(200);
    expect(t.released.map(each => each.key)).toEqual(["m-1", "m-2"]);
    const before = t.minted.count;
    const defaults: ReadonlyArray<[string, unknown]> = [
      ["a listing", { jsonrpc: "2.0", id: 4, method: "tools/list" }],
      ["a content read", call(toolOf("knowledge.memories"), { projectId: "project-a" }, 5)],
      ["an unrelated tool", call(toolOf("project.status"), { projectId: "project-a" }, 6)],
      ["a content write with task metadata", call(create, memory(), 7, { task: {} })],
    ];
    for (const [name, message] of defaults) expect(await t.send(padded(message, OPERATIONS_HTTP_LIMITS.bodyBytes + 1)), name).toMatchObject(tooLarge);
    expect(t.minted.count).toBe(before);
    // Every other body stayed within the threshold: the one large check is still the crossing's.
    expect(t.largeChecks).toHaveLength(1);
  });

  it("fails closed at the same crossing for a composition without the large-request check, before mint", async () => {
    const t = await adapter({ largeCheck: false });
    const outer = 256 * KIB + OPERATIONS_MCP_REQUEST_ENVELOPE_BYTES;
    const create = toolOf("knowledge.create_memory");
    // Within the threshold nothing asks for the check, so the content write is released as before.
    expect((await t.send(padded(call(create, { ...memory(), [MCP_IDEMPOTENCY_ARGUMENT]: "m-1" }, 1), outer))).status).toBe(200);
    expect(t.minted.count).toBe(1);
    expect(await t.send(padded(call(create, { ...memory(), [MCP_IDEMPOTENCY_ARGUMENT]: "m-2" }, 2), outer + 1))).toMatchObject({
      status: 500, body: { error: { category: "internal", reason: "large_request_check_unavailable", status: 500 } } });
    expect(t.minted.count).toBe(1);
    expect(t.released.map(each => each.key)).toEqual(["m-1"]);
  });
});
