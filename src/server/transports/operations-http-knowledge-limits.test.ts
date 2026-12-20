// test-tier: heavy (network listeners)
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { OperationError, publicError } from "../modules/operations";
import { isKnowledgeContentWrite, knowledgeContentNames, parseKnowledgeContent } from "@/shared/contracts/knowledge-content";
import { TASK_STATE_MAX_SOURCES } from "@/shared/contracts/knowledge-task-state";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS, type OperationsHttpRuntime } from "./operations-http";

/**
 * D3-2b on API and unix: the validated path decides a content write's raw
 * byte and JSON shape allowances before the body is read. Every other
 * operation keeps its ceilings. The runtime is a stub whose mutation release
 * runs the real content parser.
 */
const KIB = 1024;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const clean of cleanups.splice(0).reverse()) await clean(); });

type Reply = { status: number; body: Record<string, unknown> };
type Listener = "api" | "unix";

async function adapters() {
  const ids = ["session.describe", "project.status", ...knowledgeContentNames.map(name => `knowledge.${name}`)];
  const minted = { count: 0 };
  const released: { operation: string; input: unknown; key: unknown }[] = [];
  const operationOf = (id: string) => {
    const name = knowledgeContentNames.find(each => `knowledge.${each}` === id);
    return { id, kind: name !== undefined && isKnowledgeContentWrite(name) ? "mutation" : "read",
      parse: (raw: unknown) => name === undefined ? raw : parseKnowledgeContent(name, raw) };
  };
  const invalid = publicError(new OperationError("invalid_request", "invalid_input"));
  const runtime = {
    supported: true,
    mint: async () => { minted.count++; return { ok: true, context: {} }; },
    eligible: () => true,
    providerSessionEligibility: () => "eligible",
    runtime: { now: () => Date.now() },
    registry: { get: (id: string) => ids.includes(id) ? operationOf(id) : undefined, idsOn: () => ids },
    runner: {
      readRelease: async () => ({ status: "refused", error: invalid }),
      queryRelease: async () => ({ status: "refused", error: invalid }),
      mutationRelease: async (operation: ReturnType<typeof operationOf>, _context: unknown, input: unknown,
        options: { idempotencyKey?: unknown; commit: (value: object) => void }) => {
        try { operation.parse(input); } catch { return { status: "refused", error: invalid }; }
        released.push({ operation: operation.id, input, key: options.idempotencyKey });
        options.commit({ ok: true });
        return { status: "committed" };
      },
    },
  } as unknown as OperationsHttpRuntime;
  const servers = {} as Record<Listener, HttpServer>;
  for (const listener of ["api", "unix"] as const) {
    const adapter = createOperationsHttp({ runtime, listener });
    const server = createServer((request, response) => { void adapter.handle(request, response); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(async () => { adapter.stop(); await adapter.drain(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
    servers[listener] = server;
  }
  const post = (listener: Listener, operation: string, text: string, key?: string) => new Promise<Reply>((resolve, reject) => {
    const call = httpRequest({ host: "127.0.0.1", port: (servers[listener].address() as AddressInfo).port, path: `/api/operations/${operation}`, method: "POST",
      headers: { "Content-Type": "application/json", ...(key === undefined ? {} : { "Idempotency-Key": key }) } }, response => {
      const chunks: Buffer[] = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
      response.on("end", () => {
        try { resolve({ status: response.statusCode!, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown> }); } catch (error) { reject(error); }
      });
    });
    call.on("error", reject); call.end(text);
  });
  return { minted, released, post };
}

const padded = (value: unknown, bytes: number) => {
  const text = JSON.stringify(value);
  const missing = bytes - Buffer.byteLength(text);
  if (missing < 0) throw new Error("value larger than the padded size");
  return text + " ".repeat(missing);
};
const tooLarge = { status: 413, body: { error: { category: "payload_too_large", reason: "request_too_large", status: 413 } } };
const invalidRequest = { status: 400, body: { error: { category: "invalid_request", reason: "invalid_request", status: 400 } } };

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
/** `count` extra top-level fields that no input names. */
const extra = (count: number) => Object.fromEntries(Array.from({ length: count }, (_, index) => [`extra${index}`, index]));
const memory = (body = "Evidence.") => ({ projectId: "project-a", title: "Decision", body, category: "note", tags: [], legacyId: null,
  sources: [{ kind: "thread", id: "thread-1", revision: 1 }] });

describe("operations HTTP Knowledge content request allowances", () => {
  it.each(["api", "unix"] as const)("%s: releases a valid task state with 60 sources and keeps the default shape for other operations", async listener => {
    const t = await adapters();
    const input = sixtySourceTaskState();
    const reply = await t.post(listener, "knowledge.update_task_state", JSON.stringify(input), "state-1");
    expect(reply).toEqual({ status: 200, body: { ok: true } });
    expect(t.released).toEqual([{ operation: "knowledge.update_task_state", input, key: "state-1" }]);
    expect(t.minted.count).toBe(1);
    // The same body on a write without a declared shape, a read and an unrelated operation: refused before mint.
    for (const operation of ["knowledge.create_memory", "knowledge.update_memory", "knowledge.create_reply", "knowledge.task_state", "project.status"]) {
      expect(await t.post(listener, operation, JSON.stringify(input)), operation).toMatchObject(invalidRequest);
    }
    expect(t.minted.count).toBe(1);
  });

  it.each(["api", "unix"] as const)("%s: releases the largest valid memory writes under the default shape, and refuses a field over 128 before mint", async listener => {
    const t = await adapters();
    // 107 and 109 fields: 20 sources of 5 fields and every top-level field.
    for (const operation of ["create_memory", "update_memory"] as const) {
      expect(await t.post(listener, `knowledge.${operation}`, JSON.stringify(largestMemory(operation)), `${operation}-1`), operation).toEqual({ status: 200, body: { ok: true } });
    }
    expect(t.released).toEqual([
      { operation: "knowledge.create_memory", input: largestMemory("create_memory"), key: "create_memory-1" },
      { operation: "knowledge.update_memory", input: largestMemory("update_memory"), key: "update_memory-1" },
    ]);
    expect(t.minted.count).toBe(2);
    // No extra allowance: 128 fields reach the content parser, which refuses the unknown fields after mint; 129 never reach mint.
    const update = (fields: number) => JSON.stringify({ ...largestMemory("update_memory"), ...extra(fields - 109) });
    expect(await t.post(listener, "knowledge.update_memory", update(128), "update_memory-2"))
      .toMatchObject({ status: 400, body: { error: { category: "invalid_request", reason: "invalid_input" } } });
    expect(t.minted.count).toBe(3);
    expect(await t.post(listener, "knowledge.update_memory", update(129), "update_memory-3")).toMatchObject(invalidRequest);
    expect(await t.post(listener, "knowledge.create_memory", JSON.stringify({ ...largestMemory("create_memory"), ...extra(129 - 107) }), "create_memory-2")).toMatchObject(invalidRequest);
    expect(t.minted.count).toBe(3);
    expect(t.released).toHaveLength(2);
  });

  it.each(["api", "unix"] as const)("%s: admits 256 KiB for a content write, and keeps the ceiling of reads and other operations", async listener => {
    const t = await adapters();
    for (const operation of ["knowledge.create_memory", "knowledge.create_reply"]) {
      expect(OPERATIONS_HTTP_LIMITS.operationBodyBytes[operation], operation).toBe(256 * KIB);
    }
    expect((await t.post(listener, "knowledge.create_memory", padded(memory(), 256 * KIB), "m-1")).status).toBe(200);
    expect(await t.post(listener, "knowledge.create_memory", padded(memory(), 256 * KIB + 1))).toMatchObject(tooLarge);
    expect((await t.post(listener, "knowledge.create_memory", JSON.stringify(memory("x".repeat(60 * KIB))), "m-2")).status).toBe(200);
    expect(t.released.map(each => each.key)).toEqual(["m-1", "m-2"]);
    const before = t.minted.count;
    const ceiling = listener === "unix" ? OPERATIONS_HTTP_LIMITS.unixBodyBytes : OPERATIONS_HTTP_LIMITS.bodyBytes;
    for (const operation of ["knowledge.memories", "knowledge.task_state", "project.status", "session.describe"]) {
      expect(await t.post(listener, operation, padded({ projectId: "project-a" }, ceiling + 1)), operation).toMatchObject(tooLarge);
    }
    expect(t.minted.count).toBe(before);
  });
});
