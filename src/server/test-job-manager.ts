import { AuthenticationProviderError } from "./modules/authentication";
import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";

import type { TestQueueStatus, TestRun } from "@/shared/contracts";
import type { LogWriter } from "./log-writer";
import type { ClaimHolder, StateStore } from "./state-store";
import { admissionOf, admitWithRetry, type DatabaseAdmission } from "./database-admission";

import { OwnedProcessGroup } from "./owned-process-group";
import { TestQueueError, type RegistryTestJobs, emptyTelemetry, emptyRunResources, resourceReason, observeRunResources, TEST_RESOURCE_INTERVAL_MS, type RunResourceObservation, type RunResourceOptions, RunTelemetryRecorder, verificationClock, PreparationSession, PreparationError, type VerificationClock, type EnqueueTestInput, administrativeStopAction, type AdministrativeStopAction, type TestRunOwnershipEvidence, RUN_DIRECTORY_CLEANUP_FAILED, RUN_DIRECTORY_REMOVAL_DEADLINE, RUN_DIRECTORY_UNAVAILABLE, withRunDirectory, type RunDirectories, RUN_OUTPUT_LINES, RUN_OUTPUT_LINE_LENGTH } from "./modules/verification";
import { presetArgumentsOf } from "./test-command";
import { compareSource, legacySourceEvidence, pendingSourceEvidence, qualifySource, type TestSourceObserver } from "./test-source-attribution";

const MAX_QUEUED_RUNS = 100;
/** A run qualifies for the short-run slot only if its own timeout ends it within this time. */
const SHORT_RUN_MAX_TIMEOUT_MS = 2 * 60_000;
const LOG_PERSISTENCE_INTERVAL_MS = 250;
const PROCESS_GROUP_CLEANUP_ATTEMPTS = 3;
const PROCESS_GROUP_CLEANUP_RETRY_MS = 100;
const OUTPUT_CLOSE_GRACE_MS = 1_000;
const RUN_DIRECTORY_CLEANUP_ATTEMPTS = 3;
const RUN_DIRECTORY_CLEANUP_RETRY_MS = 250;

interface ActiveRun {
  child: ChildProcess;
  resources: RunResourceObservation | null;
  group: OwnedProcessGroup;
  closed: Promise<void>;
  completion: Promise<void> | null;
  executionError: string | null;
  exited: boolean;
  run: TestRun;
  timeout: NodeJS.Timeout;
  /** Settles once spawn evidence (and any preparation `started` record) is durable. */
  started: Promise<void> | null;
  cancellationRequested: boolean;
  timedOut: boolean;
  worktreePath: string;
}

export type { EnqueueTestInput } from "./modules/verification";

/**
 * At most one outstanding durable write per run. A newer state replaces an
 * unwritten older one (log and resource snapshots coalesce); writes for one run
 * never reorder, and readers see the newest state before it is durable.
 */
interface RunWrite { latest: TestRun; dirty: boolean; chain: Promise<void> | null }

/**
 * An authorization refusal of an accepted run, as opposed to a source or
 * preparation failure. The denial itself is not kept: its text can name a
 * session or a claim holder, and this error reaches the run's record.
 */
class DispatchRefusedError extends Error {
  constructor() { super("Uprawnienia lub rezerwacja zmieniły się przed startem testu."); }
}

export class TestJobManager implements RegistryTestJobs {
  private readonly telemetry: RunTelemetryRecorder;
  private readonly summaryMaintenance: NodeJS.Timeout;
  private persistenceFailure: unknown = null;
  private readonly active = new Map<string, ActiveRun>();
  private readonly finalizations = new Map<string, Promise<void>>();
  private readonly preparing = new Set<string>();
  /** Runs admitted into the short-run slot; they do not count against the regular limit. */
  private readonly shortRuns = new Set<string>();
  private readonly preparationPromises = new Map<string, Promise<void>>();
  private readonly preparations = new Map<string, NonNullable<EnqueueTestInput["preparation"]>>();
  private readonly preparationSessions = new Map<string, PreparationSession>();
  private readonly reauthorizers = new Map<string, NonNullable<EnqueueTestInput["reauthorize"]>>();
  private readonly observers = new Map<string, TestSourceObserver>();
  private readonly settlements = new Map<string, NonNullable<EnqueueTestInput["settle"]>>();
  private readonly finalizationObservers = new Map<string, NonNullable<EnqueueTestInput["finalized"]>>();
  private pathAdmission: (paths: string[]) => void = () => undefined;
  private installationFence: ((run: TestRun) => void) | null = null;
  private sourceObserver: TestSourceObserver | null = null;
  private runDirectories: RunDirectories | null = null;
  /** Private directory of each locally spawned run, held until finalization removes it. */
  private readonly runDirectoryPaths = new Map<string, string>();
  private logMaintenance: Promise<void> = Promise.resolve();
  private pruneOperation: Promise<void> | null = null;
  private pumping = false;
  private closed = false;
  private admissionBlock: string | null = null;
  private outputNotification: NodeJS.Timeout | null = null;
  private readonly outputProjects = new Set<string>();
  private readonly logPersistence = new Map<string, NodeJS.Timeout>();
  private readonly writes = new Map<string, RunWrite>();
  private readonly admission: DatabaseAdmission;

  constructor(
    private readonly store: StateStore,
    private readonly logs: LogWriter,
    /** `output`: a run only wrote more; its phase, the queue and the counts are as before. */
    private readonly onChange: (projectId?: string, change?: "output") => void = () => undefined,
    private readonly clock: VerificationClock = verificationClock,
    private readonly resourceOptions: RunResourceOptions = {},
  ) {
    this.telemetry = new RunTelemetryRecorder(clock);
    this.admission = admissionOf(store);
    // Bootstrap work: callers using strict admission construct the manager inside an admitted operation.
    this.store.markInterruptedTestRuns();
    this.pruneSummaries();
    this.summaryMaintenance = setInterval(() => this.pruneSummaries(), 60_000);
    this.summaryMaintenance.unref();
    void this.pruneLogs();
  }

  /** Fail closed after unconfirmed remote process recovery; only an explicit future reconciliation may release it. */
  blockAdmission(reason: string): void {
    this.admissionBlock ??= reason;
    this.logs.controller("test_queue.admission_blocked", { reason: this.admissionBlock });
  }

  /** Installation recovery exclusions apply at enqueue and again before work. */
  configurePathAdmission(check: (paths: string[]) => void): void { this.pathAdmission = check; }

  /**
   * The check of a run without a requester (the installation's own legacy
   * enqueue, a controller-owned run), at every point a requester is checked:
   * a replayed enqueue, the preparation and immediately before the spawn. A
   * throw refuses the run as a requester refusal does. The controller sets it
   * (D3-5 cutover: a live session claim refuses legacy test runs); the last
   * configuration wins.
   */
  configureInstallationFence(fence: (run: TestRun) => void): void { this.installationFence = fence; }

  revalidateRequester(runId: string): void { this.authorizeDispatch(this.requireRun(runId)); }

  private authorizeDispatch(run: TestRun): void {
    try { this.authorizeRequester(run); } catch { throw new DispatchRefusedError(); }
  }

  private authorizeRequester(run: TestRun): void {
    const origin = this.store.getTestRunOrigin(run.id);
    const reauthorize = this.reauthorizers.get(run.id);
    if (origin || reauthorize) {
      // Neither missing evidence nor a missing closure may fall through to the
      // controller/worker path. A registry decision is always synchronous.
      if (!origin || !reauthorize) throw new TestQueueError("authorization_unavailable");
      const result: unknown = reauthorize(run, origin);
      if (result instanceof Promise) {
        void result.catch(() => undefined);
        throw new TestQueueError("authorization_unavailable");
      }
      return;
    }
    // Historical requester rows remain readable for recovery only. They
    // cannot supply a registry session or start a new job.
    if (run.actor.startsWith("human:test:") || this.store.getHumanTestRunRequester?.(run.id) || this.store.getTestRunRequester(run.id)) {
      throw new TestQueueError("authorization_unavailable");
    }
    this.installationFence?.(run);
  }

  configureSourceObserver(observer: TestSourceObserver): void {
    this.sourceObserver = observer;
  }

  /**
   * Gives every locally executed run a private TMPDIR/TMP/TEMP directory that is
   * removed after its owned process group stops. Remote-worker attempts, which
   * bring their own per-attempt directories through `preparation`, are unchanged.
   */
  configureRunDirectories(directories: RunDirectories): void {
    if (this.runDirectories) throw new Error("Run directories are already configured.");
    this.runDirectories = directories;
  }

  replay(actor: string, idempotencyKey: string, projectId: string, worktreePath: string, presetId: string, presetArgs: readonly string[] = []): TestRun | null {
    const repeated = this.store.findTestRunByIdempotency(actor, idempotencyKey);
    if (!repeated) return null;
    if (repeated.projectId !== projectId || repeated.worktreePath !== worktreePath || repeated.presetId !== presetId
      || JSON.stringify(presetArgumentsOf(repeated)) !== JSON.stringify(presetArgs)) {
      throw new Error("Klucz idempotencji jest już używany przez inne uruchomienie testu.");
    }
    this.authorizeRequester(repeated);
    return repeated;
  }

  status(): TestQueueStatus {
    const settings = this.store.getTestQueueSettings();
    const shortRunning = this.shortRunCount();
    const queuedPreparations = [...this.preparing].filter(id => this.read(id)?.phase === "queued").length;
    return {
      ...settings,
      ...(this.admissionBlock ? { admissionBlockReason: this.admissionBlock } : {}),
      running: this.occupiedSlots(),
      ...(shortRunning ? { shortRunning } : {}),
      queued: Math.max(0, this.store.countTestRuns(["queued"]) - queuedPreparations),
    };
  }

  acceptsRuns(): boolean { return !this.closed && !this.admissionBlock; }

  private occupiedSlots(): number { return this.active.size + this.preparing.size; }

  private shortRunCount(): number {
    return [...this.shortRuns].filter(id => this.active.has(id) || this.preparing.has(id)).length;
  }

  /** `shortRunSlot` keeps its current value when omitted. */
  setLimit(limit: number, shortRunSlot = this.store.getTestQueueSettings().shortRunSlot === true): TestQueueStatus {
    if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw new Error("Limit równoległych testów musi być liczbą całkowitą od 1 do 16.");
    this.store.setTestQueueSettings({ limit, ...(shortRunSlot ? { shortRunSlot } : {}) });
    this.pump();
    this.onChange();
    return this.status();
  }

  enqueue(input: EnqueueTestInput, commit?: () => void): TestRun {
    // A registry run is refused with a code, before its commit point.
    const registered = Boolean(input.origin || input.reauthorize || commit);
    if (registered && !this.acceptsRuns()) throw new TestQueueError("queue_unavailable");
    if (this.closed) throw new Error("Kolejka testów jest zamknięta.");
    if (this.admissionBlock) throw new Error(this.admissionBlock);
    try { this.pathAdmission([input.worktree.path, input.command.cwd]); }
    catch (error) { throw registered ? new TestQueueError("path_unavailable") : error; }
    const preparationTimeout = input.preparation?.timeoutMs;
    if (preparationTimeout !== undefined && (!Number.isInteger(preparationTimeout) || preparationTimeout < 1 || preparationTimeout > 30 * 60_000)) throw new Error("invalid_preparation_timeout");
    if (registered) {
      if (!input.origin || !input.reauthorize || input.preparation) throw new TestQueueError("authorization_unavailable");
      const intent = input.origin.intent;
      // The registry owns receipt replay. Never replay a credential's intent
      // by the old printable actor, or enqueue it again after receipt loss.
      if (intent && this.store.findTestRunIntents(intent.credentialId, intent.credentialGeneration, intent.key).length) {
        throw new TestQueueError("intent_conflict");
      }
    } else if (input.idempotencyKey) {
      const repeated = this.replay(input.actor, input.idempotencyKey, input.projectId, input.worktree.path, input.command.preset.id,
        presetArgumentsOf({ presetId: input.command.preset.id, executable: input.command.executable, args: input.command.args }));
      if (repeated) return repeated;
    }
    if (input.runId && this.store.hasTestRun(input.runId)) throw new Error("Execution identity is already accepted.");
    if (this.store.countTestRuns(["queued"]) >= MAX_QUEUED_RUNS) {
      if (input.origin) throw new TestQueueError("queue_full");
      throw new Error(`Kolejka testów może zawierać najwyżej ${MAX_QUEUED_RUNS} oczekujących zadań.`);
    }
    const run: TestRun = {
      id: input.runId ?? randomUUID(),
      projectId: input.projectId,
      worktreePath: input.worktree.path,
      worktreeHead: input.worktree.head,
      worktreeBranch: input.worktree.branch,
      worktreeDirty: input.worktree.dirty,
      presetId: input.command.preset.id,
      presetName: input.command.preset.name,
      adapter: input.command.preset.adapter,
      actor: input.actor,
      phase: "queued",
      queuePosition: null,
      executable: input.command.executable,
      args: input.command.args,
      cwd: input.command.cwd,
      queuedAt: this.clock.wallNow(),
      startedAt: null,
      finishedAt: null,
      exitCode: null,
      signal: null,
      error: null,
      logs: [],
      environmentMode: input.environment.mode,
      environmentProfile: input.environment.profile,
      inheritedServerProfile: input.environment.inheritedServerProfile,
      environmentVariableNames: input.environment.variableNames,
      telemetry: { ...emptyTelemetry("observed"), resources: emptyRunResources("pending", this.resourceOptions.intervalMs ?? TEST_RESOURCE_INTERVAL_MS) },
      source: input.sourceObservation ? pendingSourceEvidence(input.sourceObservation) : legacySourceEvidence(),
    };
    commit?.();
    this.telemetry.mark(run, "queuedAt");
    try { this.store.saveTestRun(run, input.idempotencyKey, undefined, input.origin); }
    catch (error) { this.telemetry.forget(run.id); throw error; }
    if (input.reauthorize) this.reauthorizers.set(run.id, input.reauthorize);
    this.environments.set(run.id, input.environment.environment);
    if (input.preparation) this.preparations.set(run.id, input.preparation);
    if (input.observe) this.observers.set(run.id, input.observe);
    if (input.settle) this.settlements.set(run.id, input.settle);
    if (input.finalized) this.finalizationObservers.set(run.id, input.finalized);
    this.timeouts.set(run.id, input.command.preset.timeoutMs);
    this.logs.openTest(run.id);
    this.write(run, `$ ${run.executable} ${run.args.join(" ")}`);
    this.persistNow(run);
    this.pump();
    this.onChange(run.projectId);
    return this.requireRun(run.id);
  }

  /** Legacy/internal callers never cancel a registry run, even with its printable actor. */
  cancel(runId: string, actor: string, revalidate?: () => void): Promise<TestRun> {
    return this.admission.run(() => {
      revalidate?.();
      const run = this.requireRun(runId);
      if (run.actor !== actor || this.store.getTestRunOrigin(runId)) throw new Error("Tylko autor testu może go anulować.");
      // Read before the cancellation: a staged write hands back the same record, which it then changes.
      const queued = run.phase === "queued";
      const cancelled = this.cancelAdmitted(runId);
      const finishing = this.finalizations.get(runId);
      // Existing internal callers expect a queued run's log to be closed.
      if (finishing && queued) return this.admission.idle(async () => { await finishing; return cancelled; });
      return cancelled;
    });
  }

  /** The registry already authorized this exact session. No wait, including for a queued log close. */
  cancelIntent(runId: string, session: ClaimHolder, commit: () => void): TestRun {
    const origin = this.store.getTestRunOrigin(runId);
    if (!origin || !isDeepStrictEqual(origin.session, session)) throw new TestQueueError("not_originating_session");
    const run = this.active.get(runId)?.run ?? this.read(runId);
    if (!run) throw new TestQueueError("run_not_found");
    if (run.phase !== "queued" && run.phase !== "running" || this.finalizations.has(runId)) throw new TestQueueError("run_terminal");
    commit();
    return this.cancelAdmitted(runId);
  }

  /**
   * Live ownership evidence for one run. The caller holds admission. Reads only
   * this manager's own state and the durable record; it never adopts, signals,
   * retries or rewrites anything, and a missing record is returned as null.
   * The committed record and the newest in-memory state are kept apart: a
   * terminal write that failed stays staged, and only the committed row can
   * prove durable finalization.
   */
  administrativeEvidence(runId: string): TestRunOwnershipEvidence | null {
    const durable = this.store.getTestRun(runId);
    const write = this.writes.get(runId);
    const staged = write?.dirty ? write.latest : null;
    const latest = staged ?? durable;
    if (!latest) return null;
    const active = this.active.get(runId);
    const session = this.preparationSessions.get(runId);
    return {
      // A point-in-time copy: the live record keeps changing while its owner stops it.
      run: structuredClone(active?.run ?? latest),
      durable,
      // Under admission a dirty write without a chain is one whose write threw;
      // a chain is a write still waiting for admission.
      persistence: !staged ? "committed" : write!.chain ? "pending" : "failed",
      ownedProcess: active ? {
        exited: active.exited,
        stopping: active.completion !== null,
        cancellationRequested: active.cancellationRequested,
        timedOut: active.timedOut,
      } : null,
      preparing: this.preparing.has(runId),
      preparationActive: this.preparationPromises.has(runId),
      preparationCleanupUnconfirmed: session?.cleanupUnconfirmed === true,
      finalizing: this.finalizations.has(runId),
      queueClosed: this.closed,
      admissionBlockReason: this.admissionBlock,
    };
  }

  /**
   * Whether the queue holds nothing of this registration (D3-3b). Called
   * synchronously inside database admission, under the registration's
   * lifecycle hold, immediately before a move or detach. Refuses a durable
   * queued or running row (the phase index, not run history) and any run this
   * manager still tracks for it: preparation, owned process, finalization,
   * staged or scheduled write, or run directory. That covers a run already
   * recorded as cancelled or failed whose cleanup or final receipt is still
   * pending, and one whose cleanup stayed unconfirmed. A tracked run whose
   * project cannot be read refuses every registration. Reads only; it never
   * cancels, stops, drains or forgets anything.
   */
  registrationSettled(projectId: string): boolean {
    if (this.store.countTestRuns(["queued", "running"], projectId) > 0) return false;
    const tracked = new Set<string>([
      ...this.active.keys(), ...this.preparing, ...this.preparationPromises.keys(), ...this.preparationSessions.keys(),
      ...this.preparations.keys(), ...this.finalizations.keys(), ...this.settlements.keys(), ...this.finalizationObservers.keys(),
      ...this.runDirectoryPaths.keys(), ...this.logPersistence.keys(),
    ]);
    for (const [id, write] of this.writes) if (write.dirty || write.chain) tracked.add(id);
    for (const id of tracked) {
      const owner = this.active.get(id)?.run.projectId ?? this.writes.get(id)?.latest.projectId ?? this.store.getTestRun(id)?.projectId;
      if (owner === undefined || owner === projectId) return false;
    }
    return true;
  }

  /** The admitted caller owns authorization and audit. Only a verified owned group can be signalled. */
  administrativeStopAdmitted(runId: string): { action: AdministrativeStopAction; before: TestRunOwnershipEvidence | null } {
    const before = this.administrativeEvidence(runId);
    const action = before ? administrativeStopAction(before) : "none";
    if (action === "cancel") this.cancelAdmitted(runId);
    if (action === "cleanup_retry") {
      // A retry never changes the observed exit or original stop cause.
      const active = this.active.get(runId)!;
      void this.complete(active);
      if (this.persistenceFailure) throw this.persistenceFailure;
      this.onChange(active.run.projectId);
    }
    return { action, before };
  }

  private cancelAdmitted(runId: string): TestRun {
    const active = this.active.get(runId);
    const run = active?.run ?? this.requireRun(runId);
    const session = this.preparationSessions.get(runId);
    if (run.phase === "queued" && session) {
      session.cancel();
      // The abort listener updates the live preparation record, not this persisted snapshot.
      return this.requireRun(runId);
    }
    if (run.phase === "queued") {
      run.telemetry ??= emptyTelemetry();
      run.telemetry.termination = "cancel";
      run.telemetry.cleanup = "not_required";
      this.telemetry.mark(run, "stopRequestedAt");
      run.phase = "cancelled";
      run.finishedAt = this.clock.wallNow();
      // Remove it from dispatch before yielding. The preparation flow, when
      // present, owns finalization and keeps the slot until its observer returns.
      try { this.persistNow(run); }
      finally {
        // A failed write still closes the log of the run; the failure stays recorded.
        if (!this.preparationPromises.has(run.id)) {
          void this.finish(run).catch(error => this.recordPersistenceFailure(run, error));
        }
      }
      this.onChange(run.projectId);
      return run;
    }
    if (!active || run.phase !== "running") return run;
    // A timeout that already initiated teardown remains the stop cause, even
    // when cancellation or shutdown arrives before the process exits.
    if (!active.exited && !active.timedOut) {
      active.cancellationRequested = true;
      active.run.telemetry!.termination = "cancel";
      this.telemetry.mark(active.run, "stopRequestedAt");
      this.checkpoint(active.run);
    }
    void this.complete(active);
    if (this.persistenceFailure) throw this.persistenceFailure;
    this.onChange(run.projectId);
    return run;
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    clearInterval(this.summaryMaintenance);
    if (this.outputNotification) clearTimeout(this.outputNotification);
    this.outputNotification = null;
    try {
      // Cancellation is requested synchronously when admission is free, before any exit can race it.
      const listed = this.admission.tryRun(() => this.store.listPendingTestRuns());
      const unfinished = listed.ran ? listed.value : await admitWithRetry(this.admission, () => this.store.listPendingTestRuns(), { reserved: true });
      const cancellations = await Promise.allSettled(unfinished.map(run => this.admission.run(() => this.cancelAdmitted(run.id))));
      await Promise.allSettled(this.preparationPromises.values());
      await Promise.all([...this.active.values()].map((active) => this.complete(active)));
      const finalizations = await Promise.allSettled(this.finalizations.values());
      await this.logMaintenance;
      const failures = cancellations.filter((result) => result.status === "rejected").map((result) => result.reason);
      const unfinalized = [...new Set(finalizations.filter((result) => result.status === "rejected").map((result) => result.reason))];
      // Every failure is named, so a fence refusal among them still reaches the branch below.
      if (failures.length) throw new AggregateError([...new Set([...failures, ...unfinalized])], "Nie zakończono poprawnie anulowania zadań testowych.");
      if (unfinalized.length > 1) throw new AggregateError(unfinalized, "Nie zapisano poprawnie wyników zadań testowych.");
      if (unfinalized.length) throw unfinalized[0];
      if ((this.active.size || this.preparing.size) && !this.persistenceFailure) throw new Error("Nie potwierdzono zakończenia wszystkich grup procesów testowych.");
      if (this.persistenceFailure) throw this.persistenceFailure;
    } catch (error) {
      const isFence=(failure:unknown,depth=0):boolean=>depth<4 && (failure instanceof AuthenticationProviderError
        ? failure.code.startsWith("security_fence_") : failure instanceof AggregateError && failure.errors.slice(0,128).some(value=>isFence(value,depth+1)));
      if(!isFence(error))throw error;
      // Loss of SQLite/fence authority must never prevent termination of process
      // groups already verified and owned by this manager. No requester is
      // reauthenticated and no new job is adopted from the restored database.
      for (const session of this.preparationSessions.values()) session.cancel();
      const stopped=await Promise.allSettled([...this.active.values()].map(async active=>{
        active.cancellationRequested=true;
        clearTimeout(active.timeout);
        await this.stopWithRetries(active.group);
        active.resources?.stop();
      }));
      const failures=stopped.filter(result=>result.status==="rejected").map(result=>result.reason);
      if(failures.length)throw new AggregateError([error,...failures],`${error instanceof Error?error.message:"Security fence refusal"}; owned process cleanup remains unconfirmed.`);
      throw error;
    } finally {
      // Even failed shutdown closes observation before ControlService closes the
      // store. Process ownership/occupied slots remain intact for cleanup retry.
      for (const active of this.active.values()) {
        active.resources?.stop();
        const resources = active.run.telemetry?.resources;
        if (resources && !active.run.telemetry?.finalizedAt
          && resources.status !== "legacy_unknown" && resources.status !== "unsupported") {
          resourceReason(resources, "controller_interrupted");
          resources.status = resources.sampleCount ? "partial" : "unavailable";
        }
        this.checkpoint(active.run);
      }
      // Accepted checkpoints settle before the owner may close the store.
      await Promise.allSettled([...this.writes.values()].map(write => write.chain));
      // Only after every owned process group is confirmed stopped; otherwise the
      // recorded root stays for the next start's sweep. The adapter logs a failure.
      if (this.active.size === 0) await this.runDirectories?.close().catch(() => undefined);
    }
  }

  private readonly environments = new Map<string, Record<string, string>>();
  private readonly timeouts = new Map<string, number>();

  private pump(): void {
    if (this.pumping || this.closed || this.admissionBlock) return;
    this.pumping = true;
    queueMicrotask(() => {
      // A fresh admission, never one inherited from whoever requested the pump.
      void admitWithRetry(this.admission, () => this.pumpAdmitted(), { reserved: true }).catch(error => {
        this.pumping = false;
        this.persistenceFailure ??= error;
        this.closed = true;
        this.logs.controller("test_queue.persistence_failed", { error: String(error) });
      });
    });
  }

  private pumpAdmitted(): void {
    try {
      if (this.closed || this.admissionBlock) return;
      const { limit, shortRunSlot } = this.store.getTestQueueSettings();
      const queued = this.queuedRuns();
      const occupiedWorktrees = new Set([...this.active.values()].map(({ worktreePath }) => worktreePath));
      for (const id of this.preparing) occupiedWorktrees.add(this.requireRun(id).worktreePath);
      for (;;) {
        const short = this.occupiedSlots() - this.shortRunCount() >= limit;
        if (short && (!shortRunSlot || this.shortRunCount() > 0)) break;
        const next = queued.find(({ id, worktreePath }) => !occupiedWorktrees.has(worktreePath) && (!short || this.isShortRun(id)));
        if (!next) break;
        if (short) this.shortRuns.add(next.id);
        queued.splice(queued.indexOf(next), 1);
        occupiedWorktrees.add(next.worktreePath);
        const run = this.requireRun(next.id);
        this.preparing.add(run.id);
        this.telemetry.mark(run, "admittedAt");
        this.persistNow(run);
        // Preparation is a background flow; it must never inherit (or suspend) this pump's admission.
        const preparation = this.admission.outside(() => this.prepare(run));
        this.preparationPromises.set(run.id, preparation);
        void preparation.finally(() => this.preparationPromises.delete(run.id)).catch(error => this.recordPersistenceFailure(run, error));
      }
      this.updateQueuePositions();
    } catch (error) {
      this.persistenceFailure ??= error;
      this.closed = true;
      this.logs.controller("test_queue.persistence_failed", { error: String(error) });
    } finally {
      this.pumping = false;
    }
  }

  /**
   * Only plain preset runs qualify. Runs with in-process adapter hooks (remote
   * verification, Web exports) do work outside the preset timeout.
   */
  private isShortRun(id: string): boolean {
    if (this.preparations.has(id) || this.observers.has(id) || this.settlements.has(id)) return false;
    const timeout = this.timeouts.get(id);
    return timeout !== undefined && timeout <= SHORT_RUN_MAX_TIMEOUT_MS;
  }

  /** Queued runs in queue order, as seen with not yet durable state applied. */
  private queuedRuns() {
    return this.store.listPendingTestRuns()
      .map(row => { const write = this.writes.get(row.id); return write?.dirty ? write.latest : row; })
      .filter(({ id, phase }) => phase === "queued" && !this.finalizations.has(id))
      .sort((left, right) => left.queuedAt.localeCompare(right.queuedAt));
  }

  private async prepare(run: TestRun): Promise<void> {
    const preparation = this.preparations.get(run.id);
    const session = preparation ? new PreparationSession(preparation.timeoutMs ?? 10 * 60_000) : null;
    if (session) this.preparationSessions.set(run.id, session);
    const preparationStopped = () => {
      if (run.phase !== "queued") return;
      run.telemetry!.termination = session!.signal.reason?.code === "preparation_timeout" ? "timeout" : "cancel";
      run.telemetry!.cleanup = "pending";
      this.telemetry.mark(run, "stopRequestedAt");
      this.telemetry.mark(run, "cleanupStartedAt");
      this.checkpoint(run);
      this.onChange(run.projectId);
    };
    session?.signal.addEventListener("abort", preparationStopped, { once: true });
    try {
      await this.admission.run(() => { this.authorizeDispatch(run); this.pathAdmission([run.worktreePath, run.cwd]); });
      if (preparation) {
        const input = await preparation.prepare(session!);
        session!.throwIfAborted();
        if (this.closed || (await this.current(run.id))?.phase !== "queued") return;
        run.executable = input.command.executable;
        run.args = input.command.args;
        run.cwd = input.command.cwd;
        run.worktreeHead = input.worktree.head;
        run.environmentVariableNames = input.environment.variableNames;
        run.source = pendingSourceEvidence(input.sourceObservation);
        this.environments.set(run.id, input.environment.environment);
        this.timeouts.set(run.id, input.command.preset.timeoutMs);
      }
      const observer = preparation?.observe ?? this.observers.get(run.id) ?? this.sourceObserver;
      if (!observer || !run.source.enqueue) {
        if (!preparation) this.preparing.delete(run.id);
        // Wrapped so that the admission never waits for a failed spawn's finalization.
        const { unspawned } = await this.admission.run(() => ({ unspawned: this.start(run) }));
        await unspawned;
        return;
      }
      run.source.preflight = await observer(run, "preflight");
      session?.throwIfAborted();
      run.source.queueComparison = compareSource(run.source.enqueue, run.source.preflight);
      const checkpoint = await this.admission.run(() => {
        // A cancellation can be admitted immediately after this callback. Never
        // split reading the phase from persisting the preflight checkpoint.
        if (this.closed || this.read(run.id)?.phase !== "queued") return false;
        if (run.source.queueComparison !== "match") {
          run.source = qualifySource(run.source);
          this.telemetry.mark(run, "prepareFinishedAt");
          run.telemetry!.termination = "rejected";
          run.telemetry!.cleanup = "not_required";
          run.phase = "failed";
          run.finishedAt = this.clock.wallNow();
          run.error = run.source.queueComparison === "changed" ? "Źródło testu zmieniło się podczas oczekiwania w kolejce." : "Nie udało się potwierdzić źródła testu przed uruchomieniem.";
        }
        this.persistNow(run);
        return true;
      });
      if (!checkpoint) return;
      if (run.source.queueComparison !== "match") {
        if (!preparation) this.preparing.delete(run.id);
        await this.finish(run);
        return;
      }
      // Recheck, commit `starting` provenance, persist running state and spawn in one admitted phase.
      const { unspawned } = await this.admission.run(() => {
        if (this.closed || this.read(run.id)?.phase !== "queued") return { unspawned: undefined };
        if (!preparation) this.preparing.delete(run.id);
        return { unspawned: this.start(run) };
      });
      await unspawned;
    } catch (error) {
      if (this.persistenceFailure) throw error;
      if (session?.cleanupUnconfirmed || error instanceof PreparationError && error.cleanupUnconfirmed) {
        // Keep the occupied slot and workspace permits. No automatic retry or disposal.
        if (session) session.cleanupUnconfirmed = true;
        run.telemetry!.cleanup = "failed";
        run.telemetry!.termination = "unknown";
        run.phase = "interrupted";
        run.error = "preparation_cleanup_unconfirmed";
        run.source.reasonCodes = [...new Set([...run.source.reasonCodes, "preparation_cleanup_unconfirmed"])];
        this.telemetry.mark(run, "finalizedAt");
        await this.persist(run);
        this.finalizationObservers.delete(run.id);
        this.blockAdmission("remote_execution_cleanup_unconfirmed");
        this.onChange(run.projectId);
        return;
      }
      const failed = await this.admission.run(() => {
        if (this.read(run.id)?.phase !== "queued") return false;
        const cause = session?.signal.aborted ? session.signal.reason : error;
        const refused = cause instanceof DispatchRefusedError;
        const code = refused ? "authorization_refused" : cause instanceof PreparationError ? cause.code : "preparation_failed";
        run.source.reasonCodes = [...new Set([...run.source.reasonCodes, ...(refused ? [code] : ["source_preflight_failed", code])])];
        run.source = qualifySource(run.source);
        this.telemetry.mark(run, "prepareFinishedAt");
        run.telemetry!.termination = code === "preparation_cancelled" ? "cancel" : code === "preparation_timeout" ? "timeout" : "rejected";
        run.telemetry!.cleanup = session ? "confirmed" : "not_required";
        if (session?.signal.aborted) this.telemetry.mark(run, "cleanupFinishedAt");
        run.phase = code === "preparation_cancelled" ? "cancelled" : code === "preparation_timeout" ? "timed_out" : "failed";
        run.finishedAt = this.clock.wallNow();
        run.error = session ? code : refused ? cause.message : `Nie udało się sprawdzić źródła testu: ${String(error)}`;
        this.persistNow(run);
        return true;
      });
      if (failed) await this.finish(run);
    } finally {
      session?.close();
      session?.signal.removeEventListener("abort", preparationStopped);
      const cancelled = await this.current(run.id);
      if (cancelled?.phase === "cancelled" && !cancelled.telemetry?.finalizedAt) {
        this.telemetry.mark(cancelled, "prepareFinishedAt");
        await this.finish(cancelled);
      }
      if (!session?.cleanupUnconfirmed && (await this.current(run.id))?.telemetry?.cleanup !== "failed") {
        this.preparing.delete(run.id);
        this.preparationSessions.delete(run.id);
      }
      this.pump();
    }
  }

  /**
   * Must run admitted: `starting` provenance and the running state are durable before spawn.
   * When spawn throws, returns that run's finalization, which never rejects. The run holds
   * its slot and worktree in `preparing` until it settles, so its directory is removed first.
   */
  private start(run: TestRun): Promise<void> | undefined {
    if (this.closed || this.read(run.id)?.phase !== "queued") return undefined;
    this.authorizeDispatch(run);
    this.pathAdmission([run.worktreePath, run.cwd]);
    this.preparationSessions.get(run.id)?.throwIfAborted();
    this.preparations.get(run.id)?.starting?.();
    let environment = this.environments.get(run.id) ?? {};
    let directoryError: unknown = null;
    if (this.runDirectories && !this.preparations.has(run.id)) {
      try {
        const directory = this.runDirectories.create();
        this.runDirectoryPaths.set(run.id, directory);
        // The controller's directory wins over any profile value for these names.
        environment = withRunDirectory(environment, directory);
        run.environmentVariableNames = Object.keys(environment).sort((left, right) => left.localeCompare(right));
      } catch (error) {
        directoryError = error;
        this.logs.controller("test_run.run_directory_unavailable", { runId: run.id, error: String(error) });
      }
    }
    this.telemetry.mark(run, "prepareFinishedAt");
    run.phase = "running";
    run.startedAt = this.clock.wallNow();
    run.queuePosition = null;
    this.persistNow(run);
    let child: ChildProcess;
    try {
      if (directoryError) throw new Error(RUN_DIRECTORY_UNAVAILABLE);
      child = spawn(run.executable, run.args, {
        cwd: run.cwd,
        // The resolved policy is the complete environment: nothing of the controller's own
        // process environment reaches a test unless its profile asked for it. Next.js declares
        // ProcessEnv.NODE_ENV as required, but Node child processes permit it to be omitted.
        env: environment as NodeJS.ProcessEnv,
        detached: process.platform !== "win32",
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      run.telemetry!.termination = "spawn_error";
      run.telemetry!.cleanup = "not_required";
      run.phase = "failed";
      run.error = error instanceof Error ? error.message : String(error);
      run.finishedAt = this.clock.wallNow();
      // The caller released the slot for a run about to become active; take it back. `prepare` releases it.
      this.preparing.add(run.id);
      return this.finish(run).catch((error: unknown) => {
        this.logs.controller("test_run.finalization_failed", { runId: run.id, error: String(error) });
        this.recordPersistenceFailure(run, error);
      });
    }
    this.bindRunDirectory(run, child);
    const timeout = setTimeout(() => {
      const active = this.active.get(run.id);
      if (!active || active.exited) return;
      if (active.cancellationRequested) return;
      active.timedOut = true;
      run.telemetry!.termination = "timeout";
      this.telemetry.mark(run, "stopRequestedAt");
      this.checkpoint(run);
      this.complete(active);
    }, this.timeouts.get(run.id) ?? 15 * 60_000);
    timeout.unref();
    const active: ActiveRun = {
      child, run, timeout, resources: null, started: null, cancellationRequested: false, timedOut: false,
      worktreePath: run.worktreePath, group: new OwnedProcessGroup(child), completion: null,
      executionError: null, exited: false,
      closed: new Promise<void>((resolve) => child.once("close", () => resolve())),
    };
    this.active.set(run.id, active);
    child.once("spawn", () => {
      this.telemetry.mark(run, "spawnedAt");
      active.started = this.recordStarted(active);
    });
    child.stdout?.on("data", (chunk: Buffer) => this.appendChunk(run, chunk));
    child.stderr?.on("data", (chunk: Buffer) => this.appendChunk(run, chunk));
    child.once("error", (error) => {
      if (!run.telemetry!.spawnedAt) run.telemetry!.termination = "spawn_error";
      active.executionError = error.message;
      run.error = error.message;
      this.complete(active);
    });
    child.once("exit", (code, signal) => {
      active.exited = true;
      clearTimeout(active.timeout);
      run.exitCode = code;
      run.signal = signal;
      run.source.processOutcome = active.cancellationRequested ? "cancelled" : active.timedOut ? "timed_out"
        : code === 0 && !active.executionError ? "passed" : "failed";
      this.telemetry.mark(run, "exitedAt");
      this.telemetry.mark(run, "cleanupStartedAt");
      if (run.telemetry!.termination === "unknown") run.telemetry!.termination = "exit";
      this.checkpoint(run);
      this.complete(active);
    });
    this.onChange(run.projectId);
  }

  /** Running evidence is persisted with its own admission; finalization waits for it. */
  private async recordStarted(active: ActiveRun): Promise<void> {
    const { run, child } = active;
    const started = this.preparations.get(run.id)?.started;
    if (started) {
      try { await admitWithRetry(this.admission, () => started(), { reserved: true }); }
      catch (error) {
        this.recordPersistenceFailure(run, error);
        active.executionError = "Execution acceptance could not be persisted.";
        void this.complete(active);
        return;
      }
    }
    if (child.pid && !active.completion) {
      let checkpointAt: number | null = null;
      active.resources = observeRunResources(run.telemetry!.resources!, child.pid,
        () => !active.exited && child.exitCode === null && child.signalCode === null,
        () => {
          // At most one resource-only checkpoint per ten seconds. Existing
          // log/lifecycle checkpoints and finalization also retain the summary.
          if (checkpointAt !== null && performance.now() - checkpointAt < 10_000) return;
          checkpointAt = performance.now(); this.checkpoint(run);
        }, { ...this.resourceOptions, wallNow: this.resourceOptions.wallNow ?? this.clock.wallNow });
    }
    this.checkpoint(run);
  }

  private complete(active: ActiveRun): Promise<void> {
    if (active.completion) return active.completion;
    active.completion = this.admission.outside(() => (async () => {
      const { run } = active;
      // Finalization has already prepared an immutable result. A failed durable
      // write may retry that snapshot, never rerun source/log qualification.
      if (run.telemetry?.finalizedAt) {
        await active.started;
        try { await this.finish(run); }
        finally { active.completion = null; }
        return;
      }
      try {
        if (active.exited || run.telemetry!.termination === "spawn_error") this.telemetry.mark(run, "cleanupStartedAt");
        run.telemetry!.cleanup = "pending";
        this.checkpoint(run);
        await this.stopWithRetries(active.group);
        active.resources?.stop();
        this.telemetry.mark(run, "cleanupFinishedAt");
        run.telemetry!.cleanup = "confirmed";
        // Database contention must not delay stopping an owned process. Keep
        // spawn evidence ordered before finalization and releasing the slot.
        await active.started;
        this.telemetry.mark(run, "finalizationStartedAt");
        await this.waitForOutputClose(active);
      } catch (error) {
        if (this.persistenceFailure) { active.completion = null; throw error; }
        run.telemetry!.cleanup = "failed";
        run.error = `Nie potwierdzono sprzątania procesów: ${error instanceof Error ? error.message : String(error)}`;
        active.completion = null;
        await this.persist(run);
        this.onChange(run.projectId);
        return;
      }
      try {
        this.telemetry.mark(run, "finalizationStartedAt");
        run.error = active.executionError;
        run.finishedAt = this.clock.wallNow();
        run.phase = active.cancellationRequested ? "cancelled" : active.timedOut ? "timed_out"
          : run.exitCode === 0 && !run.error ? "passed" : "failed";
        run.source.processOutcome = run.phase;
        const observer = this.preparations.get(run.id)?.observe ?? this.observers.get(run.id) ?? this.sourceObserver;
        if (observer && run.source.enqueue) {
          try {
            run.source.finish = await observer(run, "finish");
          } catch (error) {
            if (error instanceof PreparationError && error.cleanupUnconfirmed) {
              run.phase = "interrupted";
              run.error = "preparation_cleanup_unconfirmed";
              run.telemetry!.cleanup = "failed";
              this.telemetry.mark(run, "finalizedAt");
              await this.persist(run);
              this.finalizationObservers.delete(run.id);
              this.blockAdmission("remote_execution_cleanup_unconfirmed");
              return;
            }
            run.source.finish = {
              observedAt: this.clock.wallNow(), head: null, branch: null, dirty: null,
              statusDigest: null, statusEntries: null, complete: false, errorCode: "source_finish_failed",
            };
          }
          run.source = qualifySource(run.source);
          if (run.phase === "passed" && run.source.attribution !== "observed_match") {
            run.phase = "failed";
            run.error = "Polecenie zakończyło się powodzeniem, ale źródło nie zostało potwierdzone.";
          }
        }
        if (run.phase === "failed" && !run.error) run.error = `Proces testowy zakończył się z kodem ${run.exitCode ?? run.signal ?? "unknown"}.`;
        await this.finish(run);
      } catch (error) {
        this.recordPersistenceFailure(run, error);
        throw error;
      } finally {
        active.completion = null;
      }
    })());
    // Event handlers cannot await; shutdown still reports the latched durability failure.
    void active.completion.catch(error => this.recordPersistenceFailure(active.run, error));
    return active.completion;
  }

  private async stopWithRetries(group: OwnedProcessGroup): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= PROCESS_GROUP_CLEANUP_ATTEMPTS; attempt += 1) {
      try {
        await group.stop();
        return;
      } catch (error) {
        lastError = error;
        if (attempt < PROCESS_GROUP_CLEANUP_ATTEMPTS) {
          await new Promise((resolve) => setTimeout(resolve, PROCESS_GROUP_CLEANUP_RETRY_MS));
        }
      }
    }
    throw lastError;
  }

  private async waitForOutputClose(active: ActiveRun): Promise<void> {
    let timeout: NodeJS.Timeout | null = null;
    const closed = await Promise.race([
      active.closed.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), OUTPUT_CLOSE_GRACE_MS);
        timeout.unref();
      }),
    ]);
    if (timeout) clearTimeout(timeout);
    if (closed) return;
    active.child.stdout?.removeAllListeners("data");
    active.child.stderr?.removeAllListeners("data");
    active.child.stdout?.destroy();
    active.child.stderr?.destroy();
  }

  private pruneSummaries(): void {
    // Maintenance only deletes terminal summaries. Retry at the next bounded
    // interval; durable run writes still fail closed through persistNow.
    void admitWithRetry(this.admission, () => this.store.pruneTestSummaryHistory())
      .catch((error: unknown) => { this.logs.controller("test_summary.retention_failed", { error: String(error) }); });
  }

  pruneLogs(): Promise<void> {
    // Each retention answer is admitted on its own while the directory scan runs outside admission.
    // A refused admission fails this pass instead of deleting anything.
    const pruning = this.logs.pruneTests((id) => this.writes.get(id)?.dirty
      || admitWithRetry(this.admission, () => this.store.hasTestRun(id), { deadlineMs: 10_000 }));
    // The writer coalesces overlapping scans; keep only one maintenance waiter.
    if (pruning !== this.pruneOperation) {
      this.pruneOperation = pruning;
      this.logMaintenance = pruning.catch((error: unknown) => {
        this.logs.controller("test_log.cleanup_failed", { error: String(error) });
      });
    }
    return this.logMaintenance;
  }

  private finish(run: TestRun): Promise<void> {
    const existing = this.finalizations.get(run.id);
    if (existing) return existing;
    const active = this.active.get(run.id);
    if (active) { clearTimeout(active.timeout); active.resources?.stop(); }
    if (run.telemetry?.resources?.status === "pending") {
      run.telemetry.resources.status = "unavailable";
      resourceReason(run.telemetry.resources, "not_started");
    }
    this.cleanup(run.id);
    this.telemetry.mark(run, "finalizationStartedAt");
    const completion = this.admission.outside(() => (async () => {
      const preparation = this.preparations.get(run.id);
      if (preparation) {
        try { await preparation.dispose(); }
        catch {
          const session = this.preparationSessions.get(run.id);
          if (session) session.cleanupUnconfirmed = true;
          run.phase = "interrupted";
          run.error = "workspace_cleanup_failed";
          run.telemetry!.cleanup = "failed";
          this.telemetry.mark(run, "finalizedAt");
          await this.persist(run);
          this.blockAdmission("remote_execution_cleanup_unconfirmed");
          return;
        }
        this.preparations.delete(run.id);
      }
      await this.removeRunDirectory(run);
      const settle = this.settlements.get(run.id);
      this.settlements.delete(run.id);
      this.observers.delete(run.id);
      if (settle && !run.telemetry!.finalizedAt) {
        try { await settle(run, (line) => this.write(run, line)); }
        catch (error) { this.logs.controller("test_run.settle_failed", { runId: run.id, error: String(error) }); }
      }
      if (!run.telemetry!.finalizedAt) {
        try {
          await this.logs.finishTest(run.id);
        } catch (error) {
          const message = `Nie udało się zapisać lub zamknąć logu testu: ${String(error)}`;
          run.error = run.error ? `${run.error} ${message}` : message;
          if (run.phase === "passed") run.phase = "failed";
          this.logs.controller("test_log.finalization_failed", { runId: run.id, error: String(error) });
        }
        this.telemetry.mark(run, "finalizedAt");
      }
      // Terminal barrier: the final state is durable before the slot is released or success reported.
      await this.persist(run);
      const finalized = this.finalizationObservers.get(run.id);
      this.finalizationObservers.delete(run.id);
      if (finalized) {
        try { finalized(run); }
        catch (error) { this.logs.controller("test_run.finalized_observer_failed", { runId: run.id, error: String(error) }); }
      }
      this.telemetry.forget(run.id);
      this.active.delete(run.id);
      this.shortRuns.delete(run.id);
      if (!this.preparationPromises.has(run.id)) this.preparing.delete(run.id);
      this.logs.controller("test_run.finished", { runId: run.id, projectId: run.projectId, phase: run.phase, exitCode: run.exitCode });
      void this.pruneLogs();
    })()).finally(() => {
      this.finalizationObservers.delete(run.id);
      this.finalizations.delete(run.id);
      this.pump();
      this.onChange(run.projectId);
    });
    this.finalizations.set(run.id, completion);
    return completion;
  }

  /**
   * Records which process group uses the run's directory, so that a later
   * controller start removes it only once that group is gone. A detached POSIX
   * child leads its own group; Windows has no group id. Without a pid the spawn
   * failed and finalization removes the directory.
   */
  private bindRunDirectory(run: TestRun, child: ChildProcess): void {
    const directory = this.runDirectoryPaths.get(run.id);
    if (!directory || !this.runDirectories || child.pid === undefined) return;
    try { this.runDirectories.bind(directory, process.platform === "win32" ? null : child.pid); }
    catch (error) { this.logs.controller("test_run.run_directory_binding_failed", { runId: run.id, error: String(error) }); }
  }

  /**
   * Runs during finalization: the owned process group is confirmed stopped (or
   * never existed) and the run still holds its queue slot, so leftovers of
   * several runs cannot accumulate. A failure keeps the process outcome and
   * process-cleanup state; the root's startup sweep removes the directory later.
   * An attempt that exceeded its removal deadline is final: retrying would hold
   * the slot for another full deadline.
   */
  private async removeRunDirectory(run: TestRun): Promise<void> {
    const directory = this.runDirectoryPaths.get(run.id);
    if (!directory || !this.runDirectories) return;
    let lastError: unknown;
    let attempts = 0;
    for (let attempt = 1; attempt <= RUN_DIRECTORY_CLEANUP_ATTEMPTS; attempt += 1) {
      attempts = attempt;
      try {
        await this.runDirectories.remove(directory);
        this.runDirectoryPaths.delete(run.id);
        return;
      } catch (error) {
        lastError = error;
        if ((error as { code?: unknown } | null)?.code === RUN_DIRECTORY_REMOVAL_DEADLINE) break;
        if (attempt < RUN_DIRECTORY_CLEANUP_ATTEMPTS) await new Promise(resolve => setTimeout(resolve, RUN_DIRECTORY_CLEANUP_RETRY_MS));
      }
    }
    this.runDirectoryPaths.delete(run.id);
    run.source.reasonCodes = [...new Set([...run.source.reasonCodes, RUN_DIRECTORY_CLEANUP_FAILED])];
    const code = (lastError as { code?: unknown } | null)?.code;
    this.logs.controller("test_run.run_directory_cleanup_failed", { runId: run.id, attempts, code: typeof code === "string" ? code : null, error: String(lastError) });
  }

  private recordPersistenceFailure(run: TestRun, error: unknown): void {
    this.persistenceFailure ??= error;
    this.closed = true;
    this.finalizationObservers.clear();
    this.logs.controller("test_run.persistence_failed", { runId: run.id, error: String(error) });
  }

  private appendChunk(run: TestRun, chunk: Buffer): void {
    for (const line of chunk.toString("utf8").split(/\r?\n/).filter(Boolean)) this.write(run, line);
  }

  private write(run: TestRun, line: string): void {
    const bounded = line.slice(0, RUN_OUTPUT_LINE_LENGTH);
    run.logs.push(bounded);
    if (run.logs.length > RUN_OUTPUT_LINES) run.logs.splice(0, run.logs.length - RUN_OUTPUT_LINES);
    this.logs.test(run.id, bounded);
    this.schedulePersistence(run);
    this.notifyOutput(run.projectId);
  }

  private updateQueuePositions(): void {
    this.queuedRuns().forEach((run, index) => {
      const position = index + 1;
      if (run.queuePosition === position) return;
      const persisted = this.requireRun(run.id);
      persisted.queuePosition = position;
      this.persistNow(persisted);
    });
  }

  private cleanup(runId: string): void {
    const pendingPersistence = this.logPersistence.get(runId);
    if (pendingPersistence) clearTimeout(pendingPersistence);
    this.logPersistence.delete(runId);
    this.reauthorizers.delete(runId);
    this.environments.delete(runId);
    this.timeouts.delete(runId);
  }

  /** Newest state of a run, including a write still waiting for admission. Caller holds admission. */
  private read(id: string): TestRun | null {
    const write = this.writes.get(id);
    return write?.dirty ? write.latest : this.store.getTestRun(id);
  }

  /** `read` from any context: admitted immediately when possible, otherwise waits. */
  private async current(id: string): Promise<TestRun | null> {
    const write = this.writes.get(id);
    if (write?.dirty) return write.latest;
    const attempt = this.admission.tryRun(() => this.read(id));
    return attempt.ran ? attempt.value : admitWithRetry(this.admission, () => this.read(id), { reserved: true });
  }

  private requireRun(id: string): TestRun {
    const run = this.read(id);
    if (!run) throw new Error("Nie znaleziono uruchomienia testu.");
    return run;
  }

  private schedulePersistence(run: TestRun): void {
    if (this.logPersistence.has(run.id)) return;
    const timeout = setTimeout(() => {
      this.logPersistence.delete(run.id);
      if (run.phase !== "queued" && run.phase !== "running" && this.active.has(run.id)) return;
      this.checkpoint(run);
    }, LOG_PERSISTENCE_INTERVAL_MS);
    timeout.unref();
    this.logPersistence.set(run.id, timeout);
  }

  /** Fire-and-forget durable checkpoint; a genuine failure is latched and surfaced by shutdown. */
  private checkpoint(run: TestRun): void {
    this.persist(run).catch(() => undefined);
  }

  /**
   * Durable write of `run` inside an operation that already holds admission.
   * Throws (and latches) on failure.
   */
  private persistNow(run: TestRun): void {
    const write = this.stage(run);
    try { this.writeStaged(write); } catch (error) { this.recordPersistenceFailure(run, error); throw error; }
    this.forgetClean(write);
  }

  /**
   * Durable write of `run` from any context. Written before returning when
   * admission is free; otherwise ordered behind the run's pending write and
   * coalesced with it. Contention waits; only a genuine failure (or admission
   * that stays unavailable past its deadline) latches and rejects.
   */
  private persist(run: TestRun): Promise<void> {
    const write = this.stage(run);
    let attempt: { ran: boolean };
    try { attempt = this.admission.tryRun(() => this.writeStaged(write)); }
    catch (error) { this.recordPersistenceFailure(run, error); return Promise.reject(error); }
    if (attempt.ran) { this.forgetClean(write); return Promise.resolve(); }
    if (!write.chain) {
      write.chain = (async () => {
        try {
          while (write.dirty) await admitWithRetry(this.admission, () => this.writeStaged(write), { reserved: true });
        } catch (error) {
          this.recordPersistenceFailure(write.latest, error);
          throw error;
        } finally {
          write.chain = null;
          this.forgetClean(write);
        }
      })();
      write.chain.catch(() => undefined);
    }
    return write.chain;
  }

  private stage(run: TestRun): RunWrite {
    const pending = this.logPersistence.get(run.id);
    if (pending) clearTimeout(pending);
    this.logPersistence.delete(run.id);
    let write = this.writes.get(run.id);
    if (!write) { write = { latest: run, dirty: true, chain: null }; this.writes.set(run.id, write); }
    else { write.latest = run; write.dirty = true; }
    return write;
  }

  private writeStaged(write: RunWrite): void {
    if (!write.dirty) return;
    write.dirty = false;
    try { this.store.saveTestRun(write.latest); } catch (error) { write.dirty = true; throw error; }
  }

  private forgetClean(write: RunWrite): void {
    if (!write.dirty && !write.chain && this.writes.get(write.latest.id) === write) this.writes.delete(write.latest.id);
  }

  private notifyOutput(projectId: string): void {
    if (this.outputProjects.size < 128) this.outputProjects.add(projectId);
    if (this.outputNotification || this.closed) return;
    this.outputNotification = setTimeout(() => {
      this.outputNotification = null;
      if (!this.closed) {
        if (this.outputProjects.size >= 128) this.onChange(undefined, "output");
        else for (const id of this.outputProjects) this.onChange(id, "output");
      }
      this.outputProjects.clear();
    }, 500);
    this.outputNotification.unref();
  }
}
