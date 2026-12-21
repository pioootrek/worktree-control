/**
 * The deadline of one operations request (API, unix and MCP), measured on a
 * monotonic clock from the request's start (D3-3c). There is one armed timer
 * at a time and its callback never decides alone: it compares the elapsed
 * time with the current total and re-arms only for the remainder. A delayed
 * callback therefore expires the request at once and never adds time, and an
 * extension never resets the elapsed time.
 *
 * The clock is read through the global `performance` at each sample, so a
 * test clock that replaces it controls the timer together with `setTimeout`.
 */
export interface OperationsRequestTimer {
  /**
   * Adds `ms` once to the request's total. Refused (0 is returned, nothing
   * changes) for anything but a positive safe integer, after a first
   * extension, and once the timer expired or stopped. When the original
   * deadline has already elapsed, even though its callback has not run yet,
   * the extension is refused and the request expires now. Returns the
   * milliseconds added.
   */
  extend(ms: number): number;
  /** Clears the timer; nothing expires afterwards. Idempotent. */
  stop(): void;
}

export function startOperationsRequestTimer(options: {
  /** The ordinary deadline from the start, in milliseconds. */
  deadlineMs: number;
  /** Called at most once, when the total elapsed; never after `stop`. */
  expire(): void;
  /** The monotonic clock in milliseconds; the global `performance.now()` by default. */
  now?: () => number;
}): OperationsRequestTimer {
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  let totalMs = options.deadlineMs;
  let state: "running" | "expired" | "stopped" = "running";
  let extended = false;
  let handle: NodeJS.Timeout | undefined;
  const clear = () => {
    if (handle !== undefined) clearTimeout(handle);
    handle = undefined;
  };
  const expire = () => {
    clear();
    if (state !== "running") return;
    state = "expired";
    options.expire();
  };
  const elapsed = () => now() - startedAt;
  /** The callback: whenever it runs, it measures again instead of trusting its own delay. */
  const check = () => {
    handle = undefined;
    if (state === "running") arm();
  };
  /** Arms the one timer for what remains of the total, or expires when nothing does. */
  const arm = () => {
    clear();
    const remaining = totalMs - elapsed();
    if (!(remaining > 0)) { expire(); return; }
    handle = setTimeout(check, Math.ceil(remaining));
    handle.unref();
  };
  arm();
  return {
    extend(ms: number): number {
      if (state !== "running" || extended || !Number.isSafeInteger(ms) || ms <= 0) return 0;
      if (elapsed() >= options.deadlineMs) { expire(); return 0; }
      extended = true;
      totalMs = options.deadlineMs + ms;
      arm();
      return ms;
    },
    stop() {
      clear();
      if (state === "running") state = "stopped";
    },
  };
}
