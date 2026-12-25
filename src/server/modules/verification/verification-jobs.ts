import type { ClaimHolder, TestRunOrigin } from "@/server/state-store";
import type { ResolvedTestEnvironment } from "@/server/modules/environments";
import type { TestCommand } from "@/server/test-command";
import type { TestSourceObserver } from "@/server/test-source-attribution";
import type { TestQueueStatus, TestRun, TestSourceObservation, Worktree } from "@/shared/contracts";
import type { VerificationPreparationContext } from "./preparation-session";

export interface EnqueueTestInput {
  /** Only trusted application adapters may supply a durable execution identity. */
  runId?: string;
  /** Local registry jobs persist this snapshot with the first queue write. */
  origin?: TestRunOrigin;
  /** Synchronous, admitted, detached from request cancellation. Throws on denial. */
  reauthorize?(run: Readonly<TestRun>, origin: TestRunOrigin): void;
  preparation?: VerificationPreparation;
  projectId: string;
  worktree: Worktree;
  command: TestCommand;
  environment: ResolvedTestEnvironment;
  actor: string;
  idempotencyKey?: string;
  sourceObservation?: TestSourceObservation;
  /** Trusted in-process adapters only: replaces the configured source observer for this run. */
  observe?: TestSourceObserver;
  /**
   * Trusted in-process adapters only: runs once after owned-process cleanup and source
   * qualification, before the log is finalized and the worktree slot is released.
   * It cannot change the run outcome; failures are logged and ignored.
   */
  settle?(run: TestRun, log: (line: string) => void): Promise<void>;
  /**
   * Trusted synchronous notification after log finalization and durable terminal
   * persistence. Retain needed receipts here: ordinary history can be pruned.
   * Not called if finalization fails; callback failures are logged and ignored.
   */
  finalized?(run: Readonly<TestRun>): void;
}
export interface VerificationPreparation {
  /** Overall admitted preparation budget, independent of the execution preset. */
  timeoutMs?: number;
  /** Runs inside the finite queue's preparation slot, before process creation. */
  prepare(context?: VerificationPreparationContext): Promise<Pick<EnqueueTestInput, "worktree" | "command" | "environment"> & { sourceObservation: TestSourceObservation }>;
  observe: TestSourceObserver;
  starting?(): void;
  started?(): void;
  /** Runs after owned-tree cleanup, before releasing the slot. */
  dispose(): Promise<void>;
}
export interface VerificationJobs {
  status(): TestQueueStatus;
  setLimit(limit: number, shortRunSlot?: boolean): TestQueueStatus;
  enqueue(input: EnqueueTestInput, commit?: () => void): TestRun;
  /** Registry authorization is a prerequisite. Recheck exact ownership before committing. */
  cancelIntent?(runId: string, session: ClaimHolder, commit: () => void): TestRun;
  cancel(runId: string, actor: string, revalidate?: () => void): Promise<TestRun>;
  revalidateRequester?(runId: string): void;
  configureSourceObserver?(observer: TestSourceObserver): void;
  /** `presetArgs` are the caller arguments; a retry with different ones is a conflict. */
  replay?(actor: string, idempotencyKey: string, projectId: string, worktreePath: string, presetId: string, presetArgs?: readonly string[]): TestRun | null;
}
