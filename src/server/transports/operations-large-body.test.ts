import { Readable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { BodyReadAbortedError, BoundaryError, readBoundedBody } from "./authentication-http-boundary";
import { OPERATIONS_HTTP_LIMITS, operationsRequestFailure } from "./operations-http";
import { startOperationsRequestTimer } from "./operations-request-timer";
import {
  acquireLargeOperation, isLargeOperation, OPERATIONS_LARGE_BODY_BYTES, OPERATIONS_LARGE_OPERATIONS, OPERATIONS_LARGE_REQUESTS,
} from "./operations-large-body";

/**
 * D3-2c: the shared budget of large operations requests and the body
 * reader's large-body question. Transport integration is tested with the
 * listeners; these are the unit controls of the budget and the reader.
 */
const KIB = 1024;
const THRESHOLD = OPERATIONS_LARGE_BODY_BYTES;

/** A request that streams the given chunks, with optional headers. */
const streamed = (chunks: Buffer[], headers: Record<string, string> = {}) => Object.assign(Readable.from(chunks), { headers });
/** A request whose chunks the test pushes; nothing flows until it does. */
const manual = (headers: Record<string, string> = {}) => Object.assign(new Readable({ read() {} }), { headers });
const read = (request: Readable, options: { limit?: number; onLargeBody?: () => boolean } = {}) =>
  readBoundedBody(request as never, { limit: options.limit ?? 16 * 1024 * 1024, timeoutMs: 5000, signal: new AbortController().signal,
    ...(options.onLargeBody ? { onLargeBody: options.onLargeBody } : {}) });
const bytes = (count: number, fill = "a") => Buffer.alloc(count, fill);
const capacity = { status: 503, code: "listener_capacity" };

describe("large operations", () => {
  it("names exactly the operations whose request or response allowance exceeds the ordinary one", () => {
    expect(OPERATIONS_LARGE_REQUESTS).toBe(2);
    expect(THRESHOLD).toBe(260 * KIB);
    const ordinaryRequest = 256 * KIB;
    const derived = new Set([
      ...Object.entries(OPERATIONS_HTTP_LIMITS.operationBodyBytes).filter(([, limit]) => limit > ordinaryRequest).map(([operation]) => operation),
      ...Object.entries(OPERATIONS_HTTP_LIMITS.operationResponseBytes).filter(([, limit]) => limit > OPERATIONS_HTTP_LIMITS.responseBytes).map(([operation]) => operation),
    ]);
    expect([...OPERATIONS_LARGE_OPERATIONS].sort()).toEqual([...derived].sort());
    expect([...OPERATIONS_LARGE_OPERATIONS].sort()).toEqual([
      "backup.overview", "config.environment_values_read", "config.environment_values_set", "config.read",
      "knowledge.attachment", "knowledge.attachments", "knowledge.check_attachment_batch", "knowledge.create_attachment",
      "profile.list", "profile.values_read", "profile.values_set", "remote_verification.get_logs", "runtime.metrics",
      "test_profile.list", "test_profile.values_read", "test_profile.values_set", "test_run.history_list",
      "user_backup.artifact", "user_backup.overview", "worker.report",
    ]);
    expect(Object.isFrozen(OPERATIONS_LARGE_OPERATIONS)).toBe(true);
  });

  it("matches exact IDs only", () => {
    for (const operation of OPERATIONS_LARGE_OPERATIONS) expect(isLargeOperation(operation), operation).toBe(true);
    for (const operation of ["knowledge.attachment_policy", "knowledge.create_thread", "knowledge.update_task_state", "knowledge_create_attachment",
      "Knowledge.attachment", " knowledge.attachment", "knowledge.attachment ", "toString", "__proto__", "constructor", "", undefined, null, 1, {}]) {
      expect(isLargeOperation(operation), String(operation)).toBe(false);
    }
  });
});

describe("large request budget", () => {
  it("admits two per runtime and refuses a third until one is given back", () => {
    const runtime = {};
    const first = acquireLargeOperation(runtime), second = acquireLargeOperation(runtime);
    expect(first).toBeTypeOf("function"); expect(second).toBeTypeOf("function");
    expect(acquireLargeOperation(runtime)).toBeNull();
    expect(acquireLargeOperation(runtime)).toBeNull();
    first!();
    const third = acquireLargeOperation(runtime);
    expect(third).toBeTypeOf("function");
    expect(acquireLargeOperation(runtime)).toBeNull();
    second!(); third!();
    const again = [acquireLargeOperation(runtime), acquireLargeOperation(runtime)];
    expect(again.every(release => typeof release === "function")).toBe(true);
    expect(acquireLargeOperation(runtime)).toBeNull();
    for (const release of again) release!();
  });

  it("gives a slot back once however often its release is called", () => {
    const runtime = {};
    const first = acquireLargeOperation(runtime)!, second = acquireLargeOperation(runtime)!;
    first(); first(); first();
    // One slot is free, not three: the second is still held.
    const third = acquireLargeOperation(runtime)!;
    expect(acquireLargeOperation(runtime)).toBeNull();
    expect(() => { first(); }).not.toThrow();
    expect(acquireLargeOperation(runtime)).toBeNull();
    expect(first()).toBeUndefined();
    second(); second(); third(); third();
    const a = acquireLargeOperation(runtime), b = acquireLargeOperation(runtime);
    expect(a && b).toBeTruthy();
    expect(acquireLargeOperation(runtime)).toBeNull();
    a!(); b!();
  });

  it("keeps the budgets of different runtime objects apart", () => {
    const one = {}, other = {};
    const held = [acquireLargeOperation(one)!, acquireLargeOperation(one)!];
    expect(acquireLargeOperation(one)).toBeNull();
    // Another runtime object, such as a second fixture, has its own two.
    const elsewhere = [acquireLargeOperation(other), acquireLargeOperation(other)];
    expect(elsewhere.every(release => typeof release === "function")).toBe(true);
    expect(acquireLargeOperation(other)).toBeNull();
    // Releasing one runtime's slot frees nothing of the other's.
    elsewhere[0]!(); elsewhere[0]!();
    expect(acquireLargeOperation(one)).toBeNull();
    const reused = acquireLargeOperation(other);
    expect(reused).toBeTypeOf("function");
    // A stale release of a runtime that is already empty never frees a slot it did not take.
    for (const release of held) release();
    for (const release of held) release();
    const refilled = [acquireLargeOperation(one), acquireLargeOperation(one)];
    expect(refilled.every(release => typeof release === "function")).toBe(true);
    expect(acquireLargeOperation(one)).toBeNull();
    for (const release of [...refilled, elsewhere[1], reused]) release!();
  });

  it("shares one budget between every caller that names the same runtime object", () => {
    const runtime = { supported: true };
    // API, unix and MCP each receive the same runtime value from bootstrap.
    const api = acquireLargeOperation(runtime), mcp = acquireLargeOperation(runtime);
    expect(api && mcp).toBeTruthy();
    expect(acquireLargeOperation(runtime)).toBeNull();
    mcp!();
    const unix = acquireLargeOperation(runtime);
    expect(unix).toBeTypeOf("function");
    api!(); unix!();
  });

  it("refuses a busy budget as the listener's retryable capacity refusal", () => {
    const signal = new AbortController().signal;
    expect(operationsRequestFailure(new BoundaryError(503, "listener_capacity"), signal, false)).toEqual({
      category: "busy", reason: "listener_capacity", status: 503, retry: "retry", effect: null });
    // Every other boundary refusal keeps its existing mapping.
    expect(operationsRequestFailure(new BoundaryError(503, "provider_unavailable"), signal, false)).toMatchObject({ category: "unavailable", reason: "provider_unavailable" });
    expect(operationsRequestFailure(new BoundaryError(413, "request_too_large"), signal, false)).toMatchObject({ category: "payload_too_large", reason: "request_too_large" });
    expect(operationsRequestFailure(new BoundaryError(400, "listener_capacity"), signal, false)).toMatchObject({ category: "invalid_request", reason: "listener_capacity" });
  });
});

describe("operations request deadline: the request timer and the body read of one budget (D3-3c)", () => {
  const DEADLINE = 100;
  const timedOutRefusal = { category: "unavailable", reason: "request_timed_out", status: 503, retry: "retry", effect: null };
  /**
   * One request's two timers in the listeners' order: the request timer first, then a partial body read with the
   * same `deadlineMs`. Both fire at the same fake instant; `clockAtDeadline` is what the request timer's monotonic
   * clock reads then. Below the deadline it re-arms for the remainder, so the reader's timer refuses first.
   */
  const race = async (clockAtDeadline: number) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let clock = 0, timedOut = false;
      const abort = new AbortController();
      const timer = startOperationsRequestTimer({ deadlineMs: DEADLINE, now: () => clock, expire: () => { timedOut = true; abort.abort(); } });
      const request = manual();
      const reading = readBoundedBody(request as never, { limit: 1024, timeoutMs: DEADLINE, signal: abort.signal })
        .then(() => { throw new Error("the partial body completed"); }, (error: unknown) => error);
      request.push("{");
      await new Promise<void>(resolve => setImmediate(resolve));
      clock = clockAtDeadline;
      vi.advanceTimersByTime(DEADLINE);
      const error = await reading;
      const first = { timedOut, aborted: abort.signal.aborted };
      // The request timer's remainder: the request expires a moment later, which changes no answer.
      clock = DEADLINE + 1;
      vi.advanceTimersByTime(1);
      const later = { timedOut, aborted: abort.signal.aborted };
      timer.stop();
      return { error, signal: abort.signal, first, later };
    } finally { vi.useRealTimers(); }
  };

  it("answers request_timed_out when the request timer expires first and aborts the read", async () => {
    const { error, signal, first } = await race(DEADLINE);
    expect(first).toEqual({ timedOut: true, aborted: true });
    expect(error).toBeInstanceOf(BodyReadAbortedError);
    expect(operationsRequestFailure(error, signal, first.timedOut)).toEqual(timedOutRefusal);
  });

  it("answers request_timed_out when the reader's timer refuses first while the request timer re-arms", async () => {
    const { error, signal, first, later } = await race(DEADLINE - 0.5);
    // The reader refused on its own deadline: nothing aborted it and the request timer has not expired yet.
    expect(first).toEqual({ timedOut: false, aborted: false });
    expect(error).toBeInstanceOf(BoundaryError);
    expect(error).not.toBeInstanceOf(BodyReadAbortedError);
    expect(error).toMatchObject({ status: 408, code: "request_timeout" });
    expect(operationsRequestFailure(error, new AbortController().signal, false)).toEqual(timedOutRefusal);
    // Once the remainder elapsed too, the same answer.
    expect(later).toEqual({ timedOut: true, aborted: true });
    expect(operationsRequestFailure(error, signal, later.timedOut)).toEqual(timedOutRefusal);
  });

  it("treats only the reader's exact 408 request_timeout as the deadline and keeps every other refusal", () => {
    const idle = new AbortController().signal;
    const stopped = new AbortController(); stopped.abort();
    expect(operationsRequestFailure(new BoundaryError(408, "request_timeout"), idle, false)).toEqual(timedOutRefusal);
    expect(operationsRequestFailure(new BoundaryError(408, "request_timeout"), stopped.signal, false)).toEqual(timedOutRefusal);
    // Neither the status nor the code alone is the deadline.
    expect(operationsRequestFailure(new BoundaryError(408, "invalid_request"), idle, false)).toEqual({
      category: "invalid_request", reason: "invalid_request", status: 400, retry: "none", effect: null });
    expect(operationsRequestFailure(new BoundaryError(400, "request_timeout"), idle, false)).toMatchObject({ category: "invalid_request", reason: "request_timeout", status: 400 });
    expect(operationsRequestFailure(new BoundaryError(503, "request_timeout"), idle, false)).toMatchObject({ category: "unavailable", reason: "request_timeout", status: 503 });
    // Explicit cancellation of a read keeps its answer; an unaborted interrupted read stays invalid.
    expect(operationsRequestFailure(new BodyReadAbortedError(), stopped.signal, false)).toEqual({
      category: "unavailable", reason: "request_cancelled", status: 503, retry: "retry", effect: null });
    expect(operationsRequestFailure(new BodyReadAbortedError(), idle, false)).toMatchObject({ category: "invalid_request", reason: "invalid_request", status: 400 });
    // Body limits and capacity keep theirs, under cancellation too.
    expect(operationsRequestFailure(new BoundaryError(413, "request_too_large"), stopped.signal, false)).toMatchObject({ category: "payload_too_large", reason: "request_too_large", status: 413 });
    expect(operationsRequestFailure(new BoundaryError(503, "listener_capacity"), idle, false)).toMatchObject({ category: "busy", reason: "listener_capacity", status: 503 });
  });
});

describe("bounded body: large-body question", () => {
  it("reads as before without the callback, above the threshold too", async () => {
    const body = Buffer.concat([bytes(THRESHOLD), bytes(KIB, "b")]);
    await expect(read(streamed([body.subarray(0, THRESHOLD), body.subarray(THRESHOLD)]))).resolves.toBe(body.toString());
    await expect(read(streamed([body], { "content-length": String(body.length) }))).resolves.toBe(body.toString());
    // The limit and its refusals are unchanged.
    await expect(read(streamed([bytes(9)]), { limit: 8 })).rejects.toMatchObject({ status: 413, code: "request_too_large" });
  });

  it("never asks for a body within the threshold", async () => {
    const onLargeBody = vi.fn(() => false);
    await expect(read(streamed([bytes(THRESHOLD - 1), bytes(1)]), { onLargeBody })).resolves.toHaveLength(THRESHOLD);
    await expect(read(streamed([bytes(THRESHOLD)], { "content-length": String(THRESHOLD) }), { onLargeBody })).resolves.toHaveLength(THRESHOLD);
    expect(onLargeBody).not.toHaveBeenCalled();
  });

  it("asks once, before any data, for a declared length above the threshold", async () => {
    const request = manual({ "content-length": String(THRESHOLD + 1) });
    const onLargeBody = vi.fn(() => false);
    const pending = read(request, { onLargeBody });
    await expect(pending).rejects.toBeInstanceOf(BoundaryError);
    await expect(pending).rejects.toMatchObject(capacity);
    expect(onLargeBody).toHaveBeenCalledTimes(1);
    // Refused before the read began: no listener was ever attached.
    expect(request.listenerCount("data")).toBe(0);
    expect(request.listenerCount("end")).toBe(0);

    const allowed = vi.fn(() => true);
    const body = Buffer.concat([bytes(THRESHOLD), bytes(1, "z")]);
    // Allowed by its declared length, the streamed count above the threshold is not asked again.
    await expect(read(streamed([body.subarray(0, THRESHOLD), body.subarray(THRESHOLD)], { "content-length": String(body.length) }), { onLargeBody: allowed }))
      .resolves.toBe(body.toString());
    expect(allowed).toHaveBeenCalledTimes(1);
  });

  it("asks once, at the chunk that crosses the threshold of a streamed body, and keeps that chunk only when allowed", async () => {
    const request = manual();
    let seen = 0;
    // Registered first, so it counts each chunk before the reader handles it.
    request.on("data", () => { seen++; });
    const asked: number[] = [];
    const onLargeBody = vi.fn(() => { asked.push(seen); return true; });
    const pending = read(request, { onLargeBody });
    const parts = [bytes(THRESHOLD - 10), bytes(10, "b"), bytes(1, "c"), bytes(KIB, "d")];
    for (const part of parts) request.push(part);
    request.push(null);
    await expect(pending).resolves.toBe(Buffer.concat(parts).toString());
    // Asked during the third chunk, the first beyond the threshold, and never again.
    expect(asked).toEqual([3]);
    expect(onLargeBody).toHaveBeenCalledTimes(1);
  });

  it("refuses a streamed body when the answer is false, before retaining it, and removes its listeners", async () => {
    const request = manual();
    const onLargeBody = vi.fn(() => false);
    const pending = read(request, { onLargeBody });
    request.push(bytes(THRESHOLD));
    request.push(bytes(1));
    await expect(pending).rejects.toMatchObject(capacity);
    expect(onLargeBody).toHaveBeenCalledTimes(1);
    expect(request.listenerCount("data")).toBe(0);
    expect(request.listenerCount("end")).toBe(0);
    expect(request.listenerCount("error")).toBe(0);
    expect(request.isPaused()).toBe(true);
  });

  it("treats a throw or any answer other than true as a refusal, inside the data event", async () => {
    const unhandled = vi.fn();
    process.on("uncaughtException", unhandled);
    try {
      for (const onLargeBody of [() => { throw new Error("callback failed"); }, () => 1 as unknown as boolean, () => "true" as unknown as boolean]) {
        const request = manual();
        const pending = read(request, { onLargeBody });
        request.push(bytes(THRESHOLD + 1));
        await expect(pending).rejects.toMatchObject(capacity);
        expect(request.listenerCount("data")).toBe(0);
      }
      const declared = read(manual({ "content-length": String(THRESHOLD + 1) }), { onLargeBody: () => { throw new Error("callback failed"); } });
      await expect(declared).rejects.toMatchObject(capacity);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("uncaughtException", unhandled);
    }
  });

  it("keeps the size refusal first: a body over its limit is refused without asking", async () => {
    const onLargeBody = vi.fn(() => true);
    const limit = THRESHOLD + 100;
    // Declared above the limit: refused before the question.
    await expect(read(manual({ "content-length": String(limit + 1) }), { limit, onLargeBody })).rejects.toMatchObject({ status: 413, code: "request_too_large" });
    // One chunk that crosses both: the limit decides.
    await expect(read(streamed([bytes(limit + 1)]), { limit, onLargeBody })).rejects.toMatchObject({ status: 413, code: "request_too_large" });
    expect(onLargeBody).not.toHaveBeenCalled();
    // Allowed, then over the limit later: asked once, then refused by size.
    await expect(read(streamed([bytes(THRESHOLD + 1), bytes(100)]), { limit, onLargeBody })).rejects.toMatchObject({ status: 413, code: "request_too_large" });
    expect(onLargeBody).toHaveBeenCalledTimes(1);
  });

  it("keeps a malformed or encoded request's refusal ahead of the question", async () => {
    const onLargeBody = vi.fn(() => true);
    await expect(read(manual({ "content-length": "1e9" }), { onLargeBody })).rejects.toMatchObject({ status: 400, code: "invalid_request" });
    await expect(read(manual({ "content-length": String(THRESHOLD + 1), "content-encoding": "gzip" }), { onLargeBody })).rejects.toMatchObject({ status: 400 });
    expect(onLargeBody).not.toHaveBeenCalled();
  });
});
