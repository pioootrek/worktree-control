import { createControllerOperationEligibility, type ControllerOperationSessionAuthority } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import type { createControllerAuthentication } from "@/server/bootstrap/authentication";
import { buildOperationsRuntime, type OperationsRuntimeOptions } from "@/server/bootstrap/operations-runtime";
import type { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { AuthenticationProviderError, type AuthenticationProviderRuntime, type AuthenticationService } from "@/server/modules/authentication";
import { IdentityService } from "@/server/modules/identity";
import { AuthenticationHttp, type AuthenticationTransportLimits } from "@/server/transports/authentication-http";

/**
 * Test-only composition of the provider proofs' isolated browser listener.
 * Production has no such composition: the controller's provider lifetime
 * (`prepareBrowserAuthentication`) builds its adapter with the product limits.
 * The proofs need their own finite limits, capacity and a trusted fixture
 * peer on a Unix listener, so this builds the same production adapter
 * (`AuthenticationHttp`) directly over an already loaded runtime, with the
 * guard the lifetime applies first: a disposed runtime, or one without the
 * loader's explicit unreleased-session bound, is `provider_unavailable`.
 *
 * The identity is the production `IdentityService` with this runtime as its
 * provider-session authority. Nothing here authenticates or authorizes.
 *
 * The cookie Knowledge envelope this composition once bound is retired
 * (D3-3b); see legacy-knowledge-probes.ts.
 */
export function composeIsolatedBrowser(input: {
  store: SqliteStateStore;
  authentication: AuthenticationService;
  runtime: AuthenticationProviderRuntime;
  origin: string;
  maintenance?(): boolean;
  trustedFixturePeer?: string;
  maxInFlight?: number;
  /** Explicit inputs of this isolated composition. None is a product default. */
  limits: AuthenticationTransportLimits;
}) {
  if (input.runtime.disposed || !input.runtime.issuanceBounded) throw new AuthenticationProviderError("provider_unavailable", "Authentication provider is unavailable.");
  const identity = new IdentityService(input.store, undefined, undefined, undefined, input.authentication, input.store, input.runtime, input.store.runtimeMemberships());
  const browserAuthentication = new AuthenticationHttp({ origin: input.origin, runtime: input.runtime, admission: input.store.admission,
    maintenance: input.maintenance, trustedFixturePeer: input.trustedFixturePeer, maxInFlight: input.maxInFlight, limits: input.limits,
    status: () => ({ mode: input.authentication.mode(), loginAvailable: !input.runtime.disposed }) });
  return { identity, browserAuthentication };
}

/** What a project mutation told its change port: once per fresh effect, never on a replay or a refusal. */
export interface ProjectChange { projectId: string | null; operationId: string }

/**
 * Test-only operations runtime for the isolated listener, so a provider
 * cookie reaches the replacement of the retired status writes:
 * `project.archive` and `project.restore` on `/api/operations`.
 *
 * Everything that decides is production code: `buildOperationsRuntime` (the
 * acceptance table, the cookie boundary, the runner, the grants reader, the
 * six project mutation definitions over bootstrap's ports and their
 * retention), the controller's eligibility composition and the runtime's own
 * `resolveRequest`. The fixture supplies only:
 *
 * - the `better-auth` start snapshot, the only mode in which the API
 *   listener accepts a provider session. The stored policy the legacy
 *   routers and `/api/auth/status` read stays whatever the fixture chose, so
 *   the transport proofs keep their mode;
 * - a session authority over this runtime with no second provider lifetime
 *   (the production lifetime adds its own delivery recheck of the same
 *   eligibility);
 * - project mutation ports that a status change never reaches (Git, launch
 *   commands, the registration hold) and a recording change port.
 */
export async function isolatedOperations(input: { store: SqliteStateStore; runtime: AuthenticationProviderRuntime; maintenance(): boolean; listening(): boolean }) {
  const { store, runtime } = input;
  const eligibility = createControllerOperationEligibility({ maintenance: input.maintenance, stopping: () => false,
    configurationRestartRequired: () => false, runtime: () => runtime });
  const storage = store.authenticationProviderStorage();
  const provider: ControllerOperationSessionAuthority = Object.freeze({ providerId: "better-auth" as const,
    reader: Object.freeze({ currentSession: (providerId: string, sessionId: string) => storage.currentSession(providerId, sessionId) }),
    isSessionAuthorityEligible: eligibility.providerSessionEligible, resolveRequest: (headers: Headers, options?: { signal?: AbortSignal }) => runtime.resolveRequest(headers, options) });
  return statusOperations({ store, activeMode: "better-auth", eligibility, provider, requestBudget: new AuthenticationRequestBudget(16, 4), listening: input.listening });
}

/**
 * The same operations runtime over a production provider lifetime
 * (`createControllerAuthentication`), as src/cli/index.ts composes it: the
 * lifetime's own session authority (with its delivery recheck), eligibility
 * and request budget, and the start snapshot of the stored mode. Only the
 * project mutation ports are this fixture's (see `isolatedOperations`).
 */
export function lifetimeOperations(input: { store: SqliteStateStore; activeMode: string; listening(): boolean;
  lifetime: Pick<ControllerAuthentication, "operationSessionAuthority" | "controllerEligible" | "providerSessionEligible" | "requestBudget"> }) {
  const { lifetime } = input;
  return statusOperations({ store: input.store, activeMode: input.activeMode, listening: input.listening, provider: lifetime.operationSessionAuthority(),
    eligibility: { controllerEligible: lifetime.controllerEligible, providerSessionEligible: lifetime.providerSessionEligible }, requestBudget: lifetime.requestBudget });
}

type ControllerAuthentication = ReturnType<typeof createControllerAuthentication>;

async function statusOperations(input: Pick<OperationsRuntimeOptions, "store" | "activeMode" | "eligibility" | "provider" | "requestBudget"> & { listening(): boolean }) {
  const { store } = input;
  const logs = { lines: [] as string[], controller(event: string) { logs.lines.push(event); } };
  const retention = await initializeOperationRetention({ store, now: Date.now, logs });
  if (!retention) throw new Error(`Operation retention is unavailable: ${JSON.stringify(logs.lines)}`);
  const unreachable = (port: string) => { throw new Error(`A project status change never reaches ${port}.`); };
  const changes: ProjectChange[] = [];
  const operations = buildOperationsRuntime({ store, activeMode: input.activeMode, now: Date.now, logs, retention, eligibility: input.eligibility,
    provider: input.provider, accountProvider: null, requestBudget: input.requestBudget, listeners: { api: input.listening },
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    projectMutations: {
      git: { canonicalRepositoryPath: async () => unreachable("Git"), list: async () => unreachable("Git") },
      commands: { resolve: () => unreachable("the launch commands") },
      acquireRegistration: async () => unreachable("the registration hold"),
      registrationSettled: () => unreachable("the registration settlement"),
      registrationDetached: () => unreachable("the registration cleanup"),
      changed: (projectId, _registrationId, operationId) => { changes.push({ projectId, operationId }); },
    } });
  // The runner copied the fingerprint key; nothing outside it keeps the key's bytes.
  retention.fingerprintKey.fill(0);
  return { operations, changes, logs };
}
