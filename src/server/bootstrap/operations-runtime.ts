import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseAdmissionOptions } from "../database-admission";
import type { SqliteStateStore } from "../sqlite-store";
import type { LogWriter } from "../log-writer";
import { AuthenticationProviderError, type VerifiedProviderSession } from "../modules/authentication";
import {
  AgentTokenVerifier, CoalescingWorktreeDiscovery, CompositeCredentialVerifier, createAccountOperations, createAccountProviderOperations, createAccountTokenOperations,
  createKnowledgeWrites, createListenerBoundary, createProjectReads, createRoleOperations, InstallationVerifier,
  OperationError, OperationRegistry, OperationRunner, ProviderSessionVerifier, sessionDescribe,
  sqliteGrants, SqliteResourceResolver, admissionFailureOf, classify, mintOfflineContext, publicError, resolveAcceptance,
  type AccountProviderPort, type AuthenticationContext, type ListenerBoundary, type OperationRuntime, type PresentedCredentials,
  type ProviderDecisionPhase, type RegistrationPlacementReader, type WorktreeGit,
} from "../modules/operations";
import { authenticationModes, type AuthenticationMode, type ListenerKind, type PublicOperationError } from "../../shared/contracts/operations";
import { CONTROLLER_OPERATION_SESSION_POLICY, ControllerOperationSessionResolutionError, type ControllerOperationSessionAuthority, type ProviderSessionEligibility, type createControllerOperationEligibility } from "./authentication-provider-lifetime";
import type { AuthenticationRequestBudget } from "./authentication-request-budget";
import type { OperationRetention } from "./operation-retention";

type ServedListener = Exclude<ListenerKind, "offline">;
type MintResult = { readonly ok: true; readonly context: AuthenticationContext } | { readonly ok: false; readonly error: PublicOperationError };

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
   */
  projectReads: { placement: RegistrationPlacementReader; git: WorktreeGit };
  /**
   * The controller's idempotency store and fingerprint key, from
   * `initializeOperationRetention` (once per database-owner lifetime, before
   * this composition). Absent or null (offline callers, or retention
   * unavailable): a keyed request is `unavailable`/`idempotency_unavailable`.
   * Only the runner receives them; the returned `runtime` carries neither.
   */
  retention?: OperationRetention | null;
  /**
   * The controller's scoped Knowledge change publisher, called after a fresh
   * `knowledge.create_thread`. Absent (offline callers): nothing is published.
   * Bootstrap adapts it into the operation's total port: a throw or a returned
   * promise stays inside the adapter, so a missed refresh never turns a durable
   * thread into an unknown record.
   */
  knowledge?: { changed(projectId: string): unknown };
  /**
   * The provider port of `account.enroll` and `account.recover` (D3-1d):
   * `accountProviderPort()` of the provider administration on this store
   * (the controller's lifetime online, the offline administration under the
   * held lock). Absent or null: both operations stay registered and answer
   * `unavailable`/`provider_unavailable` before anything else.
   */
  accountProvider?: AccountProviderPort | null;
}

function holds(call: () => unknown): boolean {
  try {
    const value = call();
    if (value === true) return true;
    // Do not leave a rejected promise unhandled when a synchronous port errs.
    Promise.resolve(value).catch(() => undefined);
  } catch { /* closed */ }
  return false;
}
const refused = (reason: string): MintResult => Object.freeze({ ok: false, error: publicError(new OperationError("unauthenticated", reason)) });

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
  /** False includes contention; use providerSessionEligibility to distinguish it. */
  const providerSessionEligible = () => providerSessionEligibility() === "eligible";
  const resolveSession: ControllerOperationSessionAuthority["resolveRequest"] = (headers, requestOptions) => {
    const resolutionFailure = (error: unknown) => {
      if (error instanceof ControllerOperationSessionResolutionError) {
        return error.code === "cancelled" ? new OperationError("unavailable", "request_cancelled", { retry: "retry" })
          : new OperationError("busy", "admission_refused");
      }
      if (error instanceof AuthenticationProviderError) {
        // The provider reports an abort seen after its borrow was admitted with its own error.
        if (error.code === "cancelled") return new OperationError("unavailable", "request_cancelled", { retry: "retry" });
        // Resolution answers "no session" with null. Every other provider error
        // (failed plugin, unavailable, disposed) is the server's state, not a controller bug.
        return new OperationError("unavailable", "provider_session_unavailable", { retry: "retry" });
      }
      if (!admissionFailureOf(error)) return error;
      return requestOptions?.signal?.aborted ? new OperationError("unavailable", "request_cancelled", { retry: "retry" })
        : classify(error, null);
    };
    try {
      if (requestOptions?.signal?.aborted) throw new OperationError("unavailable", "request_cancelled", { retry: "retry" });
      const checked = providerSessionEligibility();
      if (checked === "busy") throw new OperationError("busy", "admission_refused");
      if (checked === "ineligible") return { result: Promise.resolve(null), settled: Promise.resolve() };
      const resolution = provider!.resolveRequest(headers, requestOptions);
      const result = resolution.result.catch(error => { throw resolutionFailure(error); });
      result.catch(() => undefined);
      return { result, settled: resolution.settled };
    } catch (error) {
      const result = Promise.reject(resolutionFailure(error));
      result.catch(() => undefined);
      return { result, settled: Promise.resolve() };
    }
  };
  // In particular, legacy boot must not construct a boundary or verifier.
  if (!supported) {
    return Object.freeze({ supported: false as const, eligible: () => false, providerSessionEligible, providerSessionEligibility, resolveSession, requestBudget: options.requestBudget,
      mint: async (): Promise<MintResult> => refused("unknown_mode"),
      mintOffline: async (): Promise<MintResult> => refused("unknown_mode") });
  }
  const mode = activeMode as AuthenticationMode;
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
  const runtime: OperationRuntime = Object.freeze({
    admission: store.admission,
    resolver: new SqliteResourceResolver(store.projectDirectoryReader()),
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
  const projectReads = createProjectReads({
    catalog: store.projectCatalogReader(),
    placement: options.projectReads.placement,
    discovery: new CoalescingWorktreeDiscovery(options.projectReads.git),
  });
  registry.register(projectReads.list);
  registry.register(projectReads.status);
  registry.register(projectReads.worktrees);
  // The first retained mutation (D2b-2) over the store's own thread writer. It
  // shares no code or idempotency table with the legacy Knowledge write.
  const publish = options.knowledge?.changed;
  const knowledgeWrites = createKnowledgeWrites({
    writer: store.knowledgeThreadWriter(),
    changed(projectId) {
      if (typeof publish !== "function") return;
      try {
        const returned: unknown = Reflect.apply(publish, options.knowledge, [projectId]);
        // Do not leave a rejected promise unhandled; the refresh is best effort.
        if (typeof returned === "object" && returned !== null && typeof (returned as { then?: unknown }).then === "function") Promise.resolve(returned).catch(() => undefined);
      } catch {
        try { logs.controller("operations.knowledge_notification_failed", { operationId: "knowledge.create_thread" }); } catch { /* Diagnostics never change the outcome. */ }
      }
    },
    id: randomUUID,
  });
  registry.register(knowledgeWrites.createThread);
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
  const verifier = new CompositeCredentialVerifier({
    installation: new InstallationVerifier({ mode, reader: store }),
    agent: new AgentTokenVerifier({ reader: store.machineCredentialReader(), now }),
    providerSession: sessions,
  });
  const boundaries: Partial<Record<ServedListener, ListenerBoundary>> = {};
  for (const listener of ["api", "mcp", "worker", "unix"] as const) {
    const open = options.listeners[listener];
    if (open) boundaries[listener] = createListenerBoundary({ mode, listener, verifier, open: () => controllerEligible() && holds(open) });
  }
  Object.freeze(boundaries);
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
    resolveSession,
    requestBudget: options.requestBudget,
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
     */
    async mint(listener: ServedListener, presented: PresentedCredentials, resolvedSession: VerifiedProviderSession | null,
      admissionOptions: DatabaseAdmissionOptions): Promise<MintResult> {
      try {
        return await store.admission.run((): MintResult => {
          if (!controllerEligible()) return refused("listener_closed");
          const boundary = boundaries[listener];
          if (!boundary) return refused("listener_closed");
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
          let credentials = presented;
          if (presented.providerSession && sessions && resolvedSession) {
            const handle = sessions.stage(resolvedSession);
            if (!handle) return refused("invalid_credential");
            credentials = { ...presented, providerSession: { secret: handle } };
          } else if (presented.providerSession) {
            // A wire string is never accepted as a staged provider handle.
            credentials = { ...presented, providerSession: { secret: "" } };
          }
          const context = boundary.mint(credentials);
          // Ordinary boundaries check open on revalidation, not on bearer mint.
          context.revalidate();
          return Object.freeze({ ok: true, context });
        }, admissionOptions);
      } catch (error) {
        return mintFailure(error, admissionOptions);
      }
    },
  });
}
