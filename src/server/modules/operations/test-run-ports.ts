import type { ProjectId } from "@/shared/contracts/operations";
import type { TestRunInput, TestRunRequest } from "@/shared/contracts/test-run-operations";
import type { TestRunResult } from "@/shared/contracts/test-run-results";
import type { CoordinationSessionRef, CredentialRef } from "./authentication-context";
import type { Lease } from "./operation";
import type { IntentOrigin, StoredPrincipal } from "./requirements";

export interface TestRunIdentity {
  readonly principal: StoredPrincipal;
  readonly credential: CredentialRef | null;
  readonly session: CoordinationSessionRef;
  readonly projectId: ProjectId | null;
  readonly now: number;
  readonly mappingVersion: number;
  readonly slotVersion: number;
  readonly fullAuthority: boolean;
  readonly idempotencyKey: string | undefined;
  /** Persist with the run. Absent for an unkeyed enqueue or a unix operator. */
  readonly origin: IntentOrigin | null;
  /** Synchronous, in the job owner's admission at dispatch and immediately before spawn. Throws on denial. */
  readonly recheck: () => { readonly now: number };
}

export interface TestRunPreparation extends Lease {
  /** Admitted, synchronous. Check environment, capacity, worktree and reservation, then commit immediately before writing. */
  enqueue(identity: TestRunIdentity, commit: () => void): TestRunResult<"test_run.enqueue">;
}

export type TestIntentAddress = TestRunInput<"test_run.lookup_intent"> & {
  readonly principal: StoredPrincipal;
  readonly credential: CredentialRef;
};

export interface TestRunResolutionPorts {
  /** Look in live runs and retained summaries. A legacy run has no session. */
  resolveRun(runId: string): { runId: string; registrationId: string; origin: CoordinationSessionRef | null } | null;
  /** Match registration, worktree, preset, args, key and actor exactly. Return the stored proof, never a recomputed one. */
  resolveIntent(address: TestIntentAddress): {
    origin: IntentOrigin; mappingVersion: number; result: TestRunResult<"test_run.lookup_intent">;
  } | null;
}

export interface TestRunInspectionGrants {
  readonly holder: boolean;
  readonly config: boolean;
  readonly logs: boolean;
  readonly audit: boolean;
}

export interface TestRunOperationPorts extends TestRunResolutionPorts {
  prepare(input: TestRunInput<"test_run.enqueue">, signal: AbortSignal | undefined): Promise<TestRunPreparation>;
  /** Admitted, synchronous. Refuse terminal runs before commit, then record cancellation intent. */
  cancel(input: TestRunInput<"test_run.cancel">, session: CoordinationSessionRef, commit: () => void): TestRunResult<"test_run.cancel">;
  /** Outside admission. Check existence before commit, then recheck in admission before the audit and stop. */
  adminStop(input: TestRunInput<"test_run.admin_stop">, actor: StoredPrincipal, requestId: string,
    commit: () => Promise<void>, recheck: () => { readonly now: number }): Promise<TestRunResult<"test_run.admin_stop">>;
  setLimit(input: TestRunInput<"test_queue.set">): TestRunResult<"test_queue.set">;
  /** Synchronous. Wait observations use test_run.read with compact=true. The operation gates inspection fields. */
  read(request: Extract<TestRunRequest, { operation: "test_run.read" | "test_run.logs" | "test_run.history_list" | "test_run.summary"
    | "test_run.metrics" | "test_run.compare" | "test_run.admin_inspect" | "test_queue.read" }>, grants: TestRunInspectionGrants): unknown;
}
