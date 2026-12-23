import type { ClaimHolder, TestRunPrincipal } from "@/server/state-store";
import type { TestRun } from "@/shared/contracts";
import type { AdministrativeStopAction, TestRunOwnershipEvidence } from "./run-ownership";
import type { TestRunStopResult } from "./run-administration";
import type { EnqueueTestInput } from "./verification-jobs";

/** Already admitted and authorized by the registry. Never exported to a transport. */
export interface RegistryTestJobs {
  enqueue(input: EnqueueTestInput, commit: () => void): TestRun;
  cancelIntent(runId: string, session: ClaimHolder, commit: () => void): TestRun;
  /** Live ownership evidence, or null without a record. Reads only. */
  administrativeEvidence(runId: string): TestRunOwnershipEvidence | null;
  administrativeStopAdmitted(runId: string): { action: AdministrativeStopAction; before: TestRunOwnershipEvidence | null };
}

export interface AuthorizedTestStop {
  /** Outside admission after the registry commit. Rechecks in the same admission as audit and stop. */
  stopAuthorized(input: { runId: string; reason: string; waitMs: number; requestId: string },
    actor: TestRunPrincipal, recheck: () => void): Promise<TestRunStopResult>;
}

export class TestQueueError extends Error {
  constructor(readonly code: "queue_full" | "intent_conflict" | "run_terminal" | "run_not_found" | "not_originating_session" | "authorization_unavailable") {
    super(code);
    this.name = "TestQueueError";
  }
}
