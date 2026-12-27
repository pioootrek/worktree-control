import { openEventStream, type ProjectReadCredential } from "@/features/projects/project-reads-client";
import { START_RETRY_MS } from "@/lib/retry";
import { decodeEventFrame, type EventFrame } from "@/shared/contracts/event-operations";

const MAX_EVENT_BYTES = 64 * 1024;
const MAX_RETRY_DELAY_MS = 10_000;
const STABLE_CONNECTION_MS = 30_000;
/** After a refusal for load, for too many streams or for missing authority: nothing is urgent. */
const REFUSED_RETRY_DELAY_MS = 15_000;
const MAX_REFUSED_RETRY_DELAY_MS = 60_000;
/** What a refusal's body may take: a small one that arrives with its status. */
const REFUSAL_BYTES = 4 * 1024;
const REFUSAL_BODY_MS = 2_000;
/** A tab hidden this long gives its stream back; an account may hold only a few. */
export const HIDDEN_STREAM_LIMIT_MS = 60_000;
/** The controller sends a heartbeat every 20 s. A stream silent for longer than three of them is gone without a word. */
export const SILENT_STREAM_LIMIT_MS = 65_000;

type EventHandler = (type: string, data: string) => void;
type Visibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;
/** A frame that says something changed. */
export type ChangeFrame = Extract<EventFrame, { type: "changed" | "knowledge-changed" }>;

/**
 * Reads server-sent events from `body`. Once `signal` aborts, no further event is
 * delivered and the reader is cancelled, even when the body itself ignores the abort.
 */
export async function consumeEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: EventHandler,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventType = "message";
  let dataLines: string[] = [];
  let eventBytes = 0;

  const acceptLine = (line: string) => {
    if (line === "") {
      if (dataLines.length && !signal?.aborted) onEvent(eventType, dataLines.join("\n"));
      eventType = "message";
      dataLines = [];
      eventBytes = 0;
      return;
    }
    if (line.startsWith(":")) return;
    const separator = line.indexOf(":");
    const field = separator === -1 ? line : line.slice(0, separator);
    const value = separator === -1 ? "" : line.slice(separator + 1).replace(/^ /, "");
    if (field === "event") eventType = value;
    if (field === "data") dataLines.push(value);
    eventBytes += line.length;
    if (eventBytes > MAX_EVENT_BYTES) throw new Error("An event exceeded the size limit.");
  };

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    if (signal?.aborted) {
      onAbort();
      return;
    }
    while (true) {
      const { done, value } = await reader.read();
      if (signal?.aborted) break;
      buffer += decoder.decode(value, { stream: !done });
      let newline = buffer.indexOf("\n");
      while (newline !== -1 && !signal?.aborted) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        acceptLine(line);
        newline = buffer.indexOf("\n");
      }
      if (buffer.length > MAX_EVENT_BYTES) throw new Error("An event exceeded the size limit.");
      if (done) break;
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
}

/**
 * Whether a 503 says that the controller cannot use its data for now, such as on a full disk. It then answers again as
 * soon as it can, unlike a controller with too much to do, which is asked slowly.
 */
async function withoutData(response: Response): Promise<boolean> {
  if (!response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("application/json")) return false;
  const reader = response.body.getReader();
  const release = () => { void reader.cancel().catch(() => undefined); };
  // A body that does not end is not waited for: cancelled, it reads as cut short.
  const limit = setTimeout(release, REFUSAL_BODY_MS);
  try {
    const decoder = new TextDecoder();
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      text += decoder.decode(value, { stream: !done });
      if (text.length > REFUSAL_BYTES) return false;
      if (done) break;
    }
    const { error } = JSON.parse(text) as { error?: { reason?: unknown; retry?: unknown } };
    return error?.reason === "database_unavailable" && error.retry === "retry";
  } catch {
    return false;
  } finally {
    clearTimeout(limit);
    release();
    reader.releaseLock();
  }
}

/** Releases a body this client will not read, without waiting for its source to acknowledge. */
function releaseBody(response: Response): void {
  void response.body?.cancel().catch(() => undefined);
}

function waitForRetry(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const settle = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", settle);
      resolve();
    };
    const timeout = setTimeout(settle, delayMs);
    if (signal.aborted) settle();
    else signal.addEventListener("abort", settle);
  });
}

export interface EventSubscription {
  /** The session's own credential, as every read of the session sends it. */
  credential: ProjectReadCredential;
  onChange: (frame: ChangeFrame) => void;
  /**
   * The stream is open. It replays nothing, so what changed before is unknown: everything shown is read again, after the
   * first connection as well as after every later one.
   */
  onReady: () => void;
  /**
   * The session may not read the stream at the moment. Everything shown is read again, which shows the authority that is
   * left; the subscription goes on. Reported once until the stream opens again.
   */
  onDenied: () => void;
  /**
   * There is no live stream: it broke, fell silent, could not be made or was refused for load. Another attempt follows.
   * `data`: the controller refused it because it cannot use its data for now.
   */
  onLost: (reason: "connection" | "data") => void;
  /**
   * A rejected credential cannot recover by retrying; the subscription stops and reports it once.
   * No callback runs after `close()`, including for a response or frame that arrives later.
   */
  onUnauthorized: () => void;
  retryDelayMs?: number;
  page?: Visibility;
}

/**
 * The one event stream of a tab's session (`events.subscribe`). It holds one connection at a time and opens the next
 * after a bounded delay. A stream the controller ends in order is only opened again; a broken, silent or failed one is
 * also reported. A refusal for load, for too many streams or for missing authority is reported and retried slowly; one
 * by a controller that cannot use its data is retried every few seconds. An attempt that gets no answer at all ends like
 * a silent stream, so another one always follows. A tab hidden for `HIDDEN_STREAM_LIMIT_MS` closes its connection and
 * opens another when it is shown.
 */
export function subscribeEvents({
  credential, onChange, onReady, onDenied, onLost, onUnauthorized, retryDelayMs = 500, page = document,
}: EventSubscription): { close(): void } {
  let closed = false;
  let paused = false;
  let connection = new AbortController();
  let resume: () => void = () => undefined;
  let hiddenTimer: ReturnType<typeof setTimeout> | undefined;

  const watchVisibility = () => {
    clearTimeout(hiddenTimer);
    if (page.hidden) {
      hiddenTimer = setTimeout(() => {
        paused = true;
        connection.abort();
      }, HIDDEN_STREAM_LIMIT_MS);
    } else if (paused) {
      paused = false;
      resume();
    }
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(hiddenTimer);
    page.removeEventListener("visibilitychange", watchVisibility);
    connection.abort();
    resume();
  };
  page.addEventListener("visibilitychange", watchVisibility);
  watchVisibility();

  void (async () => {
    let denied = false;
    let retryDelay = retryDelayMs;
    let refusedDelay = REFUSED_RETRY_DELAY_MS;
    while (!closed) {
      if (paused) {
        await new Promise<void>((resolve) => { resume = resolve; });
        continue;
      }
      connection = new AbortController();
      const { signal } = connection;
      let openedAt: number | null = null;
      let refused = false;
      let dataMissing = false;
      let silent = false;
      let silence: ReturnType<typeof setTimeout> | undefined;
      const heard = () => {
        clearTimeout(silence);
        silence = setTimeout(() => {
          silent = true;
          connection.abort();
        }, SILENT_STREAM_LIMIT_MS);
      };
      try {
        heard();
        const response = await openEventStream(credential, signal);
        // A request may still answer although it was aborted.
        if (signal.aborted) {
          releaseBody(response);
          continue;
        }
        if (response.status === 401) {
          // The status decides; a slow body cancellation must not delay the report or let it arrive after close().
          close();
          releaseBody(response);
          onUnauthorized();
          return;
        }
        refused = response.status === 403 || response.status === 429 || response.status === 503;
        if (refused) {
          dataMissing = response.status === 503 && await withoutData(response);
          if (signal.aborted) continue;
          releaseBody(response);
          if (response.status !== 403) onLost(dataMissing ? "data" : "connection");
          else if (!denied) {
            denied = true;
            onDenied();
          }
        } else {
          if (!response.ok || !response.body || !response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) {
            releaseBody(response);
            throw new Error("The controller did not open an event stream.");
          }
          openedAt = Date.now();
          heard();
          await consumeEventStream(response.body, (type, data) => {
            const frame = decodeEventFrame(type, data);
            heard();
            if (frame.type === "ready") {
              denied = false;
              refusedDelay = REFUSED_RETRY_DELAY_MS;
              onReady();
            } else if (frame.type !== "heartbeat") {
              onChange(frame);
            }
          }, signal);
        }
      } catch {
        if (!signal.aborted) onLost("connection");
      } finally {
        // Its timer must not outlive an attempt: it would abort the next one.
        clearTimeout(silence);
        if (silent && !closed && !paused) onLost("connection");
      }
      if (signal.aborted) continue;
      if (dataMissing) {
        await waitForRetry(START_RETRY_MS, signal);
        continue;
      }
      if (refused) {
        await waitForRetry(refusedDelay, signal);
        refusedDelay = Math.min(refusedDelay * 2, MAX_REFUSED_RETRY_DELAY_MS);
        continue;
      }
      if (openedAt !== null && Date.now() - openedAt >= STABLE_CONNECTION_MS) retryDelay = retryDelayMs;
      await waitForRetry(retryDelay, signal);
      retryDelay = Math.min(Math.max(retryDelayMs, retryDelay * 2), MAX_RETRY_DELAY_MS);
    }
  })();

  return { close };
}
