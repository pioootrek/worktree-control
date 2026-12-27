import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { consumeEventStream, HIDDEN_STREAM_LIMIT_MS, SILENT_STREAM_LIMIT_MS, subscribeEvents, type EventSubscription } from "./event-stream";

const TOKEN = `wsi_11111111-1111-4111-8111-111111111111_${"a".repeat(64)}`;
const READY = "event: ready\ndata: {\"epoch\":\"run-1\"}\n\n";
const CHANGED = "event: changed\ndata: {\"kinds\":[\"runtime\"],\"registrationIds\":[\"alpha\"],\"all\":false}\n\n";
const STREAM = { headers: { "Content-Type": "text/event-stream" } };
const encoder = new TextEncoder();

/** A stream that sends its chunks and ends. */
const ended = (...chunks: string[]) => new Response(new ReadableStream({
  start(controller) {
    for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
    controller.close();
  },
}), STREAM);

/** A stream that stays open, with its source. */
function held(...chunks: string[]) {
  const cancel = vi.fn();
  let source!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { source = controller; }, cancel }), STREAM);
  for (const chunk of chunks) source.enqueue(encoder.encode(chunk));
  return { response, cancel, send: (chunk: string) => source.enqueue(encoder.encode(chunk)), fail: () => source.error(new Error("reset")) };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** Yields one macrotask, after every queued promise continuation has run. */
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

function fakePage() {
  const target = new EventTarget();
  const page = {
    hidden: false,
    addEventListener: target.addEventListener.bind(target) as Document["addEventListener"],
    removeEventListener: target.removeEventListener.bind(target) as Document["removeEventListener"],
  };
  return { page, show(hidden: boolean) { page.hidden = hidden; target.dispatchEvent(new Event("visibilitychange")); } };
}

const fetcher = vi.fn<typeof fetch>();
function subscribe(options: Partial<EventSubscription> = {}) {
  const calls = { onChange: vi.fn(), onReady: vi.fn(), onDenied: vi.fn(), onLost: vi.fn(), onUnauthorized: vi.fn() };
  const subscription = subscribeEvents({ credential: { kind: "installation", token: TOKEN }, retryDelayMs: 0, page: fakePage().page, ...calls, ...options });
  return { ...calls, close: subscription.close };
}

beforeEach(() => { fetcher.mockReset(); vi.stubGlobal("fetch", fetcher); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe("event stream", () => {
  it("parses partial CRLF frames and multiline data", async () => {
    const events: Array<{ type: string; data: string }> = [];
    await consumeEventStream(ended(
      "event: rea",
      "dy\r\ndata: {\"revision\":0}\r\n\r\nevent: changed\r\ndata: first\r\n",
      "data: second\r\n\r\n",
    ).body!, (type, data) => events.push({ type, data }));
    expect(events).toEqual([
      { type: "ready", data: "{\"revision\":0}" },
      { type: "changed", data: "first\nsecond" },
    ]);
  });

  it("sends exactly the session's own credential and never the token in the URL or a coordination session", async () => {
    fetcher.mockImplementation(async () => held().response);
    const sent = async (credential: EventSubscription["credential"]) => {
      fetcher.mockClear();
      const { close } = subscribe({ credential });
      await nextTurn();
      close();
      const [url, init] = fetcher.mock.calls[0]!;
      expect(url).toBe("/api/operations/events.subscribe");
      expect(init).toMatchObject({ method: "POST", body: "{}", mode: "same-origin", redirect: "error", cache: "no-store" });
      return { credentials: init!.credentials, headers: Object.fromEntries(new Headers(init!.headers).entries()) };
    };
    const headers = { accept: "text/event-stream", "content-type": "application/json" };
    expect(await sent({ kind: "installation", token: TOKEN })).toEqual({ credentials: "omit", headers: { ...headers, authorization: `Bearer ${TOKEN}` } });
    expect(await sent({ kind: "open" })).toEqual({ credentials: "omit", headers });
    expect(await sent({ kind: "session" })).toEqual({ credentials: "same-origin", headers });
  });

  it("delivers decoded changes, keeps a heartbeat to itself and reports every opening", async () => {
    const second = held(READY);
    fetcher.mockResolvedValueOnce(ended(READY, "event: heartbeat\ndata: {}\n\n", CHANGED)).mockResolvedValueOnce(second.response);
    const events = subscribe();
    await vi.waitFor(() => expect(events.onReady).toHaveBeenCalledTimes(2));
    expect(events.onChange).toHaveBeenCalledExactlyOnceWith({ type: "changed", kinds: ["runtime"], registrationIds: ["alpha"], all: false });
    // The controller ends every stream in order after a while; that alone is no lost connection.
    expect(events.onLost).not.toHaveBeenCalled();
    events.close();
    expect(second.cancel).toHaveBeenCalledOnce();
  });

  it("reports a broken connection and a malformed frame, and reconnects", async () => {
    const broken = held(READY);
    const malformed = held(READY, "event: changed\ndata: {\"kinds\":[\"unheard-of\"]}\n\n");
    fetcher.mockResolvedValueOnce(broken.response).mockResolvedValueOnce(malformed.response).mockResolvedValue(held(READY).response);
    const events = subscribe();
    await nextTurn();
    broken.fail();
    await vi.waitFor(() => expect(events.onReady).toHaveBeenCalledTimes(3));
    expect(events.onLost).toHaveBeenCalledTimes(2);
    expect(events.onChange).not.toHaveBeenCalled();
    expect(malformed.cancel).toHaveBeenCalledOnce();
    events.close();
  });

  it("aborts an active request and does not reconnect after close", async () => {
    fetcher.mockImplementation((_input, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error), { once: true });
    }));
    const events = subscribe();
    await nextTurn();
    events.close();
    expect(fetcher.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(events.onLost).not.toHaveBeenCalled();
  });

  it("backs off when streams flap immediately after the ready event", async () => {
    vi.useFakeTimers();
    fetcher.mockImplementation(async () => ended(READY));
    const events = subscribe({ retryDelayMs: 500 });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
    events.close();
  });

  it.each([429, 503])("retries a stream refused with %i slowly and reports that nothing is live", async (status) => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    fetcher.mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { status })).mockResolvedValue(held(READY).response);
    const events = subscribe();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cancel).toHaveBeenCalledOnce();
    expect(events.onLost).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(events.onReady).toHaveBeenCalledOnce();
    expect(events.onDenied).not.toHaveBeenCalled();
    expect(events.onLost).toHaveBeenCalledOnce();
    events.close();
  });

  const refused = (reason: string, retry: string) => new Response(
    JSON.stringify({ error: { category: "unavailable", status: 503, reason, retry, effect: null } }),
    { status: 503, headers: { "Content-Type": "application/json; charset=utf-8" } });

  it("asks a controller that cannot use its data for now again every few seconds, and says why nothing is live", async () => {
    vi.useFakeTimers();
    for (let attempt = 0; attempt < 6; attempt++) fetcher.mockResolvedValueOnce(refused("database_unavailable", "retry"));
    fetcher.mockResolvedValue(held(READY).response);
    const events = subscribe();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(events.onLost.mock.calls).toEqual(Array(6).fill(["data"]));
    expect(events.onReady).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(events.onReady).toHaveBeenCalledOnce();
    events.close();
  });

  it.each([["database_unavailable", "none"], ["temporarily_unavailable", "retry"]])("asks slowly after %s with retry %s", async (reason, retry) => {
    vi.useFakeTimers();
    fetcher.mockResolvedValueOnce(refused(reason, retry)).mockResolvedValue(held(READY).response);
    const events = subscribe();
    await vi.advanceTimersByTimeAsync(14_999);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(events.onLost.mock.calls).toEqual([["connection"]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(events.onReady).toHaveBeenCalledOnce();
    events.close();
  });

  it("does not wait for a refusal whose body never ends", async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    fetcher.mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 503, headers: { "Content-Type": "application/json" } }));
    const events = subscribe();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(events.onLost.mock.calls).toEqual([["connection"]]);
    expect(cancel).toHaveBeenCalledOnce();
    events.close();
  });

  it("gives up a request that is never answered, reports it and sends another", async () => {
    vi.useFakeTimers();
    fetcher.mockImplementationOnce((_input, init) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason as Error), { once: true });
    })).mockResolvedValue(held(READY).response);
    const events = subscribe();
    await vi.advanceTimersByTimeAsync(SILENT_STREAM_LIMIT_MS - 1);
    expect(fetcher).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(events.onLost.mock.calls).toEqual([["connection"]]);
    expect(events.onReady).toHaveBeenCalledOnce();
    events.close();
  });

  it("keeps the next stream when an abandoned request is answered late", async () => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    const next = held(READY);
    fetcher.mockImplementationOnce(() => late.promise).mockResolvedValue(next.response);
    const { page, show } = fakePage();
    const events = subscribe({ page });
    show(true);
    await vi.advanceTimersByTimeAsync(HIDDEN_STREAM_LIMIT_MS);
    show(false);
    late.resolve(held(READY).response);
    await vi.advanceTimersByTimeAsync(0);
    expect(events.onReady).toHaveBeenCalledOnce();
    // The first request's limit passes; the stream that replaced it goes on.
    await vi.advanceTimersByTimeAsync(SILENT_STREAM_LIMIT_MS - 1);
    expect(next.cancel).not.toHaveBeenCalled();
    expect(events.onLost).not.toHaveBeenCalled();
    events.close();
  });

  it("gives up a stream without a heartbeat, reports it and opens another", async () => {
    vi.useFakeTimers();
    const first = held(READY);
    fetcher.mockResolvedValueOnce(first.response).mockResolvedValue(held(READY).response);
    const events = subscribe();
    await vi.advanceTimersByTimeAsync(SILENT_STREAM_LIMIT_MS - 1);
    first.send("event: heartbeat\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(SILENT_STREAM_LIMIT_MS - 1);
    expect([first.cancel.mock.calls.length, events.onLost.mock.calls.length]).toEqual([0, 0]);
    await vi.advanceTimersByTimeAsync(1);
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(events.onLost).toHaveBeenCalledOnce();
    expect(events.onReady).toHaveBeenCalledTimes(2);
    events.close();
    await vi.advanceTimersByTimeAsync(2 * SILENT_STREAM_LIMIT_MS);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("reports missing authority once until the stream opens again, and keeps asking for it slowly", async () => {
    vi.useFakeTimers();
    const denied = () => new Response("{}", { status: 403 });
    fetcher.mockResolvedValueOnce(ended(READY)).mockResolvedValueOnce(denied()).mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(ended(READY)).mockResolvedValueOnce(denied()).mockResolvedValue(held(READY).response);
    const events = subscribe();
    await vi.advanceTimersByTimeAsync(10);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(events.onDenied).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(14_980);
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(20);
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(events.onDenied).toHaveBeenCalledOnce();
    // The authority is back for a moment: the next refusal is a new one.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(events.onReady).toHaveBeenCalledTimes(2);
    expect(events.onDenied).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(events.onReady).toHaveBeenCalledTimes(3);
    for (const callback of [events.onLost, events.onUnauthorized]) expect(callback).not.toHaveBeenCalled();
    events.close();
  });

  it("stops retrying and reports a rejected credential once, without waiting for its held body", async () => {
    const cancelHeld = deferred<void>();
    const cancel = vi.fn(() => cancelHeld.promise);
    fetcher.mockImplementation(async () => new Response(new ReadableStream({ cancel }), { status: 401 }));
    const events = subscribe();
    await nextTurn();
    expect(cancel).toHaveBeenCalledOnce();
    expect(events.onUnauthorized).toHaveBeenCalledOnce();
    events.close();
    cancelHeld.resolve();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events.onUnauthorized).toHaveBeenCalledOnce();
    expect(events.onLost).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reports nothing for a 401 that resolves after close and releases its body", async () => {
    const response = deferred<Response>();
    const cancel = vi.fn();
    // The fetcher ignores the abort signal and answers after close().
    fetcher.mockImplementation(() => response.promise);
    const events = subscribe();
    events.close();
    response.resolve(new Response(new ReadableStream({ cancel }), { status: 401 }));
    await nextTurn();
    expect(cancel).toHaveBeenCalledOnce();
    for (const callback of [events.onUnauthorized, events.onDenied, events.onLost, events.onChange, events.onReady]) expect(callback).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("delivers no frame that is read after close and cancels a body that ignores the abort", async () => {
    const stream = held(READY);
    fetcher.mockResolvedValue(stream.response);
    const events = subscribe();
    await nextTurn();
    expect(events.onReady).toHaveBeenCalledOnce();
    // The frame is already handed to the pending read when close() runs.
    stream.send(CHANGED);
    events.close();
    await nextTurn();
    expect(events.onChange).not.toHaveBeenCalled();
    expect(stream.cancel).toHaveBeenCalledOnce();
    expect(events.onLost).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("delivers no later frame of the same chunk once a handler closes the stream", async () => {
    fetcher.mockResolvedValue(held(READY + CHANGED).response);
    const onReady = vi.fn(() => events.close());
    const events = subscribe({ onReady });
    await nextTurn();
    expect(onReady).toHaveBeenCalledOnce();
    expect(events.onChange).not.toHaveBeenCalled();
    expect(events.onLost).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("gives the stream of a hidden tab back after a while and reads again when it is shown", async () => {
    vi.useFakeTimers();
    const first = held(READY);
    fetcher.mockResolvedValueOnce(first.response).mockResolvedValue(held(READY).response);
    const { page, show } = fakePage();
    const events = subscribe({ page });
    await vi.advanceTimersByTimeAsync(0);
    // A short absence changes nothing.
    show(true);
    await vi.advanceTimersByTimeAsync(HIDDEN_STREAM_LIMIT_MS - 1);
    show(false);
    first.send("event: heartbeat\ndata: {}\n\n");
    await vi.advanceTimersByTimeAsync(HIDDEN_STREAM_LIMIT_MS);
    expect(first.cancel).not.toHaveBeenCalled();

    first.send("event: heartbeat\ndata: {}\n\n");
    show(true);
    await vi.advanceTimersByTimeAsync(HIDDEN_STREAM_LIMIT_MS);
    expect(first.cancel).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(10 * HIDDEN_STREAM_LIMIT_MS);
    expect(fetcher).toHaveBeenCalledTimes(1);
    show(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(events.onReady).toHaveBeenCalledTimes(2);
    expect(events.onLost).not.toHaveBeenCalled();
    events.close();
    show(true);
    show(false);
    await vi.advanceTimersByTimeAsync(HIDDEN_STREAM_LIMIT_MS);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});
