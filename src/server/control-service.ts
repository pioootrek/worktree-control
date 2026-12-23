import { HumanVerificationService } from "./modules/verification";
import { ScopedDiagnostics } from "./modules/status";
import type { ProviderSessionActor } from "./modules/identity";
import type { DatabaseAdmissionOptions } from "./database-admission";
import { runStatusWaitSchema } from "@/shared/contracts/scoped-verification";
import { DashboardQueryService } from "./modules/dashboard";
import { EnvironmentService, HumanConfigurationService, ScopedConfigurationService, type ScopedConfigurationSession } from "./modules/environments";
import type { AuthenticatedPrincipal } from "./modules/identity";
import { type OperationActor, ProjectLifecycle } from "./modules/lifecycle";
import { RuntimeEffects, type RuntimeEffectsPorts, RuntimeService, ScopedRuntimeError, RuntimeAccessDenied, type RuntimeAuthorizer, type ScopedSession } from "./modules/runtime";
import { StatusService, type CompactTestStatus, type CompactEnvelope, type StatusWaitPool } from "./modules/status";
import { VerificationService, VerificationHistoryService, ScopedVerificationService } from "./modules/verification";
import type { RemoteVerificationController } from "./modules/remote-verification";
import { GODOT_WEB_ACTOR, type GodotWebService } from "./modules/godot-web";
import type { WebExportStatus } from "@/shared/contracts/godot-web";

import type {
  CacheDeletionResult,
  DashboardLiveResponse,
  DashboardResponse,
  DashboardSection,
  ProjectSnapshot,
  ProjectSummary,
  ProjectView,
  RedactedTestEnvironmentProfile,
  SafeCacheKind,
  ServerCapacitySettings,
  ServerCapacityStatus,
  TestEnvironmentProfile,
  TestQueueStatus,
  TestRun,
} from "@/shared/contracts";
import type { GitWorktreeReader } from "./git-worktrees";
import { type LaunchCommandResolver, type NextTlsConfiguration, ProjectLaunchCommandResolver } from "./launch-command";
import { type LogWriter, nullLogWriter } from "./log-writer";
import { ProcessManager } from "./process-manager";
import type { StateStore } from "./state-store";
import { admissionOf, type DatabaseAdmission } from "./database-admission";
import { ProjectTestCommandResolver } from "./test-command";
import type { TestJobManager } from "./test-job-manager";
import { AllowlistedWorktreeCacheCleaner, type WorktreeCacheCleaner, type WorktreeStorageManager } from "./worktree-storage";

/** A service's synchronous answer whether it still has work for a registration (the test queue, Godot Web). */
interface RegistrationSettlement {
  registrationSettled(projectId: string): boolean;
}

/** An absent service has no work; a present one counts as settled only on a literal `true`. */
function settledBy(service: RegistrationSettlement | null | undefined, id: string): boolean {
  if (service == null) return true;
  try {
    const port: unknown = Reflect.get(service, "registrationSettled");
    return typeof port === "function" && Reflect.apply(port, service, [id]) === true;
  } catch {
    return false;
  }
}

/** Fixed step names of a detached registration's cleanup; the only detail its log carries. */
type RegistrationCleanupStep = "dashboard_cache" | "godot_web" | "test_logs";

export class ControlService {
  private readonly lifecycle: ProjectLifecycle;
  /** Post-commit cleanups of detached registrations; each settles without rejecting and removes itself. */
  private readonly registrationCleanups = new Set<Promise<void>>();
  /** Set once shutdown has drained the cleanups; later detaches are logged and skipped. */
  private registrationCleanupClosed = false;
  private readonly runtime: RuntimeService;
  private readonly environments: EnvironmentService;
  private readonly verification: VerificationService;
  private readonly verificationHistory: VerificationHistoryService;
  private readonly dashboardQueries: DashboardQueryService;
  private readonly statusQueries: StatusService;
  private readonly scopedVerification?: ScopedVerificationService;
  private readonly humanVerification?: HumanVerificationService;
  private readonly humanConfiguration?: HumanConfigurationService;
  private readonly scopedConfiguration?: ScopedConfigurationService;
  private readonly diagnostics?: ScopedDiagnostics;

  constructor(
    private readonly store: StateStore,
    private readonly git: GitWorktreeReader,
    private readonly processes: ProcessManager,
    private readonly logs: LogWriter = nullLogWriter,
    private readonly commands: LaunchCommandResolver = new ProjectLaunchCommandResolver(),
    private readonly storage?: WorktreeStorageManager,
    private readonly cacheCleaner: WorktreeCacheCleaner = new AllowlistedWorktreeCacheCleaner(),
    testCommands: ProjectTestCommandResolver = new ProjectTestCommandResolver(),
    private readonly tests?: TestJobManager,
    lifecycle?: ProjectLifecycle,
    /**
     * The retired Knowledge application slot (D3-3b), kept so positional
     * callers keep their argument order. Only `undefined` fits: the project
     * lifecycle runs as `project.archive`, `project.restore`,
     * `registration.attach` and `registration.move` on the operations runtime.
     */
    _retiredKnowledge?: undefined,
    private readonly remoteVerification?: RemoteVerificationController,
    runtimeAuthorizer?: RuntimeAuthorizer,
    private readonly godotWeb?: GodotWebService,
  ) {
    this.lifecycle = lifecycle ?? new ProjectLifecycle(store, processes);
    this.storage?.assertLifecycle(this.lifecycle);
    this.runtime = new RuntimeService(store, git, processes, logs, commands, this.lifecycle);
    this.environments = new EnvironmentService(store, logs, this.lifecycle, this.runtime);
    this.verificationHistory = new VerificationHistoryService(store);
    this.verification = new VerificationService(store, git, logs, testCommands, this.lifecycle, tests);
    // Cutover (D3-5): a live session claim refuses a legacy test run without a requester at dispatch too, as at enqueue.
    // Godot Web's own export follows the managed server (which a claim holder controls) and is not a legacy request.
    tests?.configureInstallationFence?.(run => { if (run.actor !== GODOT_WEB_ACTOR) this.lifecycle.assertNoSessionClaim(run.projectId); });
    this.dashboardQueries = new DashboardQueryService({
      store,
      git,
      processes,
      storage,
      discoverPresets: (project, worktreePath) => this.verification.discoverPresets(project, worktreePath),
      capacity: (projects) => this.lifecycle.capacityStatus(projects),
      testQueue: () => this.testQueueStatus(),
      webExport: (projectId) => this.godotWeb?.status(projectId) ?? null,
    });
    this.statusQueries = new StatusService(store, processes);
    if (runtimeAuthorizer?.resolveHumanRuntimeAuthority && store.humanRuntime && store.beginHumanConfiguration && store.commitHumanConfiguration) {
      this.humanConfiguration = new HumanConfigurationService({ resolveHumanRuntimeAuthority: runtimeAuthorizer.resolveHumanRuntimeAuthority.bind(runtimeAuthorizer) },
        { admission: admissionOf(store), getProject: store.getProject.bind(store), getActiveReservation: store.getActiveReservation.bind(store),
          getProjectConfigurationRevision: store.getProjectConfigurationRevision.bind(store), beginHumanConfiguration: store.beginHumanConfiguration.bind(store), commitHumanConfiguration: store.commitHumanConfiguration.bind(store) },
        store.humanRuntime(), git, processes, this.lifecycle, path => testCommands.discover(path));
    }
    if (runtimeAuthorizer?.captureHumanVerificationAuthority && runtimeAuthorizer.validateHumanVerificationAuthority && store.humanRuntime) {
      this.humanVerification = new HumanVerificationService({
        captureHumanVerificationAuthority: runtimeAuthorizer.captureHumanVerificationAuthority.bind(runtimeAuthorizer),
        validateHumanVerificationAuthority: runtimeAuthorizer.validateHumanVerificationAuthority.bind(runtimeAuthorizer),
      }, store, store.humanRuntime(), git, testCommands, this.verification, this.statusQueries, !!tests?.configureRequesterAuthorizer,
      projectId => this.lifecycle.assertNoSessionClaim(projectId));
    }
    if (runtimeAuthorizer) {
      this.scopedVerification = new ScopedVerificationService(runtimeAuthorizer, store, git, testCommands, this.verification, tests,
        this.humanVerification && ((run, requester) => this.humanVerification!.authorizeDispatch(run, requester)),
        projectId => this.lifecycle.assertNoSessionClaim(projectId));
      this.scopedConfiguration = new ScopedConfigurationService(runtimeAuthorizer, store, git, processes, this.lifecycle,
        worktreePath => testCommands.discover(worktreePath), logs);
      this.diagnostics = new ScopedDiagnostics(runtimeAuthorizer, store, {
        logs: (id, limit) => this.statusQueries.logs(id, limit),
        ownRun: (actor, input) => this.requireScopedVerification().status(actor, input),
        capacity: () => this.lifecycle.capacityStatusCompact(), queue: () => this.testQueueStatus(),
      });
    }
  }

  /** Core admission of the store this facade operates on; transports admit each request with it. */
  get admission(): DatabaseAdmission { return admissionOf(this.store); }

  /** Scoped agent runtime access; enforcement and safe views live in the runtime module. */
  /** Whether the scoped agent services (configuration, verification, diagnostics) are configured; the MCP transport gates their tools on it. */
  scopedRuntimeEnabled(): boolean { return !!this.scopedConfiguration; }
  scopedDiagnosticActions(actor: AuthenticatedPrincipal) { return this.requireDiagnostics().actions(actor); }
  scopedRuntimeLogs(actor: AuthenticatedPrincipal, input: unknown) { return this.requireDiagnostics().runtimeLogs(actor, input); }
  scopedTestLogs(actor: AuthenticatedPrincipal, input: unknown) { return this.requireDiagnostics().testLogs(actor, input); }
  scopedProjectStorage(actor: AuthenticatedPrincipal, input: unknown) { return this.requireDiagnostics().projectStorage(actor, input); }
  scopedServerCapacity(actor: AuthenticatedPrincipal) { return this.requireDiagnostics().capacity(actor); }
  scopedTestQueue(actor: AuthenticatedPrincipal) { return this.requireDiagnostics().queue(actor); }
  private requireDiagnostics() { if (!this.diagnostics) throw new RuntimeAccessDenied(); return this.diagnostics; }
  humanConfigurationOperation(actor: ProviderSessionActor, value: unknown, options?: DatabaseAdmissionOptions, deliver?: (result: unknown) => void): Promise<unknown> {
    if (!this.humanConfiguration) return Promise.reject(new RuntimeAccessDenied());
    return this.humanConfiguration.execute(value, actor, options, result => {
      const receipt = result as { outcome?: string; replayed?: boolean; projectId?: string };
      if (receipt.outcome === "completed" && !receipt.replayed && receipt.projectId) this.invalidateDashboardMetadata(receipt.projectId);
      deliver?.(result);
    });
  }
  humanVerificationOperation(actor: ProviderSessionActor, value: unknown, options?: DatabaseAdmissionOptions, deliver?: (result: unknown) => void): Promise<unknown> {
    if (!this.humanVerification) return Promise.reject(new RuntimeAccessDenied());
    return this.humanVerification.execute(value, actor, options, deliver);
  }
  scopedTestPresets(actor: AuthenticatedPrincipal, input: unknown) { return this.requireScopedVerification().presets(actor, input); }
  enqueueScopedTest(actor: AuthenticatedPrincipal, session: ScopedConfigurationSession, input: unknown) {
    return this.requireScopedVerification().enqueue(actor, session, input);
  }
  scopedTestRun(actor: AuthenticatedPrincipal, session: ScopedSession, input: unknown) {
    const status = this.requireScopedVerification().status(actor, input);
    return this.statusQueries.scopedTest(status, JSON.stringify([actor.principalId, actor.credentialId, session.owner]));
  }
  async cancelScopedTest(actor: AuthenticatedPrincipal, session: ScopedSession, input: unknown) {
    await this.requireScopedVerification().cancel(actor, session, input);
    return this.scopedTestRun(actor, session, input);
  }
  waitForScopedTestChange(actor: AuthenticatedPrincipal, session: ScopedSession,
    value: unknown, signal?: AbortSignal, sessionClosed?: () => boolean) {
    const parsed = runStatusWaitSchema.safeParse(value);
    if (!parsed.success) throw new ScopedRuntimeError("invalid_request", "Exactly one run status target is required.");
    const input = parsed.data;
    return this.statusQueries.wait({ kind: "scoped-run", id: input.runId, read: () => {
      if (sessionClosed?.()) throw new Error("STATUS_CLOSED");
      return this.scopedTestRun(actor, session, { runId: input.runId });
    } }, input.cursor, session.owner, input.timeoutMs, signal);
  }
  private requireScopedVerification(): ScopedVerificationService {
    if (!this.scopedVerification) throw new Error("Scoped verification is unavailable.");
    return this.scopedVerification;
  }

  /** Scoped profile selection and configuration; enforcement, revision CAS and safe views live in the environments module. */
  scopedEnvironmentProfiles(actor: AuthenticatedPrincipal, input: unknown) { return this.requireScopedConfiguration().listEnvironmentProfiles(actor, input); }
  selectScopedEnvironmentProfile(actor: AuthenticatedPrincipal, session: ScopedConfigurationSession, input: unknown) {
    return this.requireScopedConfiguration().selectEnvironmentProfile(actor, session, input);
  }
  scopedProjectConfiguration(actor: AuthenticatedPrincipal, input: unknown) { return this.requireScopedConfiguration().projectConfiguration(actor, input); }
  async setScopedTestPresetTimeout(actor: AuthenticatedPrincipal, session: ScopedConfigurationSession, input: unknown) {
    const receipt = await this.requireScopedConfiguration().setTestPresetTimeout(actor, session, input);
    if (receipt.outcome === "completed") this.invalidateDashboardMetadata(receipt.projectId);
    return receipt;
  }
  authorizeScopedConfiguration(...args: Parameters<ScopedConfigurationService["authorize"]>): void {
    this.requireScopedConfiguration().authorize(...args);
  }
  authorizeScopedConfigurationReplay(...args: Parameters<ScopedConfigurationService["authorizeReplay"]>): void {
    this.requireScopedConfiguration().authorizeReplay(...args);
  }
  private requireScopedConfiguration(): ScopedConfigurationService {
    if (!this.scopedConfiguration) throw new Error("Scoped agent configuration is unavailable.");
    return this.scopedConfiguration;
  }
  remoteVerificationEnabled(): boolean { return !!this.remoteVerification; }
  submitRemoteVerification(input: unknown, actor: AuthenticatedPrincipal) { return this.requireRemoteVerification().submit(input, actor); }
  getRemoteVerification(requestId: string, actor: AuthenticatedPrincipal) { return this.requireRemoteVerification().status(requestId, actor); }
  cancelRemoteVerification(requestId: string, actor: AuthenticatedPrincipal) { return this.requireRemoteVerification().cancel(requestId, actor); }
  private requireRemoteVerification(): RemoteVerificationController {
    if (!this.remoteVerification) throw new Error("Remote verification is not enabled.");
    return this.remoteVerification;
  }

  async dashboard(): Promise<DashboardResponse> {
    return this.dashboardQueries.dashboard();
  }

  dashboardLive(projectIds: string[], sections: DashboardSection[]): DashboardLiveResponse {
    return this.dashboardQueries.live(projectIds, sections);
  }

  projectSummaries(): ProjectSummary[] {
    return this.dashboardQueries.projectSummaries();
  }

  serverCapacity(): ServerCapacityStatus {
    return this.lifecycle.capacityStatus();
  }

  setServerCapacity(settings: ServerCapacitySettings): ServerCapacityStatus {
    if (typeof settings.enabled !== "boolean" || !Number.isInteger(settings.limit) || settings.limit < 1 || settings.limit > 64) {
      throw new Error("Limit serwerów musi być liczbą całkowitą od 1 do 64.");
    }
    this.store.setServerCapacitySettings(settings);
    this.logs.controller("server_capacity.updated", { ...settings });
    return this.lifecycle.capacityStatus();
  }

  testQueueStatus(): TestQueueStatus {
    return this.verification.testQueueStatus();
  }

  setTestQueueLimit(limit: number): TestQueueStatus {
    return this.verification.setTestQueueLimit(limit);
  }

  async enqueueTest(
    projectId: string,
    worktreePath: string,
    presetId: string,
    actor: OperationActor = { owner: "local-user" },
    idempotencyKey?: string,
    presetArgs: readonly string[] = [],
  ): Promise<TestRun> {
    return this.verification.enqueueTest(projectId, worktreePath, presetId, actor, idempotencyKey, undefined, undefined, presetArgs);
  }

  cancelTest(runId: string, actor: OperationActor = { owner: "local-user" }): Promise<TestRun> {
    return this.verification.cancelTest(runId, actor);
  }

  listTestHistory(input: unknown) { return this.verificationHistory.list(input); }
  testRunSummary(input: unknown) { return this.verificationHistory.summary(input); }
  testMetrics(input: unknown) { return this.verificationHistory.metrics(input); }
  compareTestRuns(input: unknown) { return this.verificationHistory.compare(input); }

  testRun(runId: string): TestRun {
    return this.verification.testRun(runId);
  }

  compactTestRunStatus(runId: string): CompactEnvelope<CompactTestStatus> {
    return this.statusQueries.test(runId);
  }

  runtimeLogs(projectId: string, limit?: number) {
    return this.statusQueries.logs(projectId, limit);
  }

  statusWaitDiagnostics(owner?: string) { return this.statusQueries.diagnostics(owner); }
  cancelStatusWaits(owner: string) { this.statusQueries.cancelSession(owner); }
  /** The one wait budget and sampler shared by legacy run waits and `project.wait`. */
  statusWaitPool(): StatusWaitPool { return this.statusQueries.waitPool; }

  /** Legacy run wait only (D3-3c): a project change is `project.wait` on the operation surfaces. */
  waitForStatusChange(input: { runId: string; cursor: string; timeoutMs?: number }, owner: string, signal?: AbortSignal) {
    return this.statusQueries.wait({ kind: "run", id: input.runId }, input.cursor, owner, input.timeoutMs, signal);
  }

  /**
   * The registration writer's exclusive hold for a move or detach (D3-3b):
   * the shared lifecycle lock taken without waiting and without admission,
   * or null when the controller is closing, the lock is taken, or the
   * runtime, a start, a scan or maintenance is not settled. The release is
   * idempotent and never frees a later hold on the same ID.
   */
  tryAcquireRegistration(id: string): { release(): void } | null {
    return this.lifecycle.tryAcquireRegistration(id);
  }

  /**
   * The registration's lifecycle hold for the operations runtime's runtime
   * and claim effects (D3-5): waits outside admission in the one lock chain
   * runtime changes, test admission and cache maintenance share. Rejects
   * with `LifecycleHoldRefused` when closing or aborted.
   */
  holdRegistration(id: string, signal?: AbortSignal): Promise<{ release(): void }> {
    return this.lifecycle.holdRegistration(id, signal);
  }

  /**
   * The runtime effects of the operations runtime (D3-5) over this facade's
   * store, launch resolver and lifecycle coordination (its capacity
   * included), with the caller's Git reader, process manager, port probe and
   * change notification. Bootstrap (`runtimeLifecycle`) builds it once.
   */
  runtimeEffects(ports: Pick<RuntimeEffectsPorts, "git" | "processes" | "portInUse" | "changed">): RuntimeEffects {
    return new RuntimeEffects({
      admission: admissionOf(this.store), store: this.store, commands: this.commands, lifecycle: this.lifecycle,
      git: ports.git, processes: ports.processes, portInUse: ports.portInUse, changed: ports.changed,
    });
  }

  /**
   * Synchronous, in the writer's admitted phase: whether neither the test
   * queue nor Godot Web still has work for the registration. An absent
   * service has none. A present service that lacks the answer, throws or
   * answers anything but `true` counts as unsettled.
   */
  registrationSettled(id: string): boolean {
    if (typeof id !== "string" || id.length === 0) return false;
    return settledBy(this.tests, id) && settledBy(this.godotWeb, id);
  }

  /**
   * After a committed detach: schedules the registration's controller-side
   * cleanup and returns at once. The cleanup evicts the repository's dashboard
   * cache entry, forgets the generations Godot Web owns for the ID, prunes
   * test logs left without a run and logs only the ID and the names of failed
   * or skipped steps.
   *
   * It starts detached from the caller's admission (`outside`, so the
   * lifecycle's own `idle` never suspends the writer's phase) on the ID's
   * lifecycle chain. Called while the writer holds the registration, it waits
   * behind that hold without blocking it, and no start, export or other
   * serialized work for the ID interleaves with it. The cleanup itself holds
   * no admission. When the lifecycle refuses it before it runs (a closing
   * controller or refused admission), it runs without the chain and keeps
   * Godot Web generations if a registration with the ID is present again or
   * its presence cannot be read. Shutdown drains it before closing the
   * services it uses. Nothing reaches the caller.
   */
  registrationDetached(id: string, repositoryPath: string): void {
    if (typeof id !== "string" || id.length === 0) return;
    const path = typeof repositoryPath === "string" && repositoryPath.length > 0 ? repositoryPath : null;
    if (this.registrationCleanupClosed) {
      this.logRegistration("registration.cleanup_skipped", { registrationId: id });
      return;
    }
    let started = false;
    const onChain = (): Promise<void> => {
      started = true;
      return this.admission.idle(() => this.cleanUpDetachedRegistration(id, path, true), { reserved: true });
    };
    let queued: Promise<void>;
    try {
      // Queued without awaiting: the holder calling `serialized` for its own ID cannot deadlock here.
      queued = this.admission.outside(() => this.lifecycle.serialized(id, onChain));
    } catch (error) {
      queued = Promise.reject(error);
    }
    const tracked: Promise<void> = queued
      .then(() => undefined, () => started ? undefined : this.admission.outside(() => this.cleanUpDetachedRegistration(id, path, false)))
      .catch(() => undefined)
      .finally(() => { this.registrationCleanups.delete(tracked); });
    this.registrationCleanups.add(tracked);
  }

  /** Every step is attempted once; a failure is recorded by step name only and never rejects. */
  private async cleanUpDetachedRegistration(id: string, repositoryPath: string | null, onChain: boolean): Promise<void> {
    const failedSteps: RegistrationCleanupStep[] = [];
    const skippedSteps: RegistrationCleanupStep[] = [];
    const attempt = async (step: RegistrationCleanupStep, effect: () => unknown): Promise<void> => {
      try { await effect(); } catch { failedSteps.push(step); }
    };
    if (repositoryPath !== null) await attempt("dashboard_cache", () => this.dashboardQueries.remove(repositoryPath));
    const godotWeb = this.godotWeb;
    if (godotWeb) {
      // Off the chain, a registration recreated under this ID may own the generations by now.
      if (!onChain && await this.registrationMayExist(id)) skippedSteps.push("godot_web");
      else await attempt("godot_web", () => godotWeb.forget(id));
    }
    const tests = this.tests;
    if (tests) await attempt("test_logs", () => tests.pruneLogs());
    this.logRegistration("registration.detached", {
      registrationId: id,
      cleanup: failedSteps.length || skippedSteps.length ? "incomplete" : "completed",
      ...(failedSteps.length ? { failedSteps } : {}),
      ...(skippedSteps.length ? { skippedSteps } : {}),
    });
  }

  /** True unless a fresh admitted read confirms no registration has the ID. */
  private async registrationMayExist(id: string): Promise<boolean> {
    try {
      return await this.admission.detached(() => this.store.getProject(id) != null, { reserved: true });
    } catch {
      return true;
    }
  }

  private logRegistration(event: string, details: Record<string, unknown>): void {
    try { this.logs.controller(event, details); } catch { /* A lost log line never fails a committed detach. */ }
  }

  /** Waits for every scheduled detach cleanup, including ones scheduled meanwhile, then refuses new ones. */
  private async drainRegistrationCleanups(): Promise<void> {
    while (this.registrationCleanups.size > 0) await Promise.all(this.registrationCleanups);
    this.registrationCleanupClosed = true;
  }

  async configureGodotWeb(projectId: string, input: unknown, actor: OperationActor = { owner: "local-user" }): Promise<ProjectView> {
    const project = await this.requireGodotWeb().configure(projectId, input, actor);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  rebuildWebExport(projectId: string, actor: OperationActor = { owner: "local-user" }): Promise<WebExportStatus> {
    return this.requireGodotWeb().rebuild(projectId, actor);
  }

  webExportStatus(projectId: string): WebExportStatus | null {
    this.lifecycle.requireProject(projectId);
    return this.godotWeb?.status(projectId) ?? null;
  }

  private requireGodotWeb(): GodotWebService {
    if (!this.godotWeb) throw new Error("The Godot Web runtime is unavailable in this controller mode.");
    return this.godotWeb;
  }

  async setProjectTls(projectId: string, input: NextTlsConfiguration): Promise<void> {
    await this.runtime.setProjectTls(projectId, input);
    this.invalidateDashboardMetadata(projectId);
  }

  async setProjectEnvironment(projectId: string, environment: Record<string, string>, actor: OperationActor = { owner: "local-user" }): Promise<ProjectView> {
    const project = await this.environments.setProjectEnvironment(projectId, environment, actor);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  async saveEnvironmentProfile(projectId: string, name: string, environment: Record<string, string>, actor: OperationActor = { owner: "local-user" }, restart = false): Promise<ProjectView> {
    const project = await this.environments.saveEnvironmentProfile(projectId, name, environment, actor, restart);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  async selectEnvironmentProfile(projectId: string, name: string, actor: OperationActor = { owner: "local-user" }, restart = false): Promise<ProjectView> {
    const project = await this.environments.selectEnvironmentProfile(projectId, name, actor, restart);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  async deleteEnvironmentProfile(projectId: string, name: string, actor: OperationActor = { owner: "local-user" }): Promise<ProjectView> {
    const project = await this.environments.deleteEnvironmentProfile(projectId, name, actor);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  testEnvironmentProfiles(projectId: string): {
    profiles: RedactedTestEnvironmentProfile[];
    presetProfiles: Record<string, string>;
    systemVariableNames: string[];
  }{
    return this.environments.testEnvironmentProfiles(projectId);
  }

  async saveTestEnvironmentProfile(
    projectId: string,
    input: { name: string; environment: Record<string, string>; mode?: TestEnvironmentProfile["policy"]["mode"]; serverProfile?: string | null; nodeEnv?: TestEnvironmentProfile["nodeEnv"]; requiredVariables?: string[] },
    actor: OperationActor = { owner: "local-user" },
  ): Promise<ProjectView> {
    const project = await this.environments.saveTestEnvironmentProfile(projectId, input, actor);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  async deleteTestEnvironmentProfile(projectId: string, name: string, actor: OperationActor = { owner: "local-user" }): Promise<ProjectView> {
    const project = await this.environments.deleteTestEnvironmentProfile(projectId, name, actor);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  async assignTestPresetProfile(projectId: string, presetId: string, name: string | null, actor: OperationActor = { owner: "local-user" }): Promise<ProjectView> {
    const project = await this.environments.assignTestPresetProfile(projectId, presetId, name, actor);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  async setTestPresetTimeout(projectId: string, presetId: string, timeoutMs: number | null, actor: OperationActor = { owner: "local-user" }): Promise<ProjectView> {
    const project = await this.verification.setTestPresetTimeout(projectId, presetId, timeoutMs, actor);
    this.invalidateDashboardMetadata(projectId);
    return project;
  }

  async projectSnapshot(projectId: string): Promise<ProjectSnapshot> {
    return this.dashboardQueries.projectSnapshot(this.lifecycle.requireProject(projectId));
  }

  async refreshProjectMetadata(projectId: string): Promise<ProjectSnapshot> {
    return this.dashboardQueries.refresh(this.lifecycle.requireProject(projectId));
  }

  async refreshWorktreeStorage(projectId: string, worktreePath: string): Promise<void> {
    await this.lifecycle.serialized(projectId, async () => {
      const project = this.lifecycle.requireProject(projectId);
      const worktrees = await this.git.list(project.repositoryPath);
      const selected = this.lifecycle.resolveWorktree(project, worktrees, worktreePath);
      this.storage?.queue(project.id, selected.path, true);
      this.logs.controller("worktree_storage.refresh_requested", { projectId, worktreePath: selected.path });
    });
  }

  async deleteWorktreeCache(projectId: string, worktreePath: string, cache: SafeCacheKind): Promise<CacheDeletionResult> {
    return this.lifecycle.serialized(projectId, async () => {
      const project = this.lifecycle.requireProject(projectId);
      const worktrees = await this.git.list(project.repositoryPath);
      const selected = this.lifecycle.resolveWorktree(project, worktrees, worktreePath);
      const auditDetails = { worktreePath: selected.path, cache, target: `${selected.path}/.next` };
      let releaseMaintenance: (() => void) | null = null;
      try {
        const runtime = this.processes.snapshot(projectId);
        if (
          runtime.worktreePath === selected.path
          && (runtime.phase === "starting" || runtime.phase === "running" || runtime.phase === "stopping")
        ) {
          throw new Error("Zatrzymaj serwer tego worktree przed usunięciem katalogu .next.");
        }
        const reservation = this.store.getActiveReservation(projectId);
        // Cutover (D3-5): a live session claim protects its pinned worktree whatever the legacy projection says.
        if (reservation?.worktreePath === selected.path || this.lifecycle.sessionClaimWorktree(projectId) === selected.path) {
          throw new Error("Zwolnij blokadę tego worktree przed usunięciem katalogu .next.");
        }
        if (this.storage?.isBusy(projectId, selected.path)) {
          throw new Error("Poczekaj na zakończenie pomiaru dysku przed usunięciem katalogu .next.");
        }
        if (this.store.countTestRuns(["queued", "running"], projectId, selected.path) > 0) {
          throw new Error("Poczekaj na zakończenie testów tego worktree przed usunięciem katalogu .next.");
        }
        releaseMaintenance = this.lifecycle.acquireMaintenance(projectId, selected.path);
        if (!releaseMaintenance) {
          throw new Error("Poczekaj na zakończenie pomiaru dysku przed usunięciem katalogu .next.");
        }
        // Deletion is SQL-free and may be long; the maintenance permit keeps the worktree reserved meanwhile.
        const result = await this.admission.idle(() => this.cacheCleaner.remove(selected.path, cache));
        this.store.recordProjectEvent(projectId, "worktree_cache.delete_succeeded", "local-user", { ...auditDetails, removed: result.removed });
        releaseMaintenance();
        releaseMaintenance = null;
        this.storage?.queue(projectId, selected.path, true);
        this.logs.controller("worktree_cache.deleted", { projectId, ...auditDetails, removed: result.removed });
        return result;
      } catch (error) {
        this.store.recordProjectEvent(projectId, "worktree_cache.delete_failed", "local-user", {
          ...auditDetails,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      } finally {
        releaseMaintenance?.();
      }
    });
  }

  closeAdmission(): void {
    this.lifecycle.closeAdmission();
    this.processes.closeAdmission?.();
  }

  async shutdown(): Promise<void> {
    this.closeAdmission();
    const failures: unknown[] = [];
    // Detach cleanups use Godot Web, the test queue and the dashboard cache: settle them before any of those closes.
    await this.drainRegistrationCleanups();
    // Ending preview sessions first suppresses late publication; the queue then cancels their exports.
    const previews = this.godotWeb?.close();
    const cleanup = await Promise.allSettled([this.lifecycle.closeAndDrain(), this.tests?.shutdown(), this.processes.stopAll(), previews]);
    failures.push(...cleanup.filter((result) => result.status === "rejected").map((result) => result.reason));
    try {
      await this.storage?.close();
    } catch (error) {
      failures.push(error);
    }
    this.statusQueries.close();
    this.dashboardQueries.close();
    this.git.close?.();
    // Unconfirmed process/job/storage cleanup may still need the owned database.
    if (!failures.length) try {
      // Accepted database work, backups and provider executions settle first; a failed drain keeps ownership.
      const owner = this.store as StateStore & { closeAfterDrain?: () => Promise<void> };
      if (owner.closeAfterDrain) await owner.closeAfterDrain();
      else this.store.close();
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.logs.close();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw new AggregateError(failures, "Nie zakończono poprawnie wszystkich zasobów kontrolera.");
  }

  private invalidateDashboardMetadata(projectId: string): void {
    this.dashboardQueries.invalidate(this.lifecycle.requireProject(projectId).repositoryPath);
  }

}
