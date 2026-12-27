import { randomBytes, randomUUID } from "node:crypto";
import { databaseUnavailable, type DatabaseAdmissionOptions } from "../database-admission";
import type { SqliteStateStore } from "../sqlite-store";
import type { LogWriter } from "../log-writer";
import { AuthenticationProviderError, type VerifiedProviderSession } from "../modules/authentication";
import {
  AgentTokenVerifier, CoalescingWorktreeDiscovery, CompositeCredentialVerifier, createAccountOperations, createAccountProviderOperations, createAccountTokenOperations,
  createConfigurationOperations, createCoordinationOperations, createEventsSubscribe, createKnowledgeAttachmentOperations, createKnowledgeContentOperations, createKnowledgeWrites, createListenerBoundary, createProjectMutations, createProjectReads, createProjectTransferOperations, createProjectWait, createRemoteOperations,
  createBackupOperations, createRoleOperations, createRuntimeOperations, createSystemOperations, createTestRunOperations, createUserBackupOperations, createVaultOperations, createWorkerRecoveryOperations, InstallationVerifier, OperationError, OperationRegistry, OperationRunner, ProviderSessionVerifier, sessionDescribe,
  sqliteGrants, SqliteResourceResolver, admissionFailureOf, classify, coordinationFacts, currentAuthorityWithCredential, mintOfflineContext, publicError,
  resolveAcceptance,
  type AccountProviderPort, type Actor, type AuthenticationContext, type CoordinationKind, type CoordinationPresentation, type CoordinationPurpose,
  type CoordinationRow, type EventSource, type ListenerBoundary, type OperationRuntime, type PresentedCredentials,
  type BackupOperationPorts, type ProviderDecisionPhase, type RegistrationPlacementReader, type SystemOperationPorts, type TestRunOperationPorts, type UserBackupOperationPorts, type VaultOperationPorts, type WorktreeGit,
} from "../modules/operations";
import { StatusWaitPool } from "../modules/status";
import { authenticationModes, type AuthenticationMode, type ListenerKind, type PublicOperationError } from "../../shared/contracts/operations";
import type { McpCoordinationDiagnostics } from "../../shared/contracts/mcp-diagnostics";
import { projectCoordinationDiagnostics } from "../coordination-diagnostics";
import { CONTROLLER_OPERATION_SESSION_POLICY, ControllerOperationSessionResolutionError, type ControllerOperationSessionAuthority, type ProviderSessionEligibility, type createControllerOperationEligibility } from "./authentication-provider-lifetime";
import type { AuthenticationRequestBudget } from "./authentication-request-budget";
import { claimOperations, claimSlotResolution } from "./claims";
import { configurationPorts, type ConfigurationOptions } from "./configuration";
import { CoordinationBudget } from "./coordination-budget";
import { createCoordinationRevocation, initializeRefusal, OPERATOR_BINDING_LIMIT, operatorBindingOf, presentationKind } from "./coordination-runtime";
import { knowledgeAttachmentPorts, knowledgeContentPorts, type KnowledgeAttachmentConfiguration } from "./knowledge-content";
import type { OperationRetention } from "./operation-retention";
import { projectMutationPorts, unavailableProjectMutationPorts, type ProjectMutationOptions } from "./project-mutations";
import { projectTransferPorts } from "./project-transfer";
import { remoteVerificationPorts, type RemoteVerificationStorage } from "./remote-verification";
import { runtimeLifecycle, type RuntimeLifecycleOptions } from "./runtime-lifecycle";

export type { ProjectMutationOptions } from "./project-mutations";
/**
 * The project mutation options of a configured runtime (D3-3b): both runtime
 * hooks, optional on `ProjectMutationOptions` for synthetic fixtures only,
 * are required here.
 */
export type ConfiguredProjectMutationOptions = ProjectMutationOptions
  & Required<Pick<ProjectMutationOptions, "registrationSettled" | "registrationDetached">>;

type ServedListener = Exclude<ListenerKind, "offline">;
/**
 * The wait pool port of `project.wait` (D3-3c), typed by the operation's own
 * ports: `epoch` and `openProject`. The controller's `StatusWaitPool`
 * (`ControlService.statusWaitPool()`) satisfies it.
 */
export type ProjectWaitPool = Parameters<typeof createProjectWait>[0]["pool"];
/**
 * Upper bound of the wait for core admission of one coordination diagnostics
 * read (D1c-3). Past it the read answers `null`; it never queues longer and
 * never holds the owner CLI's or the dashboard's own timeout.
 */
export const COORDINATION_DIAGNOSTICS_ADMISSION_MS = 1_000;
/** One presented request's ticket in the shared coordination budget. */
type CoordinationTicket = ReturnType<CoordinationBudget["request"]>;

/**
 * The coordination lease of one presented request (D1c-2), present on a
 * successful mint exactly when a presentation was supplied. It holds the
 * request's budget ticket until the transport calls `release` after the
 * request's real settlement (the response finished and every started handler
 * settled); `release` is idempotent and never throws.
 *
 * `sessionId` and `generation` name the presented row (`null` for `open`,
 * whose row the operation creates). `operatorBinding` is the unix operator's
 * `Coordination-Operator` value under the admitted policy (`null` on every
 * other listener); on a fresh open the transport returns it beside the secret.
 *
 * `activity` records one qualifying use (an accepted tool call or resource
 * read, at its start and at its settlement) on an `active` lease: a fresh core
 * admission revalidates the context with the existing credential, listener
 * and controller checks and the exact stored row, then records the use of
 * that row at the runtime clock. It rejects with an `OperationError` when the
 * context no longer authenticates, the row is not live (it is never revived),
 * the lease was released, or admission refuses. On an `open` or `close` lease
 * it resolves without any read or write. The transport must not call it for
 * `coordination.renew` or `coordination.close`: renewal is no qualifying use.
 */
export interface CoordinationLease {
  readonly sessionId: string | null;
  readonly generation: number | null;
  readonly operatorBinding: string | null;
  activity(signal?: AbortSignal): Promise<void>;
  release(): void;
}

export type MintResult =
  | { readonly ok: true; readonly context: AuthenticationContext; readonly coordination?: CoordinationLease }
  | { readonly ok: false; readonly error: PublicOperationError; readonly retryAfterSeconds?: number };

/**
 * The answer of `largeRequestCredentials` (D3-2c): whether the presented
 * credential authenticates now on that listener. It carries no context; the
 * request still mints after its body.
 */
export type LargeRequestCheck = { readonly ok: true } | { readonly ok: false; readonly error: PublicOperationError };
const LARGE_REQUEST_ADMITTED: LargeRequestCheck = Object.freeze({ ok: true as const });

export interface OperationsRuntimeOptions {
  store: SqliteStateStore;
  /** The immutable start snapshot. Never the stored next-start selection. */
  activeMode: string;
  now(): number;
  logs: Pick<LogWriter, "controller">;
  listeners: Readonly<Partial<Record<ServedListener, () => boolean>>>;
  eligibility: Pick<ReturnType<typeof createControllerOperationEligibility>, "controllerEligible" | "providerSessionEligible">;
  /** Administration-owned stable accessor; offline callers may supply null. */
  provider: ControllerOperationSessionAuthority | null;
  requestBudget: AuthenticationRequestBudget;
  /**
   * Runtime facts of the project reads. The controller passes its process
   * manager's in-memory placement and its Git reader; offline callers pass a
   * stopped placement (no controller runs managed servers) and their own reader.
   *
   * `waitPool` is the one wait budget and sampler of `project.wait` (D3-3c).
   * The controller passes `ControlService.statusWaitPool()`, so project waits
   * and legacy run waits share its counts, epoch and shutdown. Absent
   * (fixtures, offline callers, where `project.wait` is excluded anyway): each
   * composition gets its own `StatusWaitPool`, which starts no timer until a
   * wait opens. Throws `TypeError` at composition when a given pool has no
   * string `epoch` or no `openProject` function.
   */
  projectReads: { placement: RegistrationPlacementReader; git: WorktreeGit; waitPool?: ProjectWaitPool };
  /**
   * The controller's idempotency store and fingerprint key, from
   * `initializeOperationRetention` (once per database-owner lifetime, before
   * this composition). Absent or null (offline callers, or retention
   * unavailable): a keyed request is `unavailable`/`idempotency_unavailable`.
   * Only the runner receives them; the returned `runtime` carries neither.
   */
  retention?: OperationRetention | null;
  /**
   * The controller's scoped Knowledge change publisher, called exactly once
   * after each fresh Knowledge write (`knowledge.create_thread`, the eleven
   * content writes of D3-2b and the attachment upload of D3-2c), never on a
   * replay or a refusal. Absent (offline callers): nothing is published.
   * Bootstrap adapts it into each operation's total port: a throw or a
   * returned promise stays inside the adapter, so a missed refresh never
   * turns a durable record into an unknown one.
   */
  knowledge?: { changed(projectId: string): unknown };
  /**
   * The controller's Knowledge attachment storage (D3-2c): the object
   * directory and the installed policy it already owns, read once here. The
   * five attachment definitions are registered in every supported mode
   * either way. Absent (offline callers, no storage configured): each answers
   * `unavailable`/`attachments_unavailable` when it executes, and no
   * directory is assumed or created. Throws `TypeError` at composition for a
   * relative directory or limits outside the supported policy.
   */
  attachments?: KnowledgeAttachmentConfiguration;
  /**
   * The project transfer (D3-10b): the version an export records in its
   * manifest, and the state directory, where no export may lie. The three
   * operations also need `attachments`; without both they stay registered and
   * answer `unavailable`/`transfer_unavailable` before any file or effect.
   */
  projectTransfer?: { applicationVersion: string; stateDirectory: string };
  /**
   * The provider port of `account.enroll` and `account.recover` (D3-1d):
   * `accountProviderPort()` of the provider administration on this store
   * (the controller's lifetime online, the offline administration under the
   * held lock). Absent or null: both operations stay registered and answer
   * `unavailable`/`provider_unavailable` before anything else.
   */
  accountProvider?: AccountProviderPort | null;
  /**
   * The six project and registration mutations (D3-3b): the controller's Git
   * reader, launch command resolver, Godot Web validator, the lifecycle's
   * non-waiting registration hold, the registration settlement and detach
   * hooks of its service, and its change publisher. The definitions are
   * registered in every supported mode either way. Absent (tests, offline
   * callers that are no project client): each answers
   * `unavailable`/`project_mutations_unavailable` before the commit point,
   * with no Git, port, hold or store write. Throws `TypeError` at composition
   * when a required callback is not a function.
   */
  projectMutations?: ConfiguredProjectMutationOptions;
  /**
   * The online controller supplies its one lifecycle, Git reader, process
   * manager and change publisher. Offline and partial test compositions
   * omit these together. They cannot change claims or run server effects.
   */
  runtimeLifecycle?: RuntimeLifecycleOptions;
  /** Configuration discovery, notifications and safe Vault metadata (D3-6). */
  configuration?: ConfigurationOptions;
  /** The online controller's finite job owner and history readers. Partial compositions fail closed. */
  testRuns?: TestRunOperationPorts;
  /** The online controller's storage, capacity, log, diagnostics, directory and Godot Web owners (D3-8a). Partial compositions fail closed. */
  system?: SystemOperationPorts;
  /** The online controller's encrypted DEV Vault (D3-9). Partial compositions fail closed. */
  vault?: VaultOperationPorts;
  /** The online controller's export schedules, their files and the recovery of those files (D3-10). Partial compositions fail closed. */
  userBackups?: UserBackupOperationPorts;
  /** The controller's backups of the whole installation (D3-11); `launchRestore` starts the accepted restore, if it is the one named, and does nothing without one. Partial compositions fail closed. */
  backups?: { ports: BackupOperationPorts; launchRestore(operationId: string): void };
  /** The remote verification's records (D3-12). Absent: the store's own. */
  remoteVerification?: RemoteVerificationStorage;
  /** The online controller's event hub (D3-8b). Absent: `events.subscribe` stays registered and refuses as `stream_closed`. */
  events?: EventSource;
}

/** Never substitute an empty claim slot, an idle process or an uncoordinated hold. */
function unavailableLifecycle(): never {
  throw new OperationError("unavailable", "runtime_lifecycle_unavailable");
}

function holds(call: () => unknown): boolean {
  try {
    const value = call();
    if (value === true) return true;
    // Do not leave a rejected promise unhandled when a synchronous port errs.
    Promise.resolve(value).catch(() => undefined);
  } catch (error) {
    // Closed, unless the database could not answer: then nothing is granted either, and the caller is told why.
    if (databaseUnavailable(error)) throw error;
  }
  return false;
}
const refused = (reason: string): MintResult => Object.freeze({ ok: false, error: publicError(new OperationError("unauthenticated", reason)) });

/** The purpose a context of each presentation kind is revalidated with at mint: `active` serves ordinary work and renewal alike. */
const MINT_PURPOSE: Readonly<Record<CoordinationKind, CoordinationPurpose | undefined>> = Object.freeze({ open: "open", active: undefined, close: "close" });
const accountOf = (actor: Actor): string | null => actor.kind === "human" || actor.kind === "agent" ? actor.accountId : null;

/** A failure of `activity`: an `OperationError` in every case. */
function activityFailure(error: unknown, signal: AbortSignal | undefined): OperationError {
  if (admissionFailureOf(error) || databaseUnavailable(error)) {
    return signal?.aborted ? new OperationError("unavailable", "request_cancelled", { retry: "retry" }) : classify(error, null);
  }
  if (error instanceof OperationError) return error;
  // The store's refusal of a row that is no longer exactly live (closed, expired, changed or a reversed clock). Matched by
  // name: bootstrap does not import the session store's module.
  if (error instanceof Error && error.name === "CoordinationSessionConflict") return new OperationError("unauthenticated", "coordination_session_not_live");
  return new OperationError("internal", "coordination_activity_failed");
}

function mintFailure(error: unknown, admissionOptions: DatabaseAdmissionOptions): MintResult {
  // Match the runner: an aborted admission is cancellation, not contention.
  const failure = admissionOptions.signal?.aborted && admissionFailureOf(error)
    ? new OperationError("unavailable", "request_cancelled", { retry: "retry" }) : error;
  return Object.freeze({ ok: false, error: publicError(failure) });
}

/** One store owner, shared by mounted transports. */
export function buildOperationsRuntime(options: OperationsRuntimeOptions) {
  const { store, activeMode, now, logs, provider, eligibility } = options;
  const supported = (authenticationModes as readonly string[]).includes(activeMode);
  // The verifier calls this only inside an admitted phase. Evaluate the policy
  // there directly so unrelated queued tickets cannot turn it into a refusal.
  const admittedProviderSessionEligible = () => supported && provider !== null
    && holds(eligibility.providerSessionEligible) && holds(() => provider.isSessionAuthorityEligible());
  const providerSessionEligibility = (): ProviderSessionEligibility => {
    if (!supported || provider === null) return "ineligible";
    const checked = store.admission.tryRun(admittedProviderSessionEligible);
    return !checked.ran ? "busy" : checked.value ? "eligible" : "ineligible";
  };
  /**
   * The same decision for a request that may wait: at once when admission is
   * free, otherwise in the gate's bounded queue behind its current holder.
   * Rejects with `busy`/`admission_refused` when the wait is refused or runs
   * out, with `unavailable`/`request_cancelled` when `signal` ended it, and
   * with `unavailable`/`database_unavailable` when the gate is closed.
   */
  const awaitProviderSessionEligibility = async (signal?: AbortSignal): Promise<Exclude<ProviderSessionEligibility, "busy">> => {
    const checked = providerSessionEligibility();
    if (checked !== "busy") return checked;
    try {
      return await store.admission.run(() => admittedProviderSessionEligible() ? "eligible" as const : "ineligible" as const, { signal });
    } catch (error) {
      if (!admissionFailureOf(error)) throw error;
      throw signal?.aborted ? new OperationError("unavailable", "request_cancelled", { retry: "retry" }) : classify(error, null);
    }
  };
  /** False includes contention; use providerSessionEligibility to distinguish it. */
  const providerSessionEligible = () => providerSessionEligibility() === "eligible";
  const resolveSession: ControllerOperationSessionAuthority["resolveRequest"] = (headers, requestOptions) => {
    const resolutionFailure = (error: unknown) => {
      if (error instanceof ControllerOperationSessionResolutionError) {
        return error.code === "cancelled" ? new OperationError("unavailable", "request_cancelled", { retry: "retry" })
          : new OperationError("busy", "admission_refused");
      }
      // Before the provider's own errors: a security fence that waits is one of their kind.
      if (error instanceof AuthenticationProviderError && !databaseUnavailable(error)) {
        // The provider reports an abort seen after its borrow was admitted with its own error.
        if (error.code === "cancelled") return new OperationError("unavailable", "request_cancelled", { retry: "retry" });
        // Resolution answers "no session" with null. Every other provider error
        // (failed plugin, unavailable, disposed) is the server's state, not a controller bug.
        return new OperationError("unavailable", "provider_session_unavailable", { retry: "retry" });
      }
      if (!admissionFailureOf(error) && !databaseUnavailable(error)) return error;
      return requestOptions?.signal?.aborted ? new OperationError("unavailable", "request_cancelled", { retry: "retry" })
        : classify(error, null);
    };
    try {
      if (requestOptions?.signal?.aborted) throw new OperationError("unavailable", "request_cancelled", { retry: "retry" });
      const checked = providerSessionEligibility();
      if (checked === "ineligible") return { result: Promise.resolve(null), settled: Promise.resolve() };
      if (checked === "eligible") {
        const resolution = provider!.resolveRequest(headers, requestOptions);
        const result = resolution.result.catch(error => { throw resolutionFailure(error); });
        result.catch(() => undefined);
        return { result, settled: resolution.settled };
      }
      const entered = awaitProviderSessionEligibility(requestOptions?.signal)
        .then(answer => answer === "eligible" ? provider!.resolveRequest(headers, requestOptions) : null);
      const result = entered.then(resolution => resolution ? resolution.result : null).catch(error => { throw resolutionFailure(error); });
      result.catch(() => undefined);
      return { result, settled: entered.then(resolution => resolution?.settled, () => undefined) };
    } catch (error) {
      const result = Promise.reject(resolutionFailure(error));
      result.catch(() => undefined);
      return { result, settled: Promise.resolve() };
    }
  };
  // In particular, legacy boot must not construct a boundary or verifier.
  if (!supported) {
    return Object.freeze({ supported: false as const, eligible: () => false, providerSessionEligible, providerSessionEligibility, awaitProviderSessionEligibility, resolveSession, requestBudget: options.requestBudget,
      mint: async (): Promise<MintResult> => refused("unknown_mode"),
      mintOffline: async (): Promise<MintResult> => refused("unknown_mode") });
  }
  const mode = activeMode as AuthenticationMode;
  const configured = options.runtimeLifecycle;
  if (configured !== undefined && typeof store.claimSlots !== "function") {
    throw new TypeError("Runtime lifecycle needs the claim slot store.");
  }
  const controllerEligible = () => holds(eligibility.controllerEligible);
  // Taken on the first provider decision, never at composition: a providerless boot touches no provider storage.
  let borrowPorts: { storage: ReturnType<SqliteStateStore["authenticationProviderStorage"]>; transaction: ReturnType<SqliteStateStore["operationIdempotency"]> } | undefined;
  /**
   * The provider borrow's decision seam (D3-1d), synchronous and admission-free:
   * only inside a provider operation that still holds its borrow, `commit`
   * outside any SQL transaction (the commit point writes the `started`
   * record) and `recheck` inside the provider's transaction. `decide` runs
   * exactly once, in `runControllerOperation` of that borrow; its throw is
   * rethrown unchanged.
   */
  const providerDecision = (phase: ProviderDecisionPhase, decide: () => void): void => {
    if (phase !== "commit" && phase !== "recheck") throw new OperationError("internal", "provider_decision_phase");
    borrowPorts ??= { storage: store.authenticationProviderStorage(), transaction: store.operationIdempotency() };
    const { storage, transaction } = borrowPorts;
    if (storage.operationActive() !== true) throw new OperationError("internal", "provider_borrow_inactive");
    if (transaction.inTransaction() !== (phase === "recheck")) throw new OperationError("internal", "provider_transaction_state");
    storage.runControllerOperation(decide);
  };
  const remote = remoteVerificationPorts({ store, mode, now, storage: () => options.remoteVerification ?? { records: store, connection: store.remoteConnection } });
  const runtime: OperationRuntime = Object.freeze({
    admission: store.admission,
    resolver: new SqliteResourceResolver(store.projectDirectoryReader(), claimSlotResolution(store, now), options.testRuns ?? null, options.userBackups ?? null, remote),
    // sqliteGrants returns a FACTORY, not a snapshot. The runner calls it in each phase.
    grants: sqliteGrants(store.accountGrantsReader()),
    now,
    observer: Object.freeze({ streamDisposalFailed(event: { operationId: string; kind: "rejected" | "timed_out" }) {
      logs.controller("operations.stream_disposal_failed", { operationId: event.operationId, kind: event.kind });
    } }),
    providerDecision,
  });
  const registry = new OperationRegistry();
  registry.register(sessionDescribe);
  // The first project read family (D2a). The catalog is the store's write-free
  // reader on its core connection; discovery is coalesced per repository.
  const catalog = store.projectCatalogReader();
  const placement = options.projectReads.placement;
  const projectReads = createProjectReads({
    catalog,
    placement,
    discovery: new CoalescingWorktreeDiscovery(options.projectReads.git),
    workers: remote.workers,
  });
  registry.register(projectReads.list);
  registry.register(projectReads.status);
  registry.register(projectReads.worktrees);
  // The project wait (D3-3c) over the same catalog, placement and runtime clock as the reads, so its compact status page
  // and cursor observe what `project.status` releases. It excludes the worker and offline listeners.
  const configuredPool = options.projectReads.waitPool;
  if (configuredPool !== undefined && (typeof configuredPool?.epoch !== "string" || typeof configuredPool.openProject !== "function")) {
    throw new TypeError("Invalid project wait pool.");
  }
  const pool = configuredPool ?? new StatusWaitPool();
  registry.register(createProjectWait({ catalog, placement, pool }));
  const tests = createTestRunOperations(options.testRuns, pool);
  for (const operation of Object.values(tests)) registry.register(operation);
  for (const operation of Object.values(createSystemOperations(options.system))) registry.register(operation);
  for (const operation of Object.values(createVaultOperations(options.vault))) registry.register(operation);
  for (const operation of Object.values(createUserBackupOperations(options.userBackups))) registry.register(operation);
  for (const operation of Object.values(createBackupOperations(options.backups?.ports))) registry.register(operation);
  for (const operation of Object.values(createRemoteOperations(remote))) registry.register(operation);
  // Served over a stopped installation alone (`offline-worker-recovery.ts`); registered here so that every listener refuses them by name.
  for (const operation of Object.values(createWorkerRecoveryOperations(undefined))) registry.register(operation);
  registry.register(createEventsSubscribe({ source: options.events ?? { subscribe: () => "closed" }, resolver: runtime.resolver }));
  // The project and registration mutations (D3-3b): the six D3-3a definitions over bootstrap's ports, in every supported
  // mode; each excludes the worker listener. Without configured options they stay registered and refuse unavailable.
  const configuredMutations = options.projectMutations;
  if (configuredMutations !== undefined && (typeof configuredMutations?.registrationSettled !== "function"
    || typeof configuredMutations.registrationDetached !== "function")) {
    throw new TypeError("Configured project mutations need registrationSettled and registrationDetached.");
  }
  const projectMutations = createProjectMutations(configuredMutations === undefined
    ? unavailableProjectMutationPorts(store) : projectMutationPorts(store, configuredMutations));
  for (const operation of Object.values(projectMutations)) registry.register(operation);
  // Claims, runtime and configuration mutations take the same registration hold before their effect.
  // claim.acquire takes it inside its Git preparation.
  const lifecycle = configured === undefined ? {
    hold: unavailableLifecycle, liveClaim: unavailableLifecycle, metrics: unavailableLifecycle,
    start: unavailableLifecycle, restart: unavailableLifecycle, stop: unavailableLifecycle,
    switch: unavailableLifecycle, forceStop: unavailableLifecycle,
  } : runtimeLifecycle(configured);
  const claims = claimOperations(store, {
    git: configured === undefined ? { listTrees: unavailableLifecycle } : configured.git,
    hold: lifecycle.hold, changed: configured?.changed,
  });
  const servers = createRuntimeOperations(lifecycle);
  for (const operation of Object.values(claims)) registry.register(operation);
  for (const operation of Object.values(servers)) registry.register(operation);
  const configuration = createConfigurationOperations(configurationPorts(store, {
    ...options.configuration,
    now,
    commands: options.configuration?.commands ?? configuredMutations?.commands,
    git: configured?.git ?? options.projectReads.git, processes: configured?.processes, hold: lifecycle.hold,
  }));
  for (const operation of Object.values(configuration)) registry.register(operation);
  // The one Knowledge change publisher of every Knowledge write, read once here. Each operation calls it exactly once
  // after a fresh success (its finalize; a replay never gets there). Total: a throw is logged by operation ID without
  // the thrown value, and a returned promise's rejection is absorbed.
  const publish = options.knowledge?.changed;
  const knowledgeChanged = (projectId: string, operationId: string): void => {
    if (typeof publish !== "function") return;
    try {
      const returned: unknown = Reflect.apply(publish, options.knowledge, [projectId]);
      // Do not leave a rejected promise unhandled; the refresh is best effort.
      if (typeof returned === "object" && returned !== null && typeof (returned as { then?: unknown }).then === "function") Promise.resolve(returned).catch(() => undefined);
    } catch {
      try { logs.controller("operations.knowledge_notification_failed", { operationId }); } catch { /* Diagnostics never change the outcome. */ }
    }
  };
  // The first retained mutation (D2b-2) over the store's own thread writer. It
  // shares no code or idempotency table with the legacy Knowledge write.
  const knowledgeWrites = createKnowledgeWrites({
    writer: store.knowledgeThreadWriter(),
    changed: projectId => knowledgeChanged(projectId, "knowledge.create_thread"),
    id: randomUUID,
  });
  registry.register(knowledgeWrites.createThread);
  // The Knowledge content family (D3-2b): the 26 D3-2a definitions over bootstrap's ports, in every supported mode;
  // each excludes the worker listener. Their ports take the store's writer lazily, inside an admitted phase.
  const knowledgeContent = createKnowledgeContentOperations(knowledgeContentPorts(store, knowledgeChanged));
  for (const operation of Object.values(knowledgeContent)) registry.register(operation);
  // The Knowledge attachment family (D3-2c): the five definitions over bootstrap's ports and the same publisher, in every
  // supported mode; each excludes the worker listener. Without configured storage they stay registered and refuse on execute.
  const knowledgeAttachments = createKnowledgeAttachmentOperations(knowledgeAttachmentPorts(store, knowledgeChanged, options.attachments));
  for (const operation of Object.values(knowledgeAttachments)) registry.register(operation);
  // The project transfer (D3-10b), on the private socket and offline alone. A created project is published as
  // `project.create` publishes one, an import into an existing project as any Knowledge write.
  const { attachments: storage, projectTransfer } = options;
  const transfers = createProjectTransferOperations(storage === undefined || projectTransfer === undefined ? undefined
    : projectTransferPorts(store, { ...projectTransfer, storage, now, logs, knowledgeChanged,
      projectCreated: (projectId, operationId) => {
        try { Promise.resolve(configuredMutations?.changed(projectId, null, operationId)).catch(() => undefined); } catch { /* A missed refresh never changes the outcome. */ }
      } }));
  for (const operation of Object.values(transfers)) registry.register(operation);
  // Account administration (D3-1a) over the store's own account port. It administers
  // better-auth accounts only; open and token mode answer accounts_not_enabled.
  const accounts = createAccountOperations({ store: store.accountAdministration(), id: randomUUID });
  registry.register(accounts.list);
  registry.register(accounts.get);
  registry.register(accounts.create);
  registry.register(accounts.disable);
  // Agent token administration (D3-1c) over the same account port: one token per agent account,
  // replaced atomically and delivered once. Only the verifier reaches the store.
  const tokens = createAccountTokenOperations({ store: store.accountAdministration(), id: randomUUID, secret: () => randomBytes(32).toString("hex") });
  registry.register(tokens.issue);
  registry.register(tokens.revoke);
  // Human enrollment and recovery (D3-1d) over the provider administration's port. The handler runs
  // outside admission; its hooks decide on the provider's borrow through `providerDecision` above.
  const accountProvider = createAccountProviderOperations({ store: store.accountAdministration(), revision: () => randomBytes(16).toString("hex"),
    provider: options.accountProvider ?? null });
  registry.register(accountProvider.enroll);
  registry.register(accountProvider.recover);
  // Role administration (D3-1b) over the store's own role port; authors are verified
  // through the account port. Better-auth only, like account administration.
  const roles = createRoleOperations({ store: store.roleAdministration(), principals: store.accountAdministration() });
  registry.register(roles.list);
  registry.register(roles.grant);
  registry.register(roles.revoke);
  registry.register(roles.adminGrant);
  registry.register(roles.adminRevoke);
  // Coordination sessions (D1c-2): the three trusted definitions; the registry's sealed copies keep their trust. Each
  // phase reads its store from the presented context's facts, so they take no ports here. Worker and offline are excluded.
  const coordination = createCoordinationOperations();
  registry.register(coordination.open);
  registry.register(coordination.renew);
  registry.register(coordination.close);
  const registryView = Object.freeze({
    get: registry.get.bind(registry),
    ids: registry.ids.bind(registry),
    availableOn: registry.availableOn.bind(registry),
    idsOn: registry.idsOn.bind(registry),
  });
  // The runner copies the key at construction. It is given a copy that is zeroed right after, so
  // nothing returned from here (the runner keeps its runtime argument) holds the key's bytes.
  const fingerprintKey = options.retention ? new Uint8Array(options.retention.fingerprintKey) : null;
  const runner = new OperationRunner(options.retention && fingerprintKey
    ? { ...runtime, idempotency: options.retention.idempotency, fingerprintKey } : runtime);
  fingerprintKey?.fill(0);
  const sessions = provider === null ? null : new ProviderSessionVerifier({
    providerId: provider.providerId, reader: provider.reader, now, eligible: admittedProviderSessionEligible,
    stagedCapacity: CONTROLLER_OPERATION_SESSION_POLICY.stagedCapacity,
    stagedTtlMs: CONTROLLER_OPERATION_SESSION_POLICY.stagedTtlMs,
  });
  const agentVerifier = new AgentTokenVerifier({ reader: store.machineCredentialReader(), now });
  const verifier = new CompositeCredentialVerifier({
    installation: new InstallationVerifier({ mode, reader: store }),
    agent: agentVerifier,
    providerSession: sessions,
  });
  const boundaries: Partial<Record<ServedListener, ListenerBoundary>> = {};
  /** Each served listener's live check, shared by its boundary and by every presented request's own boundary. */
  const listenerOpen: Partial<Record<ServedListener, () => boolean>> = {};
  for (const listener of ["api", "mcp", "worker", "unix"] as const) {
    const open = options.listeners[listener];
    if (!open) continue;
    const serving = () => controllerEligible() && holds(open);
    listenerOpen[listener] = serving;
    boundaries[listener] = createListenerBoundary({ mode, listener, verifier, open: serving });
  }
  Object.freeze(boundaries);
  Object.freeze(listenerOpen);
  /**
   * The one coordination budget of this online runtime (D1c-2), shared by the
   * new presented sessions and the legacy MCP sessions. Taken on the first
   * presented request or legacy call, never at composition: an offline
   * runtime, a legacy-free boot and a fake store touch no session storage.
   * Its revocation callbacks read persisted credentials inside the caller's
   * admission and free a slot only for a proven permanent revocation.
   */
  let budget: CoordinationBudget | undefined;
  const coordinationBudget = (): CoordinationBudget => {
    if (budget) return budget;
    const revocation = createCoordinationRevocation({
      credentials: () => store.machineCredentialReader(),
      agent: agentVerifier,
      provider: provider === null ? null : { providerId: provider.providerId, reader: provider.reader },
      providerEligible: admittedProviderSessionEligible,
      now,
    });
    budget = new CoordinationBudget(store.coordinationSessions(), now,
      (row: CoordinationRow) => revocation.revoked(row),
      (principalId: string, credentialId: string) => revocation.legacyRevoked(principalId, credentialId));
    return budget;
  };
  /**
   * The checks every mint makes before its boundary, in this order: the
   * controller gate, a served listener, the accepted credential combination,
   * provider eligibility for a provider session (busy or unavailable throw),
   * and a readable clock. A refusal, or `null` to continue.
   */
  const preflight = (listener: ServedListener, presented: PresentedCredentials): MintResult | null => {
    if (!controllerEligible()) return refused("listener_closed");
    if (!boundaries[listener]) return refused("listener_closed");
    const acceptance = resolveAcceptance(mode, listener, presented);
    if (!acceptance.accepted) return refused(acceptance.reason);
    if (acceptance.path === "provider_session") {
      const checked = providerSessionEligibility();
      if (checked === "busy") throw new OperationError("busy", "admission_refused");
      if (checked === "ineligible") throw new OperationError("unavailable", "provider_session_unavailable", { retry: "retry" });
    }
    const at: unknown = now();
    if (typeof at !== "number" || !Number.isFinite(at)) {
      Promise.resolve(at).catch(() => undefined);
      return refused("invalid_credential");
    }
    return null;
  };
  /**
   * The presented credentials with the trusted provider handle: a session the
   * provider resolved outside admission is staged for exactly one `verify`; a
   * wire string is never accepted as a staged handle. `null` when staging refuses.
   */
  const stagedCredentials = (presented: PresentedCredentials, resolvedSession: VerifiedProviderSession | null): PresentedCredentials | null => {
    if (presented.providerSession && sessions && resolvedSession) {
      const handle = sessions.stage(resolvedSession);
      if (!handle) return null;
      return { ...presented, providerSession: { secret: handle } };
    }
    if (presented.providerSession) return { ...presented, providerSession: { secret: "" } };
    return presented;
  };
  /**
   * One qualifying use of an `active` context's exact stored row, inside the
   * caller's admitted phase: an ordinary revalidation (credential, listener,
   * controller, the live policy and the row against the mint baseline, which
   * also removes an observed expiry), then `use` of that phase's row at the
   * runtime clock through the context's own store port.
   */
  const recordActivity = (context: AuthenticationContext): void => {
    const { authority } = currentAuthorityWithCredential(context, undefined);
    const facts = coordinationFacts(authority);
    const session = authority.coordinationSession, row = facts.row;
    if (facts.kind !== "active" || !session || !row || session.id !== row.id || session.generation !== row.generation) {
      throw new OperationError("unauthenticated", "coordination_session_changed");
    }
    const at: unknown = now();
    if (!Number.isSafeInteger(at) || (at as number) < 0) {
      Promise.resolve(at).catch(() => undefined);
      throw new OperationError("unauthenticated", "coordination_unavailable");
    }
    const notLive = () => new OperationError("unauthenticated", "coordination_session_not_live");
    // This sample may differ from the phase's own. A reversed clock writes nothing; a sample at or past the expiry
    // of the row that phase matched removes exactly that row before the refusal, as every D1c-1 phase does.
    const latest = Math.max(row.createdAt, row.firstUsedAt ?? 0, row.lastActivityAt ?? 0, row.closedAt ?? 0);
    if ((at as number) < latest || row.closedAt !== null) throw notLive();
    if ((at as number) >= row.expiresAt) {
      let cleanup: unknown;
      try { cleanup = facts.store.expire({ ...row }, at as number); } catch (error) { throw databaseUnavailable(error) ? error : new OperationError("unauthenticated", "coordination_unavailable"); }
      if (cleanup !== undefined) {
        Promise.resolve(cleanup).catch(() => undefined);
        throw new OperationError("unauthenticated", "coordination_unavailable");
      }
      throw notLive();
    }
    const used: unknown = facts.store.use({ ...row }, at as number);
    if (typeof used === "object" && used !== null && typeof (used as { then?: unknown }).then === "function") {
      Promise.resolve(used).catch(() => undefined);
      throw new OperationError("internal", "coordination_write_not_synchronous");
    }
  };
  /** The lease handed to the transport with a presented context; owns `ticket` from here on. */
  const leaseOf = (ticket: CoordinationTicket, context: AuthenticationContext, kind: CoordinationKind, row: Readonly<CoordinationRow> | null,
    binding: string | null): CoordinationLease => {
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      try { ticket.release(); } catch {
        try { logs.controller("operations.coordination_release_failed", {}); } catch { /* Diagnostics never change the outcome. */ }
      }
    };
    const activity = async (signal?: AbortSignal): Promise<void> => {
      // Opening and closing are no qualifying use: nothing is read or written.
      if (kind !== "active") return;
      if (released) throw new OperationError("unauthenticated", "coordination_lease_released");
      try {
        await store.admission.run(() => recordActivity(context), signal === undefined ? {} : { signal });
      } catch (error) {
        throw activityFailure(error, signal);
      }
    };
    return Object.freeze({ sessionId: row ? row.id : null, generation: row ? row.generation : null, operatorBinding: binding, activity, release });
  };
  /**
   * The refusal of an MCP presentation that fails the coordination grammar
   * (D1c-2). The ordinary credential decides first, so a missing, malformed,
   * revoked or wrong bearer keeps its own authentication answer (HTTP 401)
   * and only an authenticated caller learns of the presentation. Inside one
   * core admission: the unbound preflight, the staged credentials, and the
   * credential-only listener boundary's mint and revalidation. The context
   * that boundary mints is discarded. Then always the presentation refusal:
   * no budget ticket, no coordination row read or written, no lease.
   */
  const refusedMcpPresentation = async (presented: PresentedCredentials, resolvedSession: VerifiedProviderSession | null,
    admissionOptions: DatabaseAdmissionOptions): Promise<MintResult> => {
    try {
      return await store.admission.run((): MintResult => {
        const failed = preflight("mcp", presented);
        if (failed) return failed;
        const credentials = stagedCredentials(presented, resolvedSession);
        if (!credentials) return refused("invalid_credential");
        boundaries.mcp!.mint(credentials).revalidate();
        return refused("invalid_coordination_presentation");
      }, admissionOptions);
    } catch (error) {
      return mintFailure(error, admissionOptions);
    }
  };
  /**
   * The credential-only check before a large request takes one of the shared
   * large slots (D3-2c), on the API, MCP and worker listeners. Synchronous: one
   * core admission now or `busy`/`admission_refused`, never queued, so a
   * reader's `onLargeBody` can ask it. Inside it, as `refusedMcpPresentation`:
   * the unbound preflight, the staged credentials and the credential-only
   * listener boundary's mint and revalidation; the context is discarded. No
   * coordination row, budget ticket, lease, activity, initialize decision,
   * reservation or effect. Typed refusals keep their public error.
   */
  const largeRequestCredentials = (listener: unknown, presented: PresentedCredentials, resolvedSession: VerifiedProviderSession | null): LargeRequestCheck => {
    if (listener !== "api" && listener !== "mcp" && listener !== "worker") return refused("large_request_listener_excluded") as LargeRequestCheck;
    let checked: { ran: true; value: LargeRequestCheck } | { ran: false };
    try {
      checked = store.admission.tryRun((): LargeRequestCheck => {
        const failed = preflight(listener, presented);
        if (failed) return failed as LargeRequestCheck;
        const credentials = stagedCredentials(presented, resolvedSession);
        if (!credentials) return refused("invalid_credential") as LargeRequestCheck;
        boundaries[listener]!.mint(credentials).revalidate();
        return LARGE_REQUEST_ADMITTED;
      });
    } catch (error) {
      return Object.freeze({ ok: false as const, error: publicError(error) });
    }
    if (!checked.ran) return Object.freeze({ ok: false as const, error: publicError(new OperationError("busy", "admission_refused")) });
    return checked.value;
  };
  /** Releases a ticket that no lease took over. Never throws. */
  const discard = (ticket: CoordinationTicket): void => {
    try { ticket.release(); } catch {
      try { logs.controller("operations.coordination_release_failed", {}); } catch { /* Diagnostics never change the outcome. */ }
    }
  };
  /**
   * A mint with a coordination presentation (D1c-2). One budget ticket per
   * request; one fresh boundary over the ticket's store port. Inside one core
   * admission: the same preflight as an unbound mint; on unix the exact
   * operator binding under the admitted policy (required for `active` and
   * `close`, refused on `open`), and no operator binding on any other
   * listener, all before the boundary may clean up a presented row; the
   * staged credentials; the boundary's mint; a revalidation with exactly the
   * presentation's purpose and its coordination facts; the ticket's pin of an
   * `active` row; and, for an MCP `open` alone, the ticket's initialize
   * decision of the authenticated owner. A refusal releases the ticket; a
   * success hands it to the lease until the transport releases it.
   */
  const mintPresented = async (listener: ServedListener, presented: PresentedCredentials, resolvedSession: VerifiedProviderSession | null,
    admissionOptions: DatabaseAdmissionOptions, presentation: CoordinationPresentation, supplied: unknown): Promise<MintResult> => {
    // A worker never carries a session; an offline context never reaches this method.
    if (listener === "worker") return refused("coordination_listener_excluded");
    // The boundary's own grammar, before anything is staged: a presentation it would refuse before `verify` leaves no handle.
    // MCP answers a coordination refusal as a JSON-RPC error over HTTP 200, so there the credential is checked first.
    const kind = presentationKind(presentation, presented);
    if (kind === undefined) {
      return listener === "mcp" ? refusedMcpPresentation(presented, resolvedSession, admissionOptions) : refused("invalid_coordination_presentation");
    }
    if (supplied !== undefined && (typeof supplied !== "string" || supplied.length === 0 || supplied.length > OPERATOR_BINDING_LIMIT)) {
      return refused("invalid_coordination_operator");
    }
    let ticket: CoordinationTicket;
    try {
      ticket = coordinationBudget().request();
    } catch {
      return refused("coordination_unavailable");
    }
    let outcome: MintResult | undefined;
    try {
      outcome = await store.admission.run((): MintResult => {
        const failed = preflight(listener, presented);
        if (failed) return failed;
        const port = ticket.store;
        let binding: string | null = null;
        if (listener === "unix") {
          try {
            binding = operatorBindingOf(port.policy(), mode);
          } catch (error) {
            if (databaseUnavailable(error)) throw error;
            return refused("coordination_unavailable");
          }
          if (kind === "open" ? supplied !== undefined : supplied !== binding) {
            return refused(kind === "open" ? "unexpected_coordination_operator" : "coordination_operator_mismatch");
          }
        } else if (supplied !== undefined) {
          return refused("unexpected_coordination_operator");
        }
        const credentials = stagedCredentials(presented, resolvedSession);
        if (!credentials) return refused("invalid_credential");
        const boundary = createListenerBoundary({ mode, listener, verifier, open: listenerOpen[listener]!, coordination: { store: port, now } });
        const context = boundary.mint(credentials, presentation);
        // Never context.revalidate(): an open or close context fits only its own purpose.
        const { authority } = currentAuthorityWithCredential(context, MINT_PURPOSE[kind]);
        const facts = coordinationFacts(authority);
        if (facts.kind !== kind) return refused("coordination_purpose_mismatch");
        const row = facts.row;
        if (kind !== "open" && row === null) return refused("coordination_session_changed");
        if (kind === "active") {
          const session = authority.coordinationSession;
          if (!session || session.id !== row!.id || session.generation !== row!.generation) return refused("coordination_session_changed");
          ticket.pin({ ...row! });
        }
        // A close of a still-open row keeps that row counted until the close's response settles; a retained receipt is already closed.
        if (kind === "close" && row!.closedAt === null) ticket.pin({ ...row! });
        if (listener === "mcp" && kind === "open") {
          const denial = initializeRefusal(ticket.initialize(accountOf(authority.actor)));
          if (denial) {
            return Object.freeze(denial.retryAfterSeconds === undefined ? { ok: false as const, error: publicError(denial.error) }
              : { ok: false as const, error: publicError(denial.error), retryAfterSeconds: denial.retryAfterSeconds });
          }
        }
        return Object.freeze({ ok: true as const, context, coordination: leaseOf(ticket, context, kind, row, binding) });
      }, admissionOptions);
    } catch (error) {
      outcome = mintFailure(error, admissionOptions);
    } finally {
      if (!outcome?.ok) discard(ticket);
    }
    return outcome ?? refused("coordination_unavailable");
  };
  return Object.freeze({ supported: true as const, runtime, runner, registry: registryView, boundaries,
    /** Controller maintenance/shutdown gate for every request's read-release.
     * Human contexts also enforce provider eligibility through revalidation.
     */
    eligible: controllerEligible,
    /** False includes contention. Call providerSessionEligibility to distinguish
     * busy from an evaluated refusal, including before the provider is ready.
     */
    providerSessionEligible,
    providerSessionEligibility,
    awaitProviderSessionEligibility,
    resolveSession,
    requestBudget: options.requestBudget,
    /**
     * A transport calls it once a mutation's value and its response have
     * settled, delivered or not. An accepted restore stops the controller, so
     * it starts only after its own answer. A refusal names no request and
     * starts nothing: a restore accepted behind one starts when its answer is
     * overdue.
     */
    settled(operationId: string, value: object): void {
      if (operationId === "backup.restore") options.backups?.launchRestore((value as { operationId: string }).operationId);
    },
    /**
     * See `largeRequestCredentials` above: `listener` is `api` or `mcp` (any
     * other is refused), `presented` the request's raw credentials, and
     * `resolvedSession` the provider's resolution of its cookie, trusted
     * server evidence staged for this check alone. Never rejects or throws.
     */
    largeRequestCredentials,
    /** Offline callers must mint through this composition, never call
     * mintOfflineContext themselves: controller eligibility and the synchronous owner lock
     * must hold at mint and every revalidation, inside core admission.
     */
    async mintOffline(lockHeld: () => boolean, admissionOptions: DatabaseAdmissionOptions): Promise<MintResult> {
      try {
        return await store.admission.run((): MintResult => {
          const context = mintOfflineContext({ mode, lockHeld: () => controllerEligible() && holds(lockHeld) });
          context.revalidate();
          return Object.freeze({ ok: true, context });
        }, admissionOptions);
      } catch (error) {
        return mintFailure(error, admissionOptions);
      }
    },
    /** Provider resolution was awaited outside admission. Preserve raw credential
     * multiplicity in presented, including a cookie whose resolution failed.
     * resolvedSession is trusted server evidence, never request JSON.
     *
     * Without `presentation` the mint is unchanged and carries no lease; an
     * operator binding without a presentation is refused. With one (D1c-2),
     * see `CoordinationLease`: the success carries `coordination`, and a
     * refused MCP initialize may carry bounded `retryAfterSeconds`. The unix
     * listener requires `operatorBinding` on `active` and `close`
     * presentations and refuses it on `open`; every other listener refuses it.
     */
    async mint(listener: ServedListener, presented: PresentedCredentials, resolvedSession: VerifiedProviderSession | null,
      admissionOptions: DatabaseAdmissionOptions, presentation?: CoordinationPresentation, operatorBinding?: string): Promise<MintResult> {
      if (presentation !== undefined) return mintPresented(listener, presented, resolvedSession, admissionOptions, presentation, operatorBinding);
      if (operatorBinding !== undefined) return refused("unexpected_coordination_operator");
      try {
        return await store.admission.run((): MintResult => {
          const failed = preflight(listener, presented);
          if (failed) return failed;
          const credentials = stagedCredentials(presented, resolvedSession);
          if (!credentials) return refused("invalid_credential");
          const context = boundaries[listener]!.mint(credentials);
          // Ordinary boundaries check open on revalidation, not on bearer mint.
          context.revalidate();
          return Object.freeze({ ok: true, context });
        }, admissionOptions);
      } catch (error) {
        return mintFailure(error, admissionOptions);
      }
    },
    /**
     * The legacy MCP transport's account in the shared coordination budget
     * (D1c-2): a synchronous forwarder to the budget's `legacy`, called inside
     * core admission. `accountId` is the owner whose allowance the session
     * uses; `principalId` is the verified machine principal whose credential
     * is checked for revocation (the account when omitted, `null` without a
     * machine credential). `onRevoked` runs when the budget finds that legacy
     * session's credential permanently revoked.
     */
    legacyCoordination(accountId: string | null, credentialId: string, onRevoked: () => void, principalId?: string | null) {
      return coordinationBudget().legacy(accountId, credentialId, onRevoked, principalId);
    },
    /**
     * The shared coordination budget's MCP observations (D1c-3) for the owner
     * diagnostics read, or `null` when they are unavailable. One fresh or
     * joined core admission, bounded by
     * {@link COORDINATION_DIAGNOSTICS_ADMISSION_MS}: `run` joins an admitted
     * caller and takes a fresh admission inside `idle`, so the read never
     * queues behind its own caller. Inside it: the controller gate
     * (maintenance and shutdown answer `null`), then the budget's synchronous
     * `diagnostics()`. The budget is taken here if no request took it yet, so
     * live rows stored before a restart are observed before the first mint.
     *
     * The read asks no revocation callback, charges no limiter, and writes,
     * expires or invalidates nothing; it adds no authority, route or
     * identifier. Never rejects: a refused or failed admission, a throw and a
     * malformed or asynchronous answer are `null`. The answer is the budget's
     * reading through {@link projectCoordinationDiagnostics}: a fresh plain
     * copy of the contract's fields, never the budget's own object.
     */
    async coordinationDiagnostics(): Promise<McpCoordinationDiagnostics | null> {
      try {
        return await store.admission.run((): McpCoordinationDiagnostics | null => {
          if (!controllerEligible()) return null;
          return projectCoordinationDiagnostics(coordinationBudget().diagnostics());
        }, { admissionTimeoutMs: COORDINATION_DIAGNOSTICS_ADMISSION_MS });
      } catch {
        try { logs.controller("operations.coordination_diagnostics_failed", {}); } catch { /* Diagnostics never change the outcome. */ }
        return null;
      }
    },
  });
}
