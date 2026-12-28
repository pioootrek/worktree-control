import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { classifyReadFailure, type ReadFailure } from "./project-management-model";
import type { OperationCredential } from "@/features/operations/operation-client";

/** One read of the installation dashboard's refresh: its value, or why it is missing. */
export type Outcome<T> = { ok: true; value: T } | { ok: false; failure: ReadFailure };

/** What every read of one refresh shares. */
export interface RefreshReadOptions {
  credential: OperationCredential;
  tab: TabCoordination;
  signal: AbortSignal;
  /** A failure that ends the whole refresh (a refused credential, a cancellation): it rejects instead of being kept. */
  fatal: (cause: unknown) => boolean;
}

/** Runs one read; a fatal failure, a cancellation and a lost session reject, any other failure is kept as data. */
export async function readOutcome<T>(run: () => Promise<T>, { signal, fatal }: Pick<RefreshReadOptions, "signal" | "fatal">): Promise<Outcome<T>> {
  try { return { ok: true, value: await run() }; } catch (cause) {
    if (fatal(cause) || signal.aborted) throw cause;
    const failure = classifyReadFailure(cause);
    if (failure === "session") throw cause;
    return { ok: false, failure };
  }
}

const CONCURRENCY = 4;

/** Runs `work` for every distinct item, four at a time, and rejects with the first failure. */
export async function eachBounded<T>(items: Iterable<T>, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...new Set(items)];
  const worker = async () => { while (queue.length > 0) await work(queue.shift()!); };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, queue.length) }, worker));
}
