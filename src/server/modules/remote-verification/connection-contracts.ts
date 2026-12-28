import type { WorkerRecoveryJournal } from "./recovery-contracts";
import type { RemoteAssignment, RemoteWorkerReport } from "@/shared/contracts/remote-verification";

export interface WorkerReceipt {
  recovery?: WorkerRecoveryJournal;
  assignment: RemoteAssignment;
  localRunId: string;
  /**
   * False until a process may have been started for the attempt: it turns with
   * the recovery journal, in one write, before the first Git or setup command.
   * So false proves that nothing ran, whatever the queue holds. Absent in a
   * receipt of an older worker, which proves nothing.
   */
  mayHaveStarted?: boolean;
  cancellationRequested: boolean;
  /** Durable ordered outbox. An acknowledged report remains immutable for replay. */
  reports: RemoteWorkerReport[];
  acknowledgedSequence: number;
}

/** Replay/cleanup index: report bodies stay in SQLite and are read one attempt at a time. */
export interface WorkerReceiptSummary {
  recovery?: WorkerRecoveryJournal;
  assignment: RemoteAssignment;
  localRunId: string;
  mayHaveStarted?: boolean;
  cancellationRequested: boolean;
  acknowledgedSequence: number;
  reportCount: number;
  lastPhase: RemoteWorkerReport["phase"] | null;
  cleanup: string | null;
}
export function summarizeReceipt(receipt: WorkerReceipt): WorkerReceiptSummary {
  const last = receipt.reports.at(-1);
  return {
    ...(receipt.recovery ? { recovery: receipt.recovery } : {}),
    ...(receipt.mayHaveStarted === undefined ? {} : { mayHaveStarted: receipt.mayHaveStarted }),
    assignment: receipt.assignment, localRunId: receipt.localRunId,
    cancellationRequested: receipt.cancellationRequested, acknowledgedSequence: receipt.acknowledgedSequence,
    reportCount: receipt.reports.length, lastPhase: last?.phase ?? null, cleanup: last?.execution?.cleanup ?? null,
  };
}

/** One search in a project's remote requests. `succeeded`: completed, and the latest attempt succeeded under the worker's current generation. */
export interface RemoteRequestSearch { projectId: string; requestedBy?: string; workerId?: string; succeeded?: boolean }

/** Uses the owning controller connection, including compound report transactions. */
export interface RemoteConnectionStore {
  atomic<T>(operation: () => T): T;
  contact(workerId: string, at: string): void;
  pendingRequests(workerId: string): string[];
  /**
   * At most `limit` request IDs of one project, by creation time and ID, newest
   * first: its own and those of the old remote identities mapped to it. Starts
   * after the request `cursor`, and answers null when that one is not in this
   * very search, `succeeded` included. Without `succeeded` the pages together
   * are the complete history. With it, one call examines only the next 200
   * requests that match the project, worker and submitter, and answers with the
   * successes among them: fewer than `limit`, or none, says nothing about older
   * successes.
   */
  projectRequests(search: RemoteRequestSearch, cursor: string | null, limit: number): string[] | null;
  /** Advances one bounded page; limit reserves poll capacity for assignment cancellation. */
  cancellationAttempts(workerId: string, limit?: number): string[];
  requestCancellation(requestId: string, at: string): void;
  cancellationRequested(requestId: string): boolean;
  report(attemptId: string, sequence: number): RemoteWorkerReport | null;
  latestReport(attemptId: string): RemoteWorkerReport | null;
  saveReport(report: RemoteWorkerReport): void;
  /**
   * Stores a new receipt, or returns the stored one of the same attempt. At the
   * limit it first removes the oldest receipt that is no longer needed, whose
   * attempt `removed` is given; without one it refuses.
   */
  accept(receipt: WorkerReceipt, removed?: (attemptId: string) => void): WorkerReceipt;
  /** Bounded metadata only; never hydrates report bodies. */
  receipts(): WorkerReceiptSummary[];
  /** Read one durable outbox on demand, including immutable acknowledged evidence. */
  receipt(attemptId: string): WorkerReceipt | null;
  saveReceipt(receipt: WorkerReceipt): void;
  /** Monotonic local recovery journal, and `mayHaveStarted` with it; never alters report or acknowledgement bytes. */
  saveRecovery(attemptId: string, journal: WorkerRecoveryJournal): void;
}
