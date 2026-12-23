import type { TestSummaryEntry, TestHistoryCoverage } from "@/shared/contracts/verification-history";
import type { GodotWebConfig } from "@/shared/contracts/godot-web";
import type { DevServerTlsMode, EnvironmentProfile, LaunchPreset, Project, Reservation, ServerCapacitySettings, TestEnvironmentProfile, TestQueueSettings, TestRun, WorktreeStorageHistoryPoint, WorktreeStorageSnapshot } from "@/shared/contracts";

export interface WorktreeStorageSample extends WorktreeStorageHistoryPoint {
  projectId: string;
  worktreePath: string;
  topDirectories: Array<{ name: string; bytes: number }>;
}

export interface NewProject {
  name: string;
  repositoryPath: string;
  port: number;
  launchPreset?: LaunchPreset;
  /** Only with the explicit `godot-web` preset. */
  godotWeb?: GodotWebConfig | null;
}

export interface ProjectGodotWebUpdate {
  launchPreset: Exclude<LaunchPreset, "auto">;
  godotWeb: GodotWebConfig | null;
  executable: string;
  args: string[];
}

export interface ProjectRegistration extends NewProject {
  executable: string;
  args: string[];
}

export interface ProjectLaunchUpdate {
  tlsMode: DevServerTlsMode;
  tlsKeyPath: string | null;
  tlsCertPath: string | null;
  tlsCaPath: string | null;
  executable: string;
  args: string[];
}

export type PendingTestRun = Pick<TestRun, "id" | "projectId" | "worktreePath" | "phase" | "queuePosition" | "queuedAt">;
export type TestRunStatusRecord = Pick<TestRun,
  "id" | "projectId" | "worktreePath" | "worktreeHead" | "worktreeBranch" | "worktreeDirty"
  | "presetId" | "phase" | "queuePosition" | "queuedAt" | "startedAt" | "finishedAt"
  | "exitCode" | "signal" | "error"
  | "source"
>;

/** Server-only immutable requester attribution; never accepted from a transport. */
export interface TestRunRequester {
  principalId: string;
  credentialId: string;
  projectId: string;
  sessionOwner: string;
  reservationId: string | null;
  leaseTokenHash: string | null;
}

export interface HumanTestRunRequester {
  kind: "human";
  projectId: string;
  sessionOwner: string;
  authority: import("./modules/identity").HumanRuntimeAuthority;
  reference: import("./modules/identity").RetainedProviderSession;
  reservationId: string | null;
  fingerprint: string;
}
export type VerificationRequester = TestRunRequester | HumanTestRunRequester;

/** Durable credential binding of a scoped agent lease, in addition to session owner and lease hash. */
export interface ReservationBinding {
  principalId: string;
  credentialId: string;
}

/** Stable reservation failure categories; messages remain compatible with legacy callers. */
export class ReservationError extends Error {
  constructor(readonly code: "claim_conflict" | "idempotency_conflict" | "claim_stale", message: string) {
    super(message);
    this.name = "ReservationError";
  }
}

export interface ReservationRequest {
  projectId: string;
  worktreePath: string;
  kind: "human" | "agent";
  owner: string;
  reason?: string;
  ttlSeconds?: number;
  maximumLifetimeSeconds?: number;
  leaseTokenHash?: string;
  idempotencyKey?: string;
  binding?: ReservationBinding;
  /** Normalized scoped mutation options; retries cannot alter TTL, placement or execution intent. */
  requestFingerprint?: string;
}

/** A scoped agent configuration change, committed atomically with its ownership, revision and audit checks. */
export type ScopedConfigurationChange =
  | { kind: "select_environment_profile"; profileName: string }
  | { kind: "set_test_preset_timeout"; presetId: string; timeoutMs: number | null; overrideLimit: number };
export interface ScopedConfigurationCommit {
  projectId: string;
  expectedRevision: number;
  /**
   * Null: the project must have no active reservation. Otherwise the caller's
   * exact scoped lease; `worktreePath`, when given, must be the claimed worktree.
   */
  claim: { reservationId: string; owner: string; leaseTokenHash: string; binding: ReservationBinding; worktreePath?: string } | null;
  change: ScopedConfigurationChange;
  attribution: { principalId: string; credentialId: string; operationId: string };
}
export type ScopedConfigurationCommitResult =
  | { status: "completed" | "noop"; revision: number }
  | { status: "project_missing" | "claim_required" | "claim_stale" | "claim_worktree_mismatch" | "revision_conflict" | "profile_not_found" | "override_limit" };

export interface TestHistoryPosition { queuedAt: string; runId: string }
export interface TestHistoryScan {
  projectId: string; from: string; to: string; before?: TestHistoryPosition; ceiling?: TestHistoryPosition;
}
export interface TestHistoryScanResult {
  items: TestSummaryEntry[]; scanned: number; more: boolean;
  last?: TestHistoryPosition; ceiling?: TestHistoryPosition;
}
/** The credential paths of a holder's binding. */
export type ClaimCredentialPath = "anonymous_installation" | "installation_token" | "provider_session" | "agent_token";
/** The holder's binding, structurally the operations' `CoordinationBinding`. */
export type ClaimHolderBinding =
  | { readonly kind: "credential"; readonly path: ClaimCredentialPath; readonly credentialId: string; readonly generation: number }
  | { readonly kind: "local_operator"; readonly installationId: string; readonly actor: "operator"; readonly via: "unix"; readonly mode: "open" | "token" | "better-auth"; readonly policyGeneration: number };
/** The holder, structurally the operations' `CoordinationSessionRef`. */
export interface ClaimHolder { readonly id: string; readonly generation: number; readonly binding: ClaimHolderBinding }
/** One live claim instance. `version` is its slot's revision, advanced by a switch. */
export interface LiveClaim {
  readonly claimId: string;
  readonly registrationId: string;
  readonly worktreePath: string;
  readonly expiresAt: number;
  readonly holder: ClaimHolder;
  readonly version: number;
}
/**
 * A registration's slot at `now`: its version, its live claim, if any, and
 * whether an unreleased legacy reservation occupies the registration (L9:
 * any kind, its expiry not evaluated), which refuses every acquisition.
 */
export interface ClaimSlotState { readonly registrationId: string; readonly version: number; readonly claim: LiveClaim | null; readonly legacyOccupied: boolean }

export interface ClaimAcquireInput {
  registrationId: string;
  /** A fresh lower-case version 4 UUID, chosen by the operation. */
  claimId: string;
  /** The exact discovered worktree path: absolute, 1 to 2048 characters, no control character. */
  worktreePath: string;
  /** Trimmed, 1 to 240 characters without a control character, or null. */
  reason: string | null;
  holder: ClaimHolder;
  ttlMs: number;
  now: number;
}
export interface ClaimRenewInput { registrationId: string; claimId: string; holder: ClaimHolder; ttlMs: number; now: number }
export interface ClaimReleaseInput { registrationId: string; claimId: string; holder: ClaimHolder; now: number; by: string }
export interface ClaimForceReleaseInput { registrationId: string; claimId: string; now: number; by: string }

/** `now` is earlier than the slot's last recorded write; nothing was written. A failure, never an absence. */
export type ClaimClockReversal = { readonly outcome: "clock_reversal" };
export type ClaimAcquisition =
  | { readonly outcome: "acquired"; readonly claim: LiveClaim }
  /** The same session already holds the slot's live claim; nothing was written. */
  | { readonly outcome: "held_by_same_session"; readonly claim: LiveClaim }
  /** Another session holds the live claim, or the registration has an unreleased legacy reservation; nothing was written. */
  | { readonly outcome: "held_by_another"; readonly version: number }
  | { readonly outcome: "registration_missing" }
  | ClaimClockReversal;
export type ClaimRenewal =
  | { readonly outcome: "renewed"; readonly claim: LiveClaim }
  /** No live claim of that ID on that registration: unknown, released, expired, superseded or another registration's. */
  | { readonly outcome: "not_live" }
  /** The live claim of that ID on that registration has another holder; nothing was written. */
  | { readonly outcome: "another_holder" }
  | ClaimClockReversal;
export type ClaimRelease =
  | { readonly outcome: "released"; readonly registrationId: string; readonly claimId: string; readonly version: number }
  | { readonly outcome: "not_live" }
  | { readonly outcome: "another_holder" }
  | ClaimClockReversal;
export type ClaimForceRelease = Exclude<ClaimRelease, { readonly outcome: "another_holder" }>;
export interface ClaimCheckInput {
  registrationId: string;
  expectedVersion: number;
  claimId: string | null;
  holder: ClaimHolder | null;
  now: number;
}
export interface ClaimSwitchInput extends ClaimCheckInput { worktreePath: string; by: string }
export type ClaimSwitch =
  | { readonly outcome: "switched"; readonly version: number; readonly claim: LiveClaim | null }
  | { readonly outcome: "changed" | "clock_reversal" };

/** The store's port (`SqliteStateStore.claimSlots()`). */
export interface ClaimSlotPort {
  readSlot(registrationId: string, now: number): ClaimSlotState | null;
  readClaim(claimId: string, now: number): LiveClaim | null;
  recheck(input: ClaimCheckInput): boolean;
  switchWorktree(input: ClaimSwitchInput): ClaimSwitch;
  acquire(input: ClaimAcquireInput): ClaimAcquisition;
  renew(input: ClaimRenewInput): ClaimRenewal;
  release(input: ClaimReleaseInput): ClaimRelease;
  forceRelease(input: ClaimForceReleaseInput): ClaimForceRelease;
}

export interface StateStore {
  claimSlots(): ClaimSlotPort;
  scanTestHistory(input: TestHistoryScan, scanLimit: number, accept: (entry: TestSummaryEntry) => boolean, matchLimit: number): TestHistoryScanResult;
  getTestSummary(projectId: string, runId: string): TestSummaryEntry | null;
  getTestHistoryCoverage(projectId: string): TestHistoryCoverage;
  listProjects(): Project[];
  getProject(id: string): Project | null;
  addProject(input: ProjectRegistration): Project;
  /** Check durable deletion restrictions before stopping a managed runtime. */
  assertProjectRemovalAllowed(projectId: string): void;
  removeProject(projectId: string, actor: string): void;
  updateProjectLaunch(projectId: string, input: ProjectLaunchUpdate, actor?: string): void;
  /**
   * Atomically changes the preset, its Godot Web configuration and resolved launch
   * command, increments the configuration revision and writes an audit event.
   */
  setProjectGodotWeb(projectId: string, input: ProjectGodotWebUpdate, actor: string): void;
  updateProjectEnvironment(projectId: string, environment: Record<string, string>, actor: string): void;
  saveProjectEnvironmentProfile(projectId: string, profile: EnvironmentProfile, actor: string): void;
  deleteProjectEnvironmentProfile(projectId: string, profileName: string, actor: string): void;
  selectProjectEnvironmentProfile(projectId: string, profileName: string, actor: string): void;
  saveProjectTestEnvironmentProfile(projectId: string, profile: TestEnvironmentProfile, actor: string): void;
  deleteProjectTestEnvironmentProfile(projectId: string, profileName: string, actor: string): void;
  assignProjectTestPresetProfile(projectId: string, presetId: string, profileName: string | null, actor: string): void;
  setProjectTestPresetTimeout(projectId: string, presetId: string, timeoutMs: number | null, actor: string): void;
  /** Incremented by every configuration write; null when the project does not exist. */
  getProjectConfigurationRevision(projectId: string): number | null;
  beginHumanConfiguration?: import("./modules/environments").HumanConfigurationStore["beginHumanConfiguration"];
  commitHumanConfiguration?: import("./modules/environments").HumanConfigurationStore["commitHumanConfiguration"];
  commitScopedConfiguration(input: ScopedConfigurationCommit): ScopedConfigurationCommitResult;
  setSelectedWorktree(projectId: string, path: string, actor?: string): void;
  getServerCapacitySettings(): ServerCapacitySettings;
  setServerCapacitySettings(settings: ServerCapacitySettings): void;
  getTestQueueSettings(): TestQueueSettings;
  setTestQueueSettings(settings: TestQueueSettings): void;
  countTestRuns(phases: TestRun["phase"][], projectId?: string, worktreePath?: string): number;
  listPendingTestRuns(): PendingTestRun[];
  listTestRuns(projectId?: string, limit?: number): TestRun[];
  hasTestRun(id: string): boolean;
  getTestRun(id: string): TestRun | null;
  getTestRunStatus(id: string): TestRunStatusRecord | null;
  findTestRunByIdempotency(actor: string, idempotencyKey: string): TestRun | null;
  getTestRunRequester(id: string): TestRunRequester | null;
  /** Marked rows with absent/corrupt attribution throw, never become legacy jobs. */
  getHumanTestRunRequester?(id: string): HumanTestRunRequester | null;
  saveTestRun(run: TestRun, idempotencyKey?: string, requester?: VerificationRequester): void;
  markInterruptedTestRuns(): void;
  pruneTestSummaryHistory(): number;
  getWorktreeStorage(projectId: string, worktreePath: string): WorktreeStorageSnapshot | null;
  saveWorktreeStorage(sample: WorktreeStorageSample): void;
  recordProjectEvent(projectId: string, eventType: string, actor: string, details: unknown): void;
  listWorktreeLaunches(projectId: string): Record<string, string>;
  humanRuntime?(): import("@/server/modules/runtime").HumanRuntimeStore;
  getActiveReservation(projectId: string): Reservation | null;
  getEffectiveReservation(projectId: string, observedAt: string): Reservation | null;
  acquireReservation(input: ReservationRequest): Reservation;
  authorizeReservation(projectId: string, owner: string, leaseTokenHash?: string, binding?: ReservationBinding | null): Reservation | null;
  renewAgentReservation(projectId: string, reservationId: string, owner: string, leaseTokenHash: string, ttlSeconds: number, binding?: ReservationBinding | null): Reservation;
  releaseAgentReservation(projectId: string, reservationId: string, owner: string, leaseTokenHash: string, binding?: ReservationBinding | null): void;
  releaseReservation(projectId: string, owner: string, force?: boolean): void;
  close(): void;
}
