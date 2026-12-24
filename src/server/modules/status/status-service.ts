import { StatusWaitPool } from "./status-wait-pool";

/**
 * The owner of the shared status-wait pool. Project and test-run status, and
 * the waits on them, belong to the operations registry; its runner takes its
 * wait slots from `waitPool`.
 */
export class StatusService {
  constructor(
    /** One budget and one sampling timer for every status wait. */
    readonly waitPool: StatusWaitPool = new StatusWaitPool(),
  ) {}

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
