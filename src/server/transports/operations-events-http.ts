import type { ServerResponse } from "node:http";
import type { PublicOperationError } from "@/shared/contracts/operations";
import type { AnyOperation, AuthenticationContext, OperationRunner, ReadReleaseResult } from "../modules/operations";

/** How long an ended response may take to flush before its connection is destroyed. */
export const EVENTS_END_GRACE_MS = 5_000;

export interface OperationsEventsRequest {
  runner: Pick<OperationRunner, "streamRelease">;
  operation: AnyOperation;
  context: AuthenticationContext;
  body: unknown;
  response: ServerResponse;
  idempotencyKey?: string;
  /** The listener's current policy, asked for every frame. */
  eligible(): boolean;
  /** The request's absolute deadline, for the opening alone. */
  deadline: number;
  /** Ends the stream whenever it aborts, before and after the opening. */
  signal: AbortSignal;
  /** Synchronous write of a refusal before the first frame, inside the admitted phase that established it. */
  refuse(error: PublicOperationError): void;
}

/**
 * `opened`: the head and the first frame are written, and this adapter alone
 * owns the response; `closed` settles, never rejects, once the stream released
 * everything and the response finished or its connection is gone. Any other
 * answer opened no stream and is handled like a read's: a returned refusal is
 * still to be written, `commit_failed` is to be terminated.
 */
export type OperationsEventsOpening = { status: "opened"; closed: Promise<void> } | ReadReleaseResult;

const HEAD = Object.freeze({
  "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-store, no-transform", "X-Accel-Buffering": "no",
  "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
});

/**
 * Serves one released stream as server-sent events (D3-8b). Each frame's
 * `type` is the event name and its other fields the JSON data. The runner
 * calls `commit` inside the admitted phase that decided the frame; nothing
 * here waits for the socket, and a socket that does not take a frame at once
 * ends the stream. Settles when the first frame or a refusal is out.
 */
export async function openOperationsEvents(request: OperationsEventsRequest): Promise<OperationsEventsOpening> {
  const { runner, operation, context, body, response, idempotencyKey, eligible, deadline, signal, refuse } = request;
  const stop = new AbortController();
  const abort = () => { stop.abort(); };
  signal.addEventListener("abort", abort, { once: true });
  response.once("close", abort);
  // Kept for the response's life: a late socket error is the end of this stream, never an unhandled event.
  response.on("error", abort);
  if (signal.aborted || response.destroyed) abort();

  const outcome = { opened: false, stalled: false };
  let announce!: () => void;
  const first = new Promise<void>(resolve => { announce = resolve; });
  const released = runner.streamRelease<object>(operation, context, body, {
    signal: stop.signal, idempotencyKey, deadline, eligible, refuse,
    connected: () => !stop.signal.aborted && !response.destroyed && !response.writableEnded,
    commit(frame) {
      const { type, ...data } = frame as { type: string };
      const text = `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      if (!response.headersSent) response.writeHead(200, HEAD);
      outcome.stalled = !response.write(text);
      outcome.opened = true;
      announce();
      return !outcome.stalled;
    },
  }).finally(() => {
    signal.removeEventListener("abort", abort);
    response.off("close", abort);
  });
  // A controller fault cuts the connection, so the browser says that its updates stopped; every other end is an orderly one.
  const closed = released.then(result => outcome.opened
    ? endResponse(response, outcome.stalled || result.status === "commit_failed" || (result.status === "ended" && result.error?.category === "internal")) : undefined);
  const result = await Promise.race([first, released]);
  return outcome.opened ? { status: "opened", closed } : result as ReadReleaseResult;
}

/** Ends an opened response, or destroys it when `broken` or when the client does not read the rest in time. */
function endResponse(response: ServerResponse, broken: boolean): Promise<void> | undefined {
  if (response.destroyed || response.writableFinished) return undefined;
  if (broken) { response.destroy(); return undefined; }
  return new Promise(resolve => {
    const settle = () => {
      clearTimeout(timer);
      response.off("finish", settle);
      response.off("close", settle);
      resolve();
    };
    const timer = setTimeout(() => { response.destroy(); settle(); }, EVENTS_END_GRACE_MS);
    timer.unref();
    response.once("finish", settle);
    response.once("close", settle);
    if (!response.writableEnded) response.end();
  });
}
