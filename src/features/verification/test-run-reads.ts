import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { classifyReadFailure, type ReadFailure } from "@/features/projects/project-management-model";
import { testRunOperation, type ProjectReadCredential } from "@/features/projects/project-reads-client";
import { TEST_RUN_HISTORY_MAX_LIMIT, type TestRunInput } from "@/shared/contracts/test-run-operations";
import type { TestRunResult } from "@/shared/contracts/test-run-results";
import { activeRun, testWindowEnd, type TestActivity, type TestQueueView, type TestRunEntry } from "./test-activity";

/**
 * The installation dashboard's test-run reads (D3-7), part of its own refresh: no panel reads them again. For each
 * shown registration one `test_run.history_list` page (the newest 50 runs enqueued in the last 30 days) gives its
 * recent runs, a second one the active runs older than those (`readRecentRuns`); `test_queue.read` gives the queue's counts. Both are safe DTOs: no command, output or
 * holder. Up to four registrations are read at once. A refused credential or a cancellation rejects the whole
 * refresh; any other failure is kept with that registration alone.
 */

/** The window of the dashboard's runs: inside the contract's 31 days. */
export const TEST_ACTIVITY_WINDOW_MS = 30 * 24 * 60 * 60_000;
const CONCURRENCY = 4;
/**
 * Bound of the pages read for pending runs. A page ends at 50 matches or 1,000 scanned runs. The controller admits at
 * most 100 queued and 16 running runs and retains 5,000 a registration, so 8 pages reach the end; two are spare.
 */
const PENDING_PAGES = 10;

type Outcome<T> = { ok: true; value: T } | { ok: false; failure: ReadFailure };

export interface TestReadOptions {
  credential: ProjectReadCredential;
  tab: TabCoordination;
  signal: AbortSignal;
  now: number;
  fatal: (cause: unknown) => boolean;
}

async function outcome<T>(run: () => Promise<T>, { signal, fatal }: Pick<TestReadOptions, "signal" | "fatal">): Promise<Outcome<T>> {
  try { return { ok: true, value: await run() }; } catch (cause) {
    if (fatal(cause) || signal.aborted) throw cause;
    const failure = classifyReadFailure(cause);
    if (failure === "session") throw cause;
    return { ok: false, failure };
  }
}

/** The input of the dashboard's history page: the 30-day window ending just past now (`testWindowEnd`). */
export function activityInput(registrationId: string, now: number) {
  const to = new Date(testWindowEnd(now));
  return { registrationId, from: new Date(to.getTime() - TEST_ACTIVITY_WINDOW_MS).toISOString(), to: to.toISOString(), limit: TEST_RUN_HISTORY_MAX_LIMIT };
}

type HistoryRead = (input: TestRunInput<"test_run.history_list">) => Promise<TestRunResult<"test_run.history_list">>;

/**
 * One registration's newest runs and its active ones, for both dashboards. The history is newest first by enqueue, so
 * 50 newer runs would push a still active run off the page, and with it its row, its cancel button and the poll that
 * follows it. Only when the page does not cover the window, the runs whose source attribution is `pending` are read to
 * the end of the window, page by page, and the active ones are added. A local run stays `pending` until it is finalized, also while its
 * processes are cleaned up, when it already has a process outcome. A run for a remote request has no source evidence before it is prepared, so
 * until then only the first page shows it.
 */
export async function readRecentRuns(read: HistoryRead, registrationId: string, now: number): Promise<{ runs: TestRunEntry[]; truncated: boolean }> {
  const input = activityInput(registrationId, now);
  const page = await read(input);
  const runs = page.items.map(item => item.summary);
  const truncated = page.nextCursor !== null || page.selection.scanLimitReached;
  if (!truncated) return { runs, truncated };
  const shown = new Set(runs.map(run => run.runId));
  let cursor: string | undefined;
  for (let pages = 0; pages < PENDING_PAGES; pages += 1) {
    const pending = await read({ ...input, attribution: "pending", ...(cursor === undefined ? {} : { cursor }) });
    for (const { summary } of pending.items) {
      if (!activeRun(summary) || shown.has(summary.runId)) continue;
      shown.add(summary.runId);
      runs.push(summary);
    }
    if (pending.nextCursor === null) break;
    cursor = pending.nextCursor;
  }
  return { runs, truncated };
}

export async function readTestActivity(registrationIds: readonly string[], options: TestReadOptions): Promise<Map<string, Outcome<TestActivity>>> {
  const { credential, tab, signal, now } = options;
  const results = new Map<string, Outcome<TestActivity>>();
  const queue = [...new Set(registrationIds)];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const registrationId = id;
      results.set(registrationId, await outcome(async () => {
        const recent = await readRecentRuns(input => testRunOperation(credential, "test_run.history_list", input, { signal, tab }), registrationId, now);
        return { ...recent, failure: null } satisfies TestActivity;
      }, options));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
  return results;
}

export async function readTestQueue(options: Omit<TestReadOptions, "now">): Promise<Outcome<NonNullable<TestQueueView["status"]>>> {
  const { credential, tab, signal } = options;
  return outcome(() => testRunOperation(credential, "test_queue.read", {}, { signal, tab }), options);
}

/** This refresh's read merged with what was shown: a refusal of access clears it, another failure keeps it as stale. */
export function mergeActivity(previous: TestActivity, read: Outcome<TestActivity> | undefined): TestActivity {
  if (read === undefined) return previous;
  if (read.ok) return read.value;
  return read.failure === "access" ? { runs: null, failure: "access", truncated: false } : { ...previous, failure: read.failure };
}

export function mergeQueue(previous: TestQueueView, read: Outcome<NonNullable<TestQueueView["status"]>> | undefined): TestQueueView {
  if (read === undefined) return previous;
  if (read.ok) return { status: read.value, failure: null };
  return read.failure === "access" ? { status: null, failure: "access" } : { status: previous.status, failure: read.failure };
}
