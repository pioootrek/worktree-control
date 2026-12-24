import type { TestRun } from "@/shared/contracts";
import type { WebExportFailureCode, WebExportGeneration, WebExportStatus, WebExportWatcherState } from "@/shared/contracts/godot-web";

/** Consecutive superseded exports before automatic rebuilds pause (self-trigger guard). */
export const MAX_CONSECUTIVE_SUPERSEDED = 3;
/** Manual requests that may wait for the next export. Each retains its requester's authority until the export takes it. */
export const MAX_PENDING_REBUILDS = 32;

export type SettlementDecision =
  | { kind: "publish" }
  | { kind: "superseded" }
  | { kind: "failed"; code: WebExportFailureCode; message: string }
  | { kind: "ignored" };

/** A rebuild that somebody asked for. Its requester is checked again when the export is enqueued. */
export interface ManualRebuild {
  /** Throws when the requester may no longer rebuild. */
  recheck(): unknown;
  /** The request was refused, or the preview ended while it waited. Exports the preview starts by itself are unaffected. */
  dropped(): void;
}

/** What one export is for: the preview's own reasons, manual requests, or both. */
export interface ExportWork { readonly automatic: boolean; readonly manual: readonly ManualRebuild[] }

/**
 * State of one active Godot Web runtime: at most one export in flight and
 * at most one coalesced follow-up. A disposed session never publishes.
 */
export class WebExportSession {
  disposed = false;
  watcher: WebExportWatcherState = "stopped";
  current: WebExportGeneration | null = null;
  activeRunId: string | null = null;
  enqueueing = false;
  initializing = false;
  /** The preview itself (start, source change, supersession) needs an export that has not been taken yet. */
  pending = false;
  /** Manual requests that no export has taken yet. */
  private manual: ManualRebuild[] = [];
  autoPaused = false;
  consecutiveSuperseded = 0;
  lastRunId: string | null = null;
  lastChangeAt: number | null = null;
  lastFailure: WebExportStatus["lastFailure"] = null;
  private settledWaiters: Array<() => void> = [];

  constructor(readonly projectId: string, readonly worktreePath: string, private readonly now: () => number = Date.now) {}

  get busy(): boolean { return this.initializing || this.enqueueing || this.activeRunId !== null; }

  /** Invalidate immediately; scheduling a replacement remains debounced. */
  sourceChanged(): void {
    if (!this.disposed) this.lastChangeAt = this.now();
  }

  /** Returns true when the caller should enqueue a new export now. */
  request(reason: "start" | "change"): boolean {
    if (this.disposed) return false;
    if (reason === "change") this.sourceChanged();
    if (reason === "change" && this.autoPaused) return false;
    this.pending = true;
    return !this.busy;
  }

  /** False when no further manual request may wait. Check in the synchronous step that requests. */
  get acceptsManual(): boolean { return this.manual.length < MAX_PENDING_REBUILDS; }

  /** As `request`. A pause of automatic rebuilds ends only when the request passes its check (`resume`). */
  requestManual(request: ManualRebuild): boolean {
    if (this.disposed) return false;
    if (!this.acceptsManual) throw new Error("Too many rebuild requests wait for this preview.");
    this.manual.push(request);
    return !this.busy;
  }

  get hasWork(): boolean { return this.pending || this.manual.length > 0; }

  /** Hands the waiting work to one export. Later requests wait for the next one. */
  takeWork(): ExportWork {
    const work = { automatic: this.pending, manual: this.manual };
    this.pending = false;
    this.manual = [];
    return work;
  }

  resume(): void {
    this.autoPaused = false;
    this.consecutiveSuperseded = 0;
  }

  /** Classifies a settled export run. Source edits after process start supersede its output. */
  decide(run: TestRun): SettlementDecision {
    if (this.disposed || run.id !== this.activeRunId) return { kind: "ignored" };
    const startedAt = run.startedAt ? Date.parse(run.startedAt) : null;
    const changedDuring = this.lastChangeAt !== null && startedAt !== null && this.lastChangeAt >= startedAt;
    if (run.telemetry?.termination === "rejected") {
      return run.source.queueComparison === "changed"
        ? { kind: "superseded" }
        : { kind: "failed", code: "queue_rejected", message: "The export was rejected before start because its source could not be confirmed." };
    }
    const outcome = run.source.processOutcome ?? (run.phase === "passed" ? "passed" : run.phase === "running" || run.phase === "queued" ? null : run.phase);
    if (outcome === "cancelled") return { kind: "failed", code: "export_cancelled", message: "The export was cancelled." };
    if (outcome === "timed_out") return { kind: "failed", code: "export_timed_out", message: "The export exceeded its preset timeout." };
    if (outcome !== "passed") {
      return { kind: "failed", code: "export_failed", message: run.exitCode === null ? "The export command could not run; inspect its run log." : `The export command exited with code ${run.exitCode}.` };
    }
    // Process success is not clean-source verification; edits during the export invalidate its output.
    return changedDuring || run.source.executionComparison === "changed" ? { kind: "superseded" } : { kind: "publish" };
  }

  /** Predict the terminal pause while the run still owns settlement and public state. */
  willPause(decision: SettlementDecision): boolean {
    return decision.kind === "superseded" && this.consecutiveSuperseded + 1 >= MAX_CONSECUTIVE_SUPERSEDED;
  }

  /** Clears the in-flight run and reports whether one coalesced follow-up export should start. A pause keeps manual requests. */
  finish(decision: SettlementDecision): boolean {
    const pause = this.willPause(decision);
    this.activeRunId = null;
    if (decision.kind === "publish") { this.consecutiveSuperseded = 0; }
    if (decision.kind === "superseded") {
      this.consecutiveSuperseded += 1;
      this.pending = !pause;
      if (pause) {
        this.autoPaused = true;
        this.lastFailure = {
          code: "superseded", runId: this.lastRunId, at: new Date(this.now()).toISOString(),
          message: `Sources changed during ${MAX_CONSECUTIVE_SUPERSEDED} consecutive exports. Automatic rebuilds are paused; check that the exporter does not write into watched paths, then rebuild.`,
        };
      }
    }
    for (const resolve of this.settledWaiters.splice(0)) resolve();
    return !this.disposed && this.hasWork;
  }

  fail(code: WebExportFailureCode, message: string, runId: string | null): void {
    this.lastFailure = { code, message, runId, at: new Date(this.now()).toISOString() };
  }

  dispose(): void {
    this.disposed = true;
    for (const request of this.manual.splice(0)) request.dropped();
    if (!this.activeRunId) for (const resolve of this.settledWaiters.splice(0)) resolve();
  }

  /** Resolves once no export of this session remains in flight, or after the bound. */
  settled(timeoutMs: number): Promise<void> {
    if (!this.activeRunId) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      timer.unref();
      this.settledWaiters.push(() => { clearTimeout(timer); resolve(); });
    });
  }

  status(runPhase: TestRun["phase"] | null): WebExportStatus {
    const active = this.busy;
    const failedLatest = this.lastFailure !== null && (!this.current || this.lastFailure.at >= this.current.publishedAt);
    const state: WebExportStatus["state"] = active ? (runPhase === "running" ? "building" : "queued")
      : failedLatest ? "failed" : this.current ? "ready" : "idle";
    const changedAfterPublish = this.lastChangeAt !== null && (!this.current || this.lastChangeAt > Date.parse(this.current.publishedAt));
    return {
      state,
      watcher: this.watcher,
      worktreePath: this.worktreePath,
      current: this.current,
      currentStale: this.current !== null && (active || changedAfterPublish),
      activeRunId: this.activeRunId,
      pendingRebuild: active && this.hasWork,
      lastRunId: this.lastRunId,
      lastChangeAt: this.lastChangeAt === null ? null : new Date(this.lastChangeAt).toISOString(),
      lastFailure: failedLatest ? this.lastFailure : null,
    };
  }
}
