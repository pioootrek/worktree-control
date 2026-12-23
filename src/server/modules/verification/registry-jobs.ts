import type { ClaimHolder } from "@/server/state-store";
import type { TestRun } from "@/shared/contracts";
import type { AdministrativeStopAction, TestRunOwnershipEvidence } from "./run-ownership";
import type { EnqueueTestInput } from "./verification-jobs";

/** Already admitted and authorized by the registry. Never exported to a transport. */
export interface RegistryTestJobs {
  enqueue(input: EnqueueTestInput, commit: () => void): TestRun;
  /** False once the queue is closed or its admission is blocked: it takes and starts nothing. */
  acceptsRuns(): boolean;
  cancelIntent(runId: string, session: ClaimHolder, commit: () => void): TestRun;
  /** Live ownership evidence, or null without a record. Reads only. */
  administrativeEvidence(runId: string): TestRunOwnershipEvidence | null;
  administrativeStopAdmitted(runId: string): { action: AdministrativeStopAction; before: TestRunOwnershipEvidence | null };
}

export class TestQueueError extends Error {
  constructor(readonly code: "queue_full" | "queue_unavailable" | "path_unavailable" | "intent_conflict" | "run_terminal" | "run_not_found" | "not_originating_session" | "authorization_unavailable") {
    super(code);
    this.name = "TestQueueError";
  }
}
