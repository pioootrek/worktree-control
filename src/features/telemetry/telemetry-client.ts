import { TestRunFailure, type TestRunSession } from "@/features/verification/test-run-session";
import { HISTORY_PAGE_SIZE } from "./telemetry-model";
import type { TelemetryComparison, TelemetryFilter, TelemetryMetrics, TelemetryPage } from "./telemetry-types";

export type TelemetryErrorKind = "forbidden" | "failed";

/** A safe, classified read failure. The message is the session's fixed, localized text: never the controller's. */
export class TelemetryRequestError extends Error {
  constructor(readonly kind: TelemetryErrorKind, message: string) {
    super(message);
    this.name = "TelemetryRequestError";
  }
}

/**
 * A failure of one analysis read: a refusal of access is `forbidden`, anything else `failed` with the session's
 * fixed text. A lost login was already reported by the session; a cancellation is passed on unchanged.
 */
export function telemetryFailure(cause: unknown): TelemetryRequestError {
  if (cause instanceof TelemetryRequestError) return cause;
  if (cause instanceof TestRunFailure) return new TelemetryRequestError(cause.read === "access" ? "forbidden" : "failed", cause.message);
  return new TelemetryRequestError("failed", "");
}

async function read<T>(run: () => Promise<T>, signal: AbortSignal): Promise<T> {
  try { return await run(); } catch (cause) {
    if (signal.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    throw telemetryFailure(cause);
  }
}

export function fetchTestMetrics(session: TestRunSession, filter: TelemetryFilter, signal: AbortSignal): Promise<TelemetryMetrics> {
  return read(() => session.read("test_run.metrics", filter, signal), signal);
}

export function fetchTestHistory(session: TestRunSession, filter: TelemetryFilter, cursor: string | null, signal: AbortSignal, limit = HISTORY_PAGE_SIZE): Promise<TelemetryPage> {
  const page = { ...filter, limit: Math.min(50, Math.max(1, Math.trunc(limit))), ...(cursor ? { cursor } : {}) };
  return read(() => session.read("test_run.history_list", page, signal), signal);
}

export function fetchTestComparison(session: TestRunSession, leftRunId: string, rightRunId: string, signal: AbortSignal): Promise<TelemetryComparison> {
  return read(() => session.read("test_run.compare", { leftRunId, rightRunId }, signal), signal);
}

export function isAbort(cause: unknown): boolean {
  return cause instanceof DOMException && cause.name === "AbortError";
}

/**
 * One slot of in-flight work: starting a request aborts its predecessor, and a
 * response is accepted only while it is still the newest request for the slot.
 */
export function latestRequestSlot() {
  let generation = 0;
  let controller: AbortController | null = null;
  return {
    begin() {
      controller?.abort();
      const own = new AbortController();
      controller = own;
      const id = ++generation;
      return { signal: own.signal, current: () => id === generation && !own.signal.aborted };
    },
    cancel() {
      generation += 1;
      controller?.abort();
      controller = null;
    },
  };
}
