import type { ProcessManager } from "@/server/process-manager";
import type { StateStore } from "@/server/state-store";
import { StatusWaitPool } from "./status-wait-pool";

/**
 * Bounded runtime log tails and the owner of the shared status-wait pool.
 * Project and test-run status, and the waits on them, belong to the
 * operations registry; its runner takes its wait slots from `waitPool`.
 */
export class StatusService {
  constructor(
    private readonly store: Pick<StateStore, "getProject">,
    private readonly processes: Pick<ProcessManager, "logTail">,
    /** One budget and one sampling timer for every status wait. */
    readonly waitPool: StatusWaitPool = new StatusWaitPool(),
  ) {}

  logs(projectId: string, limit = 40) {
    if (!this.store.getProject(projectId)) throw new Error("STATUS_NOT_FOUND");
    const tail = this.processes.logTail(projectId, limit);
    let lines = tail.lines;
    let contentTruncated = false;
    const result = () => ({ projectId, lines, retainedLines: tail.retainedLines, truncated: tail.truncated || contentTruncated || lines.length < tail.lines.length });
    while (Buffer.byteLength(JSON.stringify(result()), "utf8") > 16 * 1024 && lines.length > 1) lines = lines.slice(1);
    if (Buffer.byteLength(JSON.stringify(result()), "utf8") > 16 * 1024) {
      const value = lines[0]!;
      let low = 0;
      let high = value.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        lines = [value.slice(0, middle)];
        if (Buffer.byteLength(JSON.stringify(result()), "utf8") <= 16 * 1024) low = middle;
        else high = middle - 1;
      }
      lines = [value.slice(0, low)];
      contentTruncated = lines[0]!.length < value.length;
    }
    return result();
  }

  /**
   * Counts only, for the whole shared pool. `waiterTimers` stays in the
   * diagnostics contract; no wait owns a timer here, so it is always 0.
   */
  diagnostics() {
    const { waiters, targets, samplerTimers } = this.waitPool.diagnostics();
    return { waiters, waiterTimers: 0, targets, samplerTimers };
  }

  /** Closes the shared pool: every waiter is released at once. */
  close(): void {
    this.waitPool.close();
  }
}
