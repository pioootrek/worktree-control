import { join } from "node:path";
import { AuthenticationRequestBudget } from "./authentication-request-budget";
import { FileProviderConfiguration, validateProviderEntry } from "../authentication-provider-configuration";
import {
  ProviderAdminApplication, ProviderAdminError, AuthenticationProviderError, loadAuthenticationProvider,
  type AuthenticationProviderRuntime, type AuthenticationProviderStorage, type AuthenticationService,
  type ProviderConfiguration, type ProviderMaintenanceState, type ProviderInvalidation,
} from "../modules/authentication";
import { AuthenticationHttp } from "../transports/authentication-http";
import type { SqliteStateStore } from "../sqlite-store";
import { databaseAdmissionFailure, databaseFailure, databaseUnavailable } from "../database-admission";
import { admissionFailureOf, assertAccountProviderTarget, OperationError, type AccountProviderHooks, type AccountProviderPort } from "../modules/operations";
import type { LocalAdministrationHooks } from "../modules/authentication";
import type { AccountEnrollInput, AccountRecoverInput } from "../../shared/contracts/operations";

/** Engineering capacity bounds for this controller composition, independent of proof fixtures.
 * They bound work/storage; they neither select account mode nor prescribe account protection.
 */
export const CONTROLLER_AUTHENTICATION_POLICY = Object.freeze({
  unreleasedSessions: 64, sessionRows: 4096, sessionReconcileBatch: 32,
  maxInFlight: 16,
  limits: Object.freeze({ passwordBodyBytes: 8192, webAuthnBodyBytes: 65_536,
    cookieBytes: 8192, bodyTimeoutMs: 10_000,
    json: Object.freeze({ maxDepth: 8, maxFields: 128 }), reservedCompletionSlots: 4 }),
});

/** Stage and mint happen in one synchronous admission. Sixteen handles match
 * maxInFlight; five seconds bounds an abandoned handoff without a timer.
 */
export const CONTROLLER_OPERATION_SESSION_POLICY = Object.freeze({ stagedCapacity: 16, stagedTtlMs: 5_000 });

/** Only a synchronous boolean is evidence. Absorb misplaced promises. */
function synchronousBoolean(value: unknown): boolean | null {
  if (value === true || value === false) return value;
  try { Promise.resolve(value).catch(() => undefined); } catch { /* refused */ }
  return null;
}

/** Shared with the legacy throwing guard. No I/O beyond the supplied reads. */
export function createControllerOperationEligibility(input: {
  maintenance(): boolean;
  stopping(): boolean;
  configurationRestartRequired(): boolean;
  runtime(): Pick<AuthenticationProviderRuntime, "isSessionAuthorityEligible"> | undefined;
}) {
  const controllerOpen = () => synchronousBoolean(input.stopping()) === false && synchronousBoolean(input.maintenance()) === false;
  const controllerEligible = () => {
    try { return controllerOpen(); } catch { return false; }
  };
  const guard = () => {
    if (!controllerOpen()) throw new AuthenticationProviderError("maintenance", "Controller provider administration is in maintenance.");
    if (synchronousBoolean(input.configurationRestartRequired()) !== false) throw new AuthenticationProviderError("provider_configuration_restart_required", "Provider configuration requires a new owner boot.");
  };
  const providerSessionEligible = () => {
    try {
      guard();
      const runtime = input.runtime();
      if (runtime && typeof (runtime as { then?: unknown }).then === "function") {
        Promise.resolve(runtime).catch(() => undefined); return false;
      }
      return synchronousBoolean(runtime?.isSessionAuthorityEligible()) === true;
    } catch (error) {
      // A database that cannot answer refuses nobody's session: the caller reports the database.
      if (databaseUnavailable(error)) throw error;
      return false;
    }
  };
  return Object.freeze({ controllerEligible, providerSessionEligible, guard });
}

/**
 * Whether the caller's abort may be the answer to a failure of the database, as `request_cancelled` with a retry.
 * It may for every refusal of the connection gate, as in the runner, and for a storage fault that passes. It may not
 * for a fault that lasts or whose work committed or may have: an abort that happens to coincide proves neither away,
 * and a repeat could apply the change twice. Any other error is false. Never throws.
 */
export function abortExplains(error: unknown, signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && (admissionFailureOf(error) !== null || databaseFailure(error)?.retryable === true);
}

/** The error's own `committed` fact; `null` if it is absent, malformed, inherited or behind an accessor, which is never run. */
function committedFact(error: Error): boolean | null {
  try {
    const value: unknown = Object.getOwnPropertyDescriptor(error, "committed")?.value;
    return typeof value === "boolean" ? value : null;
  } catch { return null; }
}

/**
 * The safe public refusal of one account provider failure (D3-1d). An
 * `OperationError` is returned unchanged: a hook's refusal, the preflight's
 * target refusal or the runner's own decision. Provider and administration
 * errors become fixed categories and reasons, without their text, cause or
 * any provider state. Connection-gate failures stay as they are, so the
 * runner classifies contention as such, except after the caller's signal
 * aborted (`request_cancelled`). A storage fault stays as it is too, and an
 * abort replaces it only as `abortExplains` allows. Anything else is
 * `internal`/`provider_failed`.
 * Past the declared commit point the runner reports every failure as an
 * unknown outcome; the reason is kept.
 */
export function accountProviderFailure(error: unknown, signal?: AbortSignal): unknown {
  if (error instanceof OperationError) return error;
  const cancelled = () => new OperationError("unavailable", "request_cancelled", { retry: "retry" });
  const providerUnavailable = () => new OperationError("unavailable", "provider_unavailable");
  // The security fence's refusal is a provider error by type, but it is the database's state.
  // Only a proven commit leaves this branch: an unknown one stays the database's, which offers no retry.
  if (databaseUnavailable(error) && committedFact(error as Error) !== true) return abortExplains(error, signal) ? cancelled() : error;
  if (error instanceof AuthenticationProviderError) {
    // The constructor always sets the fact, so one that cannot be read is no proof that nothing committed.
    if (committedFact(error) !== false) return new OperationError("internal", "provider_outcome_unconfirmed");
    switch (error.code) {
      case "subject_conflict": case "email_in_use": case "not_linked": return new OperationError("conflict", error.code);
      // The preflight saw an active human. Now it is no active human: disabled in between.
      case "principal_unavailable": return new OperationError("conflict", "account_disabled");
      case "recovery_unavailable": return new OperationError("unavailable", "recovery_unavailable");
      case "provider_unavailable": case "provider_disposed": case "maintenance": case "provider_configuration_restart_required": return providerUnavailable();
      case "cancelled": return cancelled();
      case "outcome_unconfirmed": case "outcome_committed": return new OperationError("internal", "provider_outcome_unconfirmed");
      default: return new OperationError("internal", "provider_failed");
    }
  }
  if (error instanceof ProviderAdminError) {
    switch (error.code) {
      case "maintenance": case "provider_configuration_restart_required": case "configuration_missing": case "configuration_invalid":
      case "database_unavailable": case "provider_unavailable": return providerUnavailable();
      default: return new OperationError("internal", "provider_failed");
    }
  }
  if (admissionFailureOf(error)) return abortExplains(error, signal) ? cancelled() : error;
  return new OperationError("internal", "provider_failed");
}

/** Deployment resource/guess bounds; enabling a ceremony does not select it for an account. */
const FACTOR_LIMITS = Object.freeze({
  totp: { attempts: 5, windowMs: 60_000 }, passkey: { attempts: 10, windowMs: 60_000 },
  ticketMs: 15_000, stagingMs: 600_000, capacity: 4096, pruneBatch: 32,
  issuance: { perPeer: { attempts: 20, windowMs: 60_000 }, global: { attempts: 120, windowMs: 60_000 },
    peers: 128, nativeChallenges: 4096, reservedContexts: 64 },
  webauthn: { credentialIdBytes: 2048, clientDataBytes: 2048, attestationBytes: 16_384, authenticatorDataBytes: 8192,
    publicKeyBytes: 2048, signatureBytes: 2048, userHandleBytes: 64, challengeBytes: 64, transports: 8, credentials: 16, responseBytes: 65_536 },
});

export interface ControllerAuthenticationOptions {
  store: SqliteStateStore; dataDirectory: string; authentication: AuthenticationService;
  actor: "local-cli" | "local-admin"; maintenance?(): boolean;
  /** Trusted composition/test seams. These never cross the protected command parser. */
  loadProvider?: typeof loadAuthenticationProvider;
  onInvalidation?: (event: ProviderInvalidation) => void;
  configurationEvent?: () => void;
  drainTimeoutMs?: number;
  /** Finite fixtures may own/release their handle after observing terminal failure. */
  holdLifetime?: () => () => void;
}

/** Busy means the policy could not run, not that it evaluated to false. */
export type ProviderSessionEligibility = "eligible" | "ineligible" | "busy";

/** The entry check could not obtain admission in its bounded wait, or the request was cancelled before it. No credential verdict. */
export class ControllerOperationSessionResolutionError extends Error {
  constructor(readonly code: "busy" | "cancelled") {
    super(code === "busy" ? "Session eligibility could not obtain admission." : "Session resolution was cancelled before admission.");
    this.name = "ControllerOperationSessionResolutionError";
  }
}

/** Stable, administration-owned ports. No provider load or boot-time snapshot. */
export interface ControllerOperationSessionAuthority {
  readonly providerId: "better-auth";
  readonly reader: Pick<AuthenticationProviderStorage, "currentSession">;
  /** Evaluate inside core admission; no second admission attempt. */
  isSessionAuthorityEligible(): boolean;
  /** Only an evaluated eligibility refusal returns null. The entry check runs
   * at once when admission is free and otherwise waits for it in the gate's
   * bounded queue: requests of one browser arrive together, and each one's
   * provider work holds the gate for a moment. An entry check that
   * could not run, or a request cancelled before it, rejects result with
   * ControllerOperationSessionResolutionError. Connection errors from provider
   * work and from the queued delivery check reject unchanged: the operations
   * composition classifies them, so a provider fault never reads as contention.
   */
  resolveRequest: AuthenticationProviderRuntime["resolveRequest"];
}

interface BrowserAuthenticationInput {
  origin: string;
  /** Temporary Unix fixtures only. A real listener derives its peer from the socket. */
  trustedFixturePeer?: string;
}

/** One provider lifetime and current-session authority on the existing controller store. */
export function createControllerAuthentication(d: ControllerAuthenticationOptions) {
  let stopping = false, state: ProviderMaintenanceState = "not_loaded";
  let pinned: ProviderConfiguration | undefined, loaded: Promise<AuthenticationProviderRuntime> | undefined;
  let runtime: AuthenticationProviderRuntime | undefined, failure: unknown, disposal: Promise<void> | undefined;
  let releaseLifetime: (() => void) | undefined;
  let browser: { adapter: AuthenticationHttp; binding: Readonly<BrowserAuthenticationInput> } | undefined;
  const retainLifetime = () => {
    releaseLifetime ??= d.holdLifetime?.() ?? (() => {
      const lifetime = setInterval(() => { void runtime; void failure; }, 60_000);
      return () => clearInterval(lifetime);
    })();
  };
  const accepted = new Set<Promise<unknown>>(), storage = d.store.authenticationProviderStorage();
  const configuration = new FileProviderConfiguration(join(d.dataDirectory, "authentication-provider.json"),
    () => d.store.listProjects().map(project => project.repositoryPath), d.configurationEvent);
  const changed = (current: ProviderConfiguration | null) => pinned !== undefined &&
    (!current || current.entry !== pinned.entry || current.baseURL !== pinned.baseURL || current.secret !== pinned.secret);
  const maintenance = () => stopping || Boolean(d.maintenance?.());
  const eligibility = createControllerOperationEligibility({
    maintenance: () => d.maintenance?.() ?? false, stopping: () => stopping,
    configurationRestartRequired: () => changed(configuration.read()),
    runtime: () => state === "ready" ? runtime : undefined,
  });
  const guard = eligibility.guard;
  // File configuration validates its path against registered repository roots.
  // Its reads therefore need core admission even before provider work starts.
  const providerSessionEligibility = (): ProviderSessionEligibility => {
    const checked = d.store.admission.tryRun(eligibility.providerSessionEligible);
    return !checked.ran ? "busy" : checked.value ? "eligible" : "ineligible";
  };
  const requestBudget = new AuthenticationRequestBudget(CONTROLLER_AUTHENTICATION_POLICY.maxInFlight,
    CONTROLLER_AUTHENTICATION_POLICY.limits.reservedCompletionSlots);
  const operationSessions: ControllerOperationSessionAuthority = Object.freeze({
    providerId: "better-auth",
    reader: Object.freeze({ currentSession: (providerId: string, sessionId: string) => storage.currentSession(providerId, sessionId) }),
    isSessionAuthorityEligible: eligibility.providerSessionEligible,
    resolveRequest(headers: Headers, options: { signal?: AbortSignal } = {}) {
      const refused = () => ({ result: Promise.resolve(null), settled: Promise.resolve() });
      const failed = (error: unknown) => {
        const result = Promise.reject(error);
        result.catch(() => undefined);
        return { result, settled: Promise.resolve() };
      };
      if (options.signal?.aborted) return failed(new ControllerOperationSessionResolutionError("cancelled"));
      /** The provider's work of one request whose entry check answered eligible. */
      const resolve = (): ReturnType<ControllerOperationSessionAuthority["resolveRequest"]> => {
        const current = runtime!;
        try {
          const resolution = current.resolveRequest(headers, options);
          // Own real work even when its public result is cancelled or refused.
          track(resolution.settled);
          const result = resolution.result.then(value => d.store.admission.run(
            () => eligibility.providerSessionEligible() && runtime === current ? value : null, { signal: options.signal },
          ));
          result.catch(() => undefined);
          // Delivery now includes a queued eligibility check. Retain it as well
          // as provider work until it has actually ended, including cancellation.
          const delivery = track(result.then(() => undefined, () => undefined));
          const settled = Promise.all([resolution.settled, delivery]).then(() => undefined);
          settled.catch(() => undefined);
          return { result, settled };
        } catch (error) { return databaseFailure(error) ? failed(error) : refused(); }
      };
      let checked: ProviderSessionEligibility;
      try { checked = providerSessionEligibility(); } catch (error) { return failed(error); }
      if (checked !== "busy") return checked === "eligible" ? resolve() : refused();
      const entered = d.store.admission.run(eligibility.providerSessionEligible, { signal: options.signal }).then(
        eligible => eligible ? resolve() : refused(),
        (error: unknown) => failed(databaseAdmissionFailure(error)
          ? new ControllerOperationSessionResolutionError(options.signal?.aborted ? "cancelled" : "busy") : error),
      );
      const result = entered.then(resolution => resolution.result);
      result.catch(() => undefined);
      // The wait counts as this request's work, so shutdown joins it and whatever it started.
      const settled = track(entered.then(resolution => resolution.settled));
      settled.catch(() => undefined);
      return { result, settled };
    },
  });
  // Reuse the ONE existing connection gate. New work checks the current config in its actual borrow.
  // Reserved work is runtime-owned cleanup of exact sessions minted here, never new authentication.
  // It must still be able to settle after maintenance/configuration changes fence new work.
  const guardedStorage: AuthenticationProviderStorage = { ...storage,
    borrow: (operation, options) => storage.borrow(() => {
      if (!options?.reserved) storage.runControllerOperation(guard);
      return operation();
    }, options),
  };
  const track = <T>(pending: Promise<T>): Promise<T> => {
    accepted.add(pending);
    const forget = () => { accepted.delete(pending); };
    pending.then(forget, forget);
    return pending;
  };
  const providerRuntime = {
    factorResetSupport: (): "not_loaded" | "supported" | "unsupported" => runtime ? (runtime.supportsLocalFactorReset ? "supported" : "unsupported") : "not_loaded",
    state: (): ProviderMaintenanceState => state === "ready" && !storage.available() ? "failed" : state,
    configurationRestartRequired: changed,
    get(current: ProviderConfiguration) {
      if (maintenance()) return Promise.reject(new ProviderAdminError("maintenance"));
      if (changed(current)) return Promise.reject(new ProviderAdminError("provider_configuration_restart_required"));
      if (!storage.available()) { state = "failed"; return Promise.reject(new ProviderAdminError("database_unavailable")); }
      if (!loaded) {
        pinned = Object.freeze({ ...current }); state = "loading";
        // Promise publication precedes import/create, including synchronous loader failures.
        retainLifetime();
        loaded = Promise.resolve().then(async () => {
          // The store checks the external checkpoint before boot recovery. A restored
          // store requires its protected quarantine receipt before this lifetime exists.
          await d.store.recoverIssuedSessions(CONTROLLER_AUTHENTICATION_POLICY);
          await d.store.admission.run(guard);
          validateProviderEntry(current.entry);
          return (d.loadProvider ?? loadAuthenticationProvider)({ entry: current.entry, providerId: "better-auth", storage: guardedStorage,
            unreleasedSessions: CONTROLLER_AUTHENTICATION_POLICY.unreleasedSessions,
            sessionRows: CONTROLLER_AUTHENTICATION_POLICY.sessionRows,
            sessionReconcileBatch: CONTROLLER_AUTHENTICATION_POLICY.sessionReconcileBatch,
            options: { baseURL: current.baseURL, secret: current.secret, clientIpHeader: "x-worktree-control-client-ip",
              factors: { rpId: new URL(current.baseURL).hostname, rpName: "Worktree Control", limits: FACTOR_LIMITS } },
            // Maintenance fences transaction entry. Once writing, shutdown drains
            // accepted recovery; changed configuration still fences its commit.
            assertAvailable: phase => {
              if (phase !== "commit") return guard();
              if (changed(configuration.read())) throw new AuthenticationProviderError("provider_configuration_restart_required", "Provider configuration requires a new owner boot.");
            }, onInvalidation: d.onInvalidation });
        }).then(value => { runtime = value; if (!stopping) state = "ready"; return value; }, error => {
          failure = error;
          if (!stopping) state = error instanceof AuthenticationProviderError && error.code === "disposal_unconfirmed" ? "disposal_unconfirmed" : "failed";
          throw error;
        });
      }
      return loaded;
    },
  };

  /**
   * Readiness of the provider itself: the protected configuration this boot
   * pinned, the loaded production runtime and its storage, under the guard
   * (maintenance, stopping, changed configuration). It does not depend on
   * any account, enrollment or grant: an installation may enter better-auth
   * with zero accounts, and its operator creates the first human through
   * account.create. Nothing here grants, enrolls or signs anyone up.
   */
  const assertAccountReady = () => {
    guard();
    const current = configuration.read();
    if (!current || changed(current) || !storage.available() || state !== "ready" || !runtime?.supportsProductionAccounts) {
      throw new AuthenticationProviderError("provider_unavailable", "Account authentication is unavailable.");
    }
  };
  const prepareAccountMode = async () => {
    const current = await d.store.admission.run(() => {
      guard(); const value = configuration.read();
      if (!value) throw new ProviderAdminError("configuration_missing");
      return value;
    });
    await providerRuntime.get(current);
    await d.store.admission.run(assertAccountReady);
  };
  d.authentication.bindAccountMode({ prepare: () => track(d.store.admission.idle(prepareAccountMode)), assertReady: assertAccountReady });

  /**
   * Account enrollment and recovery (D3-1d) over the SAME provider lifetime
   * that `providerRuntime.get` owns: one pinned configuration, one load, the
   * guarded borrow and the drain of `dispose`. Each call, outside any
   * inherited core operation:
   *
   * 1. one admitted preflight under the caller's signal: the guard
   *    (maintenance, stopping), the protected configuration and its pin, then
   *    the trusted author and the target (`assertAccountProviderTarget`,
   *    identical to the operation's hooks). Nothing is loaded or hashed for a
   *    refused request;
   * 2. the provider through `providerRuntime.get` of that configuration;
   * 3. the hooked runtime change: actor = the trusted author's principal ID,
   *    the author's authentication method, the change's revision, the
   *    caller's signal and the operation's synchronous `commit` and `recheck`,
   *    which the runtime calls inside its borrow (no admission there). The
   *    guarded borrow re-applies the guard, and the runtime's own
   *    `assertAvailable` checks maintenance and configuration at each step.
   *
   * The work is tracked, so `dispose` waits for it. Failures leave through
   * `accountProviderFailure`: never the provider's text or state.
   */
  // Taken on the first request's preflight, never at composition.
  let accountStore: ReturnType<SqliteStateStore["accountAdministration"]> | undefined;
  const administerAccount = (target: string, hooks: AccountProviderHooks,
    change: (runtime: AuthenticationProviderRuntime, local: LocalAdministrationHooks, actor: string) => Promise<unknown>): Promise<void> => {
    // Captured once: a later change of the hooks object changes nothing here.
    const author = hooks?.author, signal = hooks?.signal;
    const principalId = author?.principalId, authenticationMethod = author?.authenticationMethod, revision = hooks?.revision;
    const commit = hooks?.commit, recheck = hooks?.recheck;
    if (typeof principalId !== "string" || typeof authenticationMethod !== "string" || typeof revision !== "string"
      || typeof commit !== "function" || typeof recheck !== "function" || (signal !== undefined && !(signal instanceof AbortSignal))) {
      return Promise.reject(new OperationError("internal", "invalid_provider_hooks"));
    }
    const trusted = Object.freeze({ principalId, authenticationMethod });
    if (maintenance()) return Promise.reject(accountProviderFailure(new ProviderAdminError("maintenance"), signal));
    retainLifetime();
    const pending = d.store.admission.outside(() => track(Promise.resolve().then(async () => {
      if (signal?.aborted) throw new OperationError("unavailable", "request_cancelled", { retry: "retry" });
      const material = await d.store.admission.run(() => {
        guard();
        const current = configuration.read();
        if (!current) throw new ProviderAdminError("configuration_missing");
        if (changed(current)) throw new ProviderAdminError("provider_configuration_restart_required");
        accountStore ??= d.store.accountAdministration();
        assertAccountProviderTarget(accountStore, target, trusted);
        return current;
      }, signal ? { signal } : {});
      const current = await providerRuntime.get(material);
      if (signal?.aborted) throw new OperationError("unavailable", "request_cancelled", { retry: "retry" });
      const local: LocalAdministrationHooks = Object.freeze({
        commit: (): void => { Reflect.apply(commit, hooks, []); },
        recheck: (): void => { Reflect.apply(recheck, hooks, []); },
        revision, authenticationMethod, ...(signal ? { signal } : {}),
      });
      await change(current, local, principalId);
    })));
    return pending.then(() => undefined, (error: unknown) => { throw accountProviderFailure(error, signal); });
  };
  const accountProvider: AccountProviderPort = Object.freeze({
    enroll: (input: AccountEnrollInput, hooks: AccountProviderHooks) => administerAccount(input.accountId, hooks, (current, local, actor) =>
      current.provisionLocal({ principalId: input.accountId, email: input.email, name: input.name, password: input.password, actor }, local)),
    recover: (input: AccountRecoverInput, hooks: AccountProviderHooks) => administerAccount(input.accountId, hooks, (current, local, actor) =>
      current.recoverLocal({ principalId: input.accountId, newPassword: input.newPassword, actor,
        ...(input.factors ? { factors: input.factors } : {}) }, local)),
  });

  const application = new ProviderAdminApplication({
    admission: d.store.admission, authentication: d.authentication, configuration, maintenance, actor: d.actor,
    identity: {
      principal: id => {
        const principal = d.store.getPrincipal(id);
        if (!principal) return null;
        const subjects = storage.subjects("better-auth");
        return { ...principal, enrollment: subjects.findByPrincipal(id) ? "active" : subjects.hasSubjectHistory(id) ? "revoked" : "absent" };
      },
      hasProviderData: () => d.store.hasAuthenticationProviderData(),
    },
    runtime: providerRuntime,
    productionAccountModeAvailable: () => { try { assertAccountReady(); return true; } catch { return false; } },
  });
  return {
    /** The same facade before, during and after the one permitted provider load. */
    operationSessionAuthority: () => operationSessions,
    /** The stable account provider port of `account.enroll` and `account.recover` (D3-1d), on this lifetime. */
    accountProviderPort: (): AccountProviderPort => accountProvider,
    requestBudget,
    /** Fence new shared cookie work before listener drain. */
    stop: () => { stopping = true; requestBudget.stop(); },
    controllerEligible: eligibility.controllerEligible,
    /** Admitted verifier policy. Transports use the three-valued check below. */
    providerSessionEligible: eligibility.providerSessionEligible,
    providerSessionEligibility,
    /** Server-owned adapter for converted browser workflows.
     * Uses this exact runtime; an HTTPS deployment origin must match pinned config.
     * The caller owns listener drain before dispose(), as in createControllerShutdown.
     */
    prepareBrowserAuthentication(input: BrowserAuthenticationInput): Promise<AuthenticationHttp> {
      const binding = Object.freeze({ ...input });
      if (maintenance()) return Promise.reject(new ProviderAdminError("maintenance"));
      retainLifetime();
      return track(Promise.resolve().then(async () => {
        const current = await d.store.admission.run(() => {
          guard();
          const value = configuration.read();
          if (!value) throw new ProviderAdminError("configuration_missing");
          if (new URL(value.baseURL).origin !== binding.origin) throw new ProviderAdminError("configuration_invalid");
          return value;
        });
        const value = await providerRuntime.get(current);
        await d.store.admission.run(guard);
        if (value.disposed || !value.issuanceBounded) throw new AuthenticationProviderError("provider_unavailable", "Authentication provider is unavailable.");
        if (browser) {
          if (browser.binding.origin !== binding.origin
            || browser.binding.trustedFixturePeer !== binding.trustedFixturePeer) throw new ProviderAdminError("configuration_invalid");
          return browser.adapter;
        }
        const adapter = new AuthenticationHttp({ origin: binding.origin, runtime: value, admission: d.store.admission,
          maintenance, assertAvailable: guard,
          trustedFixturePeer: binding.trustedFixturePeer,
          budget: requestBudget, maxInFlight: CONTROLLER_AUTHENTICATION_POLICY.maxInFlight, limits: CONTROLLER_AUTHENTICATION_POLICY.limits,
          status: () => ({ mode: d.authentication.mode(), loginAvailable: !value.disposed }),
        });
        browser = { adapter, binding };
        return adapter;
      }));
    },
    execute(body: unknown): Promise<unknown> {
      if (maintenance()) return Promise.reject(new ProviderAdminError("maintenance"));
      retainLifetime();
      return track(application.execute(body));
    },
    dispose(): Promise<void> {
      if (disposal) return disposal;
      retainLifetime();
      stopping = true; requestBudget.stop(); state = "disposing";
      disposal = Promise.resolve().then(async () => {
        await Promise.allSettled([...accepted]);
        await loaded?.catch(() => undefined);
        if (failure instanceof AuthenticationProviderError && failure.code === "disposal_unconfirmed") throw failure;
        if (runtime) await runtime.dispose({ timeoutMs: d.drainTimeoutMs });
        else if (!await storage.drain(d.drainTimeoutMs ?? 10_000)) throw new ProviderAdminError("disposal_unconfirmed", undefined, false);
        releaseLifetime?.(); releaseLifetime = undefined;
      }).catch(error => { failure = error; state = "disposal_unconfirmed"; throw new ProviderAdminError("disposal_unconfirmed", undefined, false); });
      return disposal;
    },
  };
}
