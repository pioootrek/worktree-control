/**
 * The page's own budget of large operations requests (D3-6). The controller admits at most two large requests at
 * once across all its listeners (`OPERATIONS_LARGE_REQUESTS`, D3-2c) and refuses a third as busy. A page that sent
 * more of its own would refuse itself: structure reads of many registrations would push out its metrics poll. So
 * every large request this page sends (`config.read` and the other large configuration reads, value writes, and each
 * `runtime.metrics` page, the export overview and the content of an export) first takes one of `PAGE_LARGE_REQUESTS` slots here and gives it back when it settles.
 *
 * Waiting requests are served in order, `high` before `low`: a dashboard's bulk structure refresh is `low`, so a
 * metrics page or a dialog's own read waits for at most one structure read already running. A request whose signal
 * aborts while it waits leaves the queue at once and never runs. Other pages, tabs and MCP clients share the
 * controller's slots too, so a busy refusal is still possible and is handled where it is today. Nothing here is
 * stored or crosses a page.
 */

/** Large requests one page sends at once: the controller's own large-request budget. */
export const PAGE_LARGE_REQUESTS = 2;

export type LargeRequestPriority = "high" | "low";

interface Waiter { priority: LargeRequestPriority; grant: () => void }

export class LargeRequestGate {
  private held = 0;
  private readonly waiting: Waiter[] = [];

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError("capacity");
  }

  /** Runs `work` while it holds one slot; the slot is given back however `work` settles. */
  async run<T>(priority: LargeRequestPriority, signal: AbortSignal | undefined, work: () => Promise<T>): Promise<T> {
    await this.acquire(priority, signal);
    try {
      return await work();
    } finally {
      this.release();
    }
  }

  /** Slots held and requests waiting, for tests and diagnostics. */
  get state(): { held: number; waiting: number } {
    return { held: this.held, waiting: this.waiting.length };
  }

  private acquire(priority: LargeRequestPriority, signal: AbortSignal | undefined): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    if (this.held < this.capacity && this.waiting.length === 0) {
      this.held += 1;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiting.indexOf(waiter);
        if (index >= 0) this.waiting.splice(index, 1);
        reject(abortReason(signal!));
      };
      const waiter: Waiter = {
        priority,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          this.held += 1;
          resolve();
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  private release(): void {
    this.held = Math.max(0, this.held - 1);
    while (this.held < this.capacity && this.waiting.length > 0) {
      const high = this.waiting.findIndex(waiter => waiter.priority === "high");
      const [next] = this.waiting.splice(high >= 0 ? high : 0, 1);
      next!.grant();
    }
  }
}

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
}

/** The one gate of this page. */
export const pageLargeRequests = new LargeRequestGate(PAGE_LARGE_REQUESTS);
