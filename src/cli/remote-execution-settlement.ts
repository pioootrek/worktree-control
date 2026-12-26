import { createHash } from "node:crypto";
import type { DatabaseAdmission } from "../server/database-admission";
import { hasUnconfirmedRemoteExecution, type RemoteConnectionStore, type WorkerReceiptSummary } from "../server/modules/remote-verification";
import type { TestRun } from "../shared/contracts";

/**
 * The audited reconciliations that the trusted recovery policy
 * (`WorkerRecoveryService.isReconciled`) verified once, when this evidence was
 * taken: under the controller lock, outside admission, because the policy
 * reads the host. Settlement runs in an admitted phase and does no filesystem
 * I/O, so it recognizes only a receipt whose policy inputs are still exactly
 * those it verified.
 *
 * Those inputs are the receipt's own part of the policy's answer: the whole
 * assignment, the local run ID and the whole recovery journal, provenance and
 * audit (`LinuxWorkerRecoveryHost.assess` reads nothing else of the receipt).
 * Report and acknowledgement progress (report count, last phase, cleanup,
 * acknowledged sequence, cancellation) is not one of them, so a report the
 * worker collected after the assessment, or an ACK, keeps the receipt
 * recognized. An audit alone is never trusted: a receipt that gained an audit
 * after the evidence was taken, lost or changed it, or whose provenance,
 * assignment or local run ID changed, is not recognized and keeps blocking
 * until a later boot assesses it again. Recovery's own records are read only;
 * nothing here writes them.
 */
export interface ReconciledReceipts {
  /** Whether this receipt's policy inputs are unchanged since the policy verified it as reconciled. */
  has(receipt: WorkerReceiptSummary): boolean;
}

/**
 * Of every receipt field the recovery policy reads, so any change to one of
 * them changes it; a missing journal is bound as `null`, distinct from any
 * journal. Report and acknowledgement progress, which the policy does not
 * read, is left out.
 */
const digest = (receipt: WorkerReceiptSummary): string => createHash("sha256")
  .update(JSON.stringify({ assignment: receipt.assignment, localRunId: receipt.localRunId, recovery: receipt.recovery ?? null }))
  .digest("hex");

/**
 * Takes the evidence from receipts the caller read: runs the policy on each
 * one (it answers false without I/O for a receipt without an audit) and keeps
 * the digest of each that it confirms. A policy that throws confirms nothing.
 * Bounded by the receipt store's own capacity.
 */
export function assessReconciledReceipts(receipts: readonly WorkerReceiptSummary[], isReconciled: (receipt: WorkerReceiptSummary) => boolean): ReconciledReceipts {
  const verified = new Map<string, string>();
  for (const receipt of receipts) {
    let reconciled = false;
    try { reconciled = isReconciled(receipt) === true; } catch { reconciled = false; }
    if (!reconciled) continue;
    try { verified.set(receipt.assignment.attemptId, digest(receipt)); } catch { /* An unreadable receipt is not recognized. */ }
  }
  return Object.freeze({
    has(receipt: WorkerReceiptSummary): boolean {
      try {
        // Only an attempt the policy confirmed is hashed again; its digest binds the attempt and the journal's boots.
        const expected = verified.get(receipt.assignment.attemptId);
        return expected !== undefined && expected === digest(receipt);
      } catch { return false; }
    },
  });
}

/**
 * The offline evidence: the receipts are read in one admitted phase of the
 * store, then assessed after it, outside admission. A read that fails gives
 * empty evidence, so no reconciliation is recognized and settlement's own
 * read decides.
 */
export async function readReconciledReceipts(
  store: { readonly admission: Pick<DatabaseAdmission, "run">; readonly remoteConnection: Pick<RemoteConnectionStore, "receipts"> },
  isReconciled: (receipt: WorkerReceiptSummary) => boolean,
): Promise<ReconciledReceipts> {
  let receipts: readonly WorkerReceiptSummary[];
  try { receipts = await store.admission.run(() => store.remoteConnection.receipts()); }
  catch { receipts = []; }
  return assessReconciledReceipts(receipts, isReconciled);
}

/**
 * Synchronous, in the writer's admitted phase, over the receipts as they are
 * now: whether no remote execution with unconfirmed cleanup
 * (`hasUnconfirmedRemoteExecution`, with only `reconciled` as the recognized
 * reconciliation) belongs to the registration.
 *
 * A receipt must stand on its own: its own cleanup, its own finished
 * admission failure or a recognized reconciliation. The local run's telemetry
 * never settles it. Between the local run reaching a terminal state with
 * confirmed (or not required) cleanup and the worker collecting that outcome
 * into the receipt, only the local run holds the evidence; a move or detach
 * that removed that run would leave the receipt unconfirmed for good, and
 * every later boot would block admission. So that interval refuses the owner
 * until the worker collected it. A receipt whose `mayHaveStarted` is false
 * needs no such wait: without its run it still proves that nothing ran, and
 * the worker ends it as not started. Its live run is refused by the check of
 * the registration's queued and running runs, which every caller makes too.
 *
 * The local run only attributes a blocking receipt: to the registration of
 * its local run; one whose local run cannot be read, or names no
 * registration, has an unknown owner and blocks every registration. One
 * attributed to another registration does not block this one. Reads one
 * local run at most once per call, and only for a blocking receipt; a read
 * that throws reaches the caller, which counts it as unsettled.
 */
export function remoteExecutionSettled(registrationId: string, receipts: readonly WorkerReceiptSummary[],
  run: (runId: string) => TestRun | null, reconciled: ReconciledReceipts): boolean {
  if (typeof registrationId !== "string" || registrationId.length === 0) return false;
  const runs = new Map<string, TestRun | null>();
  const local = (runId: string): TestRun | null => {
    if (!runs.has(runId)) runs.set(runId, run(runId));
    return runs.get(runId) ?? null;
  };
  const recognized = (receipt: WorkerReceiptSummary) => reconciled.has(receipt);
  // No local run is offered: its telemetry must not stand in for the receipt's own evidence.
  const withoutLocalRun = (): TestRun | null => null;
  for (const receipt of receipts) {
    if (!hasUnconfirmedRemoteExecution([receipt], withoutLocalRun, recognized)) continue;
    const owner = local(receipt.localRunId)?.projectId;
    if (typeof owner !== "string" || owner.length === 0 || owner === registrationId) return false;
  }
  return true;
}
