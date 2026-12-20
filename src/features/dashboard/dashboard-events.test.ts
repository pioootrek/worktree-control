import { describe, expect, it, vi } from "vitest";

import { connectDashboardEvents, consumeDashboardEvents } from "./dashboard-events";

function eventResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), { headers: { "Content-Type": "text/event-stream" } });
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** Yields one macrotask, after every queued promise continuation has run. */
function nextTurn(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

describe("dashboard event stream", () => {
  it("parses partial CRLF frames and multiline data", async () => {
    const events: Array<{ type: string; data: string }> = [];
    await consumeDashboardEvents(eventResponse([
      "event: rea",
      "dy\r\ndata: {\"revision\":0}\r\n\r\nevent: changed\r\ndata: first\r\n",
      "data: second\r\n\r\n",
    ]).body!, (type, data) => events.push({ type, data }));
    expect(events).toEqual([
      { type: "ready", data: "{\"revision\":0}" },
      { type: "changed", data: "first\nsecond" },
    ]);
  });

  it("authenticates with the session header alone and never sends a separate bearer", async () => {
    const headers: Array<Array<[string, string]>> = [];
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      headers.push([...new Headers(init?.headers).entries()].sort(([left], [right]) => left.localeCompare(right)));
      return new Response(new ReadableStream<Uint8Array>(), { headers: { "Content-Type": "text/event-stream" } });
    });
    // An option from an earlier client (a separate Knowledge credential) is not part of the request.
    const connection = connectDashboardEvents({
      token: "synthetic-event-secret",
      knowledgeToken: "synthetic-separate-secret",
      fetcher,
      onEvent: vi.fn(),
      onError: vi.fn(),
    } as Parameters<typeof connectDashboardEvents>[0]);
    await vi.waitFor(() => expect(headers).toHaveLength(1));
    expect(headers[0]).toEqual([["accept", "text/event-stream"], ["x-worktree-control-token", "synthetic-event-secret"]]);
    connection.close();
  });

  it("authenticates with a header, reconnects, and never puts the token in the URL", async () => {
    const activeCancel = vi.fn();
    const requests: Array<{ url: string; token: string | null }> = [];
    const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({
        url: String(input),
        token: new Headers(init?.headers).get("X-Worktree-Control-Token"),
      });
      if (requests.length === 1) return eventResponse(["event: ready\ndata: {}\n\n"]);
      return new Response(new ReadableStream<Uint8Array>({ cancel: activeCancel }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const ready = vi.fn();
    const connection = connectDashboardEvents({
      token: "synthetic-event-secret",
      fetcher,
      retryDelayMs: 0,
      onEvent: (type) => { if (type === "ready") ready(); },
      onError: vi.fn(),
    });
    await vi.waitFor(() => expect(requests).toHaveLength(2));
    expect(requests).toEqual([
      { url: "/api/events", token: "synthetic-event-secret" },
      { url: "/api/events", token: "synthetic-event-secret" },
    ]);
    expect(ready).toHaveBeenCalledOnce();
    expect(activeCancel).not.toHaveBeenCalled();
    connection.close();
    expect(activeCancel).toHaveBeenCalledOnce();
  });

  it("aborts an active stream and does not reconnect after close", async () => {
    let observedSignal: AbortSignal | undefined;
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        observedSignal?.addEventListener("abort", () => reject(observedSignal?.reason), { once: true });
      });
    });
    const connection = connectDashboardEvents({
      token: "synthetic-event-secret",
      fetcher,
      retryDelayMs: 0,
      onEvent: vi.fn(),
      onError: vi.fn(),
    });
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledOnce());
    connection.close();
    expect(observedSignal?.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("cancels a rejected response body before reconnecting", async () => {
    const cancel = vi.fn();
    const activeCancel = vi.fn();
    const fetcher = vi.fn(async () => {
      if (fetcher.mock.calls.length === 1) {
        return new Response(new ReadableStream({ cancel }), { status: 401 });
      }
      return new Response(new ReadableStream<Uint8Array>({ cancel: activeCancel }), {
        headers: { "Content-Type": "text/event-stream" },
      });
    });
    const connection = connectDashboardEvents({
      token: "stale-synthetic-secret",
      fetcher,
      retryDelayMs: 0,
      onEvent: vi.fn(),
      onError: vi.fn(),
    });

    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(cancel).toHaveBeenCalledOnce();
    expect(activeCancel).not.toHaveBeenCalled();
    connection.close();
    expect(activeCancel).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("backs off when streams flap immediately after the ready event", async () => {
    vi.useFakeTimers();
    try {
      const fetcher = vi.fn(async () => eventResponse(["event: ready\ndata: {}\n\n"]));
      const connection = connectDashboardEvents({
        token: "synthetic-event-secret",
        fetcher,
        retryDelayMs: 500,
        onEvent: vi.fn(),
        onError: vi.fn(),
      });

      await vi.advanceTimersByTimeAsync(0);
      expect(fetcher).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(500);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(fetcher).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetcher).toHaveBeenCalledTimes(3);
      connection.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops retrying and reports a rejected credential once", async () => {
    const fetcher = vi.fn(async () => new Response("Unauthorized", { status: 401 }));
    const onUnauthorized = vi.fn();
    const onError = vi.fn();
    const events = connectDashboardEvents({ token: "rotated", onEvent: () => undefined, onError, onUnauthorized, fetcher, retryDelayMs: 1 });
    await vi.waitFor(() => expect(onUnauthorized).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
    events.close();
  });

  it("reports nothing for a 401 that resolves after close and releases its held body", async () => {
    const response = deferred<Response>();
    const cancelHeld = deferred<void>();
    const cancel = vi.fn(() => cancelHeld.promise);
    // The fetcher ignores the abort signal and answers after close().
    const fetcher = vi.fn(() => response.promise);
    const onEvent = vi.fn();
    const onError = vi.fn();
    const onUnauthorized = vi.fn();
    const connection = connectDashboardEvents({ token: "synthetic-old-secret", fetcher, retryDelayMs: 0, onEvent, onError, onUnauthorized });
    expect(fetcher).toHaveBeenCalledOnce();

    connection.close();
    response.resolve(new Response(new ReadableStream({ cancel }), { status: 401 }));
    await nextTurn();
    expect(cancel).toHaveBeenCalledOnce();
    cancelHeld.resolve();
    await nextTurn();

    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reports a 401 while open without waiting for its held body cancellation", async () => {
    const cancelHeld = deferred<void>();
    const cancel = vi.fn(() => cancelHeld.promise);
    const fetcher = vi.fn(async () => new Response(new ReadableStream({ cancel }), { status: 401 }));
    const onError = vi.fn();
    const onUnauthorized = vi.fn();
    const connection = connectDashboardEvents({ token: "rotated", fetcher, retryDelayMs: 0, onEvent: vi.fn(), onError, onUnauthorized });

    await nextTurn();
    expect(cancel).toHaveBeenCalledOnce();
    expect(onUnauthorized).toHaveBeenCalledOnce();

    connection.close();
    cancelHeld.resolve();
    await nextTurn();
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("delivers no frame that is read after close and cancels a body that ignores the abort", async () => {
    const encoder = new TextEncoder();
    const source: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
    const cancel = vi.fn();
    // The body belongs to the fetcher, not to the aborted request, so the abort does not end it.
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { source.controller = controller; },
      cancel,
    }), { headers: { "Content-Type": "text/event-stream" } }));
    const onEvent = vi.fn();
    const onError = vi.fn();
    const connection = connectDashboardEvents({ token: "synthetic-old-secret", fetcher, retryDelayMs: 0, onEvent, onError, onUnauthorized: vi.fn() });
    source.controller?.enqueue(encoder.encode("event: ready\ndata: {}\n\n"));
    await nextTurn();
    expect(onEvent).toHaveBeenCalledExactlyOnceWith("ready", "{}");

    // The frame is already handed to the pending read when close() runs.
    source.controller?.enqueue(encoder.encode("event: changed\ndata: late\n\n"));
    connection.close();
    await nextTurn();

    expect(onEvent).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    expect(onError).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("delivers no later frame of the same chunk once a handler closes the stream", async () => {
    const encoder = new TextEncoder();
    const source: { controller?: ReadableStreamDefaultController<Uint8Array> } = {};
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { source.controller = controller; },
    }), { headers: { "Content-Type": "text/event-stream" } }));
    const types: string[] = [];
    const onError = vi.fn();
    const connection = connectDashboardEvents({
      token: "synthetic-old-secret",
      fetcher,
      retryDelayMs: 0,
      onEvent: (type) => {
        types.push(type);
        connection.close();
      },
      onError,
    });
    source.controller?.enqueue(encoder.encode("event: ready\ndata: {}\n\nevent: changed\ndata: late\n\n"));
    await nextTurn();

    expect(types).toEqual(["ready"]);
    expect(onError).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });
});
