import type { ReadFailure } from "@/features/projects/project-management-model";
import type { TestRunQueue, TestRunSummaryEntryDto } from "@/shared/contracts/test-run-results";

/** A retained run as `test_run.history_list` releases it: ids, preset, phase, outcome, timestamps and digests only. */
export type TestRunEntry = TestRunSummaryEntryDto["summary"];

/**
 * One registration's recent runs, read from the registry (D3-7): the newest page of `test_run.history_list` in the
 * dashboard's window with the older runs that are still active, never the aggregate. `runs` is null until a read succeeded; a failed read keeps the last runs
 * beside its failure (a refusal of access clears them). `truncated` says the page did not cover the whole window.
 */
export interface TestActivity {
  runs: readonly TestRunEntry[] | null;
  failure: ReadFailure | null;
  truncated: boolean;
}

export const NO_TEST_ACTIVITY: TestActivity = Object.freeze({ runs: null, failure: null, truncated: false });

/** The queue as `test_queue.read` released it, or null while it is not known; `failure` is the last read's failure. */
export interface TestQueueView {
  status: TestRunQueue | null;
  failure: ReadFailure | null;
}

/** Regular slots plus the short-run slot when it is on. */
export const testQueueSlots = (status: Pick<TestRunQueue, "limit" | "shortRunSlot">) => status.limit + (status.shortRunSlot ? 1 : 0);

export const UNKNOWN_TEST_QUEUE: TestQueueView = Object.freeze({ status: null, failure: null });

export const activeRun = (entry: Pick<TestRunEntry, "phase">) => entry.phase === "queued" || entry.phase === "running";

/** How far a read window reaches past the browser's clock, inside the contract's 31 days with a 30-day window. */
export const TEST_WINDOW_MARGIN_MS = 60_000;

/**
 * The end of a history or metrics window read at `now`: the next whole second plus a minute. The controller stamps
 * `queuedAt` with its own clock and selects `queuedAt <= to`, so a run queued in the current second, or by a
 * controller whose clock runs slightly ahead, is inside the window a refresh right after the enqueue reads.
 */
export const testWindowEnd = (now: number): number => Math.ceil(now / 1000) * 1000 + TEST_WINDOW_MARGIN_MS;

/** Whether a worktree has a queued or running test in what was read; unknown activity counts as none. */
export function testsActiveIn(activity: TestActivity, worktreePath: string): boolean {
  return (activity.runs ?? []).some(run => run.worktreePath === worktreePath && activeRun(run));
}
