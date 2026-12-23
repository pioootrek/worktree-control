import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { classifyReadFailure, type ReadFailure } from "@/features/projects/project-management-model";
import { testRunOperation, type ProjectReadCredential } from "@/features/projects/project-reads-client";
import { TEST_RUN_HISTORY_MAX_LIMIT } from "@/shared/contracts/test-run-operations";
import { testWindowEnd, type TestActivity, type TestQueueView } from "./test-activity";

/**
 * The installation dashboard's test-run reads (D3-7), part of its own refresh: no panel reads them again. For each
 * shown registration one `test_run.history_list` page (the newest 50 runs enqueued in the last 30 days) gives its
 * recent and active runs; `test_queue.read` gives the queue's counts. Both are safe DTOs: no command, output or
 * holder. Up to four registrations are read at once. A refused credential or a cancellation rejects the whole
 * refresh; any other failure is kept with that registration alone.
 */

/** The window of the dashboard's runs: inside the contract's 31 days. */
export const TEST_ACTIVITY_WINDOW_MS = 30 * 24 * 60 * 60_000;
const CONCURRENCY = 4;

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

export async function readTestActivity(registrationIds: readonly string[], options: TestReadOptions): Promise<Map<string, Outcome<TestActivity>>> {
  const { credential, tab, signal, now } = options;
  const results = new Map<string, Outcome<TestActivity>>();
  const queue = [...new Set(registrationIds)];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const registrationId = id;
      results.set(registrationId, await outcome(async () => {
        const page = await testRunOperation(credential, "test_run.history_list", activityInput(registrationId, now), { signal, tab });
        return {
          runs: page.items.map(item => item.summary), failure: null,
          truncated: page.nextCursor !== null || page.selection.scanLimitReached,
        } satisfies TestActivity;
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
