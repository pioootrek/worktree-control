// test-tier: heavy (durable SQLite stores)
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FileProviderConfiguration } from "@/server/authentication-provider-configuration";
import { buildOperationsRuntime, type ConfiguredProjectMutationOptions, type OperationsRuntimeOptions } from "@/server/bootstrap/operations-runtime";
import { createControllerOperationEligibility, CONTROLLER_OPERATION_SESSION_POLICY } from "@/server/bootstrap/authentication-provider-lifetime";
import { SecurityFenceError } from "@/server/infrastructure/sqlite/security-fence";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { resolveAppPaths } from "@/server/paths";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { ControlService } from "@/server/control-service";
import { ProcessManager } from "@/server/process-manager";
import { SystemGitWorktreeReader } from "@/server/git-worktrees";
import { StatusWaitPool } from "@/server/modules/status";
import type { VerifiedProviderSession } from "@/server/modules/authentication";
import { installationPermissions, projectPermissions, roleDefinitions } from "@/shared/contracts/operations";
import { configurationMutationIds, configurationOperationIds } from "@/shared/contracts/configuration-operations";
import { projectMutationIds } from "@/shared/contracts/project-mutations";
import { systemMutationIds, systemOperationIds, systemQueryIds } from "@/shared/contracts/system-operations";
import { backupMutationIds, backupOperationIds } from "@/shared/contracts/backup-operations";
import { workerRecoveryOperationIds } from "@/shared/contracts/worker-recovery-operations";
import { userBackupMutationIds, userBackupOperationIds } from "@/shared/contracts/user-backup-operations";
import { vaultMutationIds, vaultOperationIds } from "@/shared/contracts/vault-operations";
import { projectTransferIds } from "@/shared/contracts/project-transfer";
import { remoteOperationIds } from "@/shared/contracts/remote-operations";
import { testRunMutationIds, testRunOperationIds } from "@/shared/contracts/test-run-operations";
import { mintOfflineContext, type AuthenticationContext } from "./authentication-context";
import { OperationError } from "./errors";
import { OperationRegistry, type Operation, type StreamOperation } from "./operation";
import { sessionDescribe, MAX_DESCRIBED_PROJECTS } from "./session-describe";
import { hash, iso, token, none, presentedBearer, NOW } from "./adapters/credential-verifier-fixture";
import {
  checkKnowledgeExpectations, EXPECTED_KNOWLEDGE_ATTACHMENT_IDS, EXPECTED_KNOWLEDGE_CONTENT_IDS, EXPECTED_KNOWLEDGE_IDS, EXPECTED_KNOWLEDGE_WRITES,
} from "./knowledge-expectations-fixture";
import { EXPECTED_CONFIGURATION_IDS } from "./configuration-expectations-fixture";
import { EXPECTED_SYSTEM_IDS } from "@/server/transports/system-expectations-fixture";
import { EXPECTED_BACKUP_IDS } from "@/server/transports/backup-expectations-fixture";
import { EXPECTED_WORKER_RECOVERY_IDS } from "@/server/transports/worker-recovery-expectations-fixture";
import { EXPECTED_USER_BACKUP_IDS } from "@/server/transports/user-backup-expectations-fixture";
import { EXPECTED_VAULT_IDS } from "@/server/transports/vault-expectations-fixture";
import { EXPECTED_REMOTE_IDS, EXPECTED_WORKER_PROTOCOL_IDS } from "@/server/transports/remote-expectations-fixture";
import { EXPECTED_PROJECT_TRANSFER_IDS } from "@/server/transports/project-transfer-expectations-fixture";
import { EXPECTED_TEST_RUN_IDS } from "@/server/transports/test-run-expectations-fixture";
import { createProviderWorld } from "./adapters/provider-session-fixture";
import { humanAccounts, storedCredentials } from "../../../../tests/support/stored-state";

const roots: string[] = [], stores: SqliteStateStore[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const store of stores.splice(0)) store.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function fixture(mode = "better-auth", withProvider = false, admissionTimeoutMs?: number) {
  const root = mkdtempSync(join(tmpdir(), "operations-composition-")); roots.push(root);
  const store = new SqliteStateStore(resolveAppPaths(join(root, "data")).databasePath, undefined, { admission: "strict", admissionTimeoutMs }); stores.push(store);
  const database = ownedFixtureDatabase(store);
  const clock = { now: NOW };
  const state = { maintenance: false, stopping: false, ready: true, runtime: true };
  // Read the actual disk configuration through the existing adapter. No provider is loaded.
  const entry = join(root, "provider.mjs"); writeFileSync(entry, "export {};\n", { mode: 0o600 });
  const configuration = new FileProviderConfiguration(join(root, "provider.json"));
  configuration.configure({ module: entry, origin: "https://fixture.example", signingSecret: { kind: "generate" } }, false);
  const pinned = configuration.read()!;
  const providerRuntime = { isSessionAuthorityEligible: () => state.runtime };
  const eligibility = createControllerOperationEligibility({
    maintenance: () => state.maintenance, stopping: () => state.stopping,
    configurationRestartRequired: () => {
      const current = configuration.read();
      return !current || current.entry !== pinned.entry || current.baseURL !== pinned.baseURL || current.secret !== pinned.secret;
    },
    runtime: () => state.ready ? providerRuntime : undefined,
  });
  const provider = createProviderWorld(clock);
  if (withProvider) {
    // Human contexts use the module's provider-session fixture: real AccountProtection
    // and verifier, memory native/session rows. All accounts/grants/directory and
    // admission below are real SQLite. No external provider is available here.
    const storage = store.authenticationProviderStorage();
    vi.spyOn(store, "authenticationProviderStorage").mockReturnValue({ ...storage,
      currentSession: (id, sessionId) => {
        // A real read proves the fixture is never consulted outside core admission.
        store.getAuthenticationPolicy();
        return provider.store.currentSession(id, sessionId);
      },
    });
  }
  const project = (id: string, status: "active" | "archived" = "active") => store.saveKnowledgeProject({
    id, name: id, status, revision: 1, createdAt: iso(NOW), updatedAt: iso(NOW),
  }, "fixture");
  const grant = (account: string, role: string, projectId: string | null) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,?,?,?)",
  ).run(account, role, projectId === null ? "installation" : "project", projectId, iso(NOW));
  const agent = (id = "agent") => {
    store.savePrincipal({ id, kind: "agent", status: "active" }, "fixture");
    const credentialId = randomUUID(), secret = token("wts", credentialId);
    storedCredentials(store).saveCredential({ id: credentialId, principalId: id, kind: "agent_token", label: "fixture", tokenPrefix: `wts_${credentialId}`,
      verifierHash: hash(secret), status: "active", expiresAt: null, createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    return { credentialId, secret };
  };
  const installationSecret = token("wsi");
  await store.admission.run(() => {
    const policy = store.getAuthenticationPolicy();
    store.saveAuthenticationPolicy({ ...policy, mode: mode === "legacy" ? "token" : mode as "open" | "token" | "better-auth",
      token: { id: installationSecret.slice(4, 40), prefix: installationSecret.slice(0, 40), verifierHash: hash(installationSecret), createdAt: iso(NOW) } }, "fixture", "fixture");
    project("project-a"); project("project-b", "archived"); project("invalid project id");
  });
  const logs = { controller: vi.fn() };
  const options: OperationsRuntimeOptions = { store, activeMode: mode, now: () => clock.now, logs,
    listeners: { api: () => true, mcp: () => true, worker: () => true, unix: () => true },
    eligibility, projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } }, requestBudget: new AuthenticationRequestBudget(16, 4), provider: withProvider ? {
      ...providerRuntime, providerId: "better-auth", reader: store.authenticationProviderStorage(),
      resolveRequest: () => ({ result: Promise.resolve(null), settled: Promise.resolve() }),
    } : null };
  const build = (override: Partial<OperationsRuntimeOptions> = {}) => {
    const built = buildOperationsRuntime({ ...options, ...override });
    if (!built.supported) throw new Error("expected supported mode");
    return built;
  };
  const composition = mode === "legacy" ? null : build();
  const context = async (presented = none(), session: VerifiedProviderSession | null = null, listener: "api" | "mcp" | "worker" | "unix" = "api") => {
    const result = await composition!.mint(listener, presented, session, {});
    if (!result.ok) throw new Error(`mint refused: ${result.error.reason}`);
    return result.context;
  };
  const read = async (context: AuthenticationContext) => {
    const result = await composition!.runner.run(sessionDescribe, context, {});
    if (!result.ok) throw new Error(`read refused: ${result.error.reason}`);
    return result.value;
  };
  const human = async (id: string) => {
    await store.admission.run(() => humanAccounts(store).createHumanPrincipal({ id, kind: "human", status: "active" }, "fixture"));
    const session = provider.passwordLogin(provider.account(id));
    return { session, presented: { ...none(), browserHeaders: true, providerSession: { secret: "synthetic-cookie" } } };
  };
  const changeConfiguration = () => configuration.configure({ module: entry, origin: "https://changed.example", signingSecret: { kind: "preserve" } }, false);
  return { root, store, database, project, grant, agent, installationSecret, provider, providerRuntime, composition, build, options,
    context, read, human, state, eligibility, clock, changeConfiguration, logs };
}
const providerUnavailable = { ok: false, error: { category: "unavailable", status: 503, reason: "provider_session_unavailable", retry: "retry", effect: null } };
const unauthenticated = (reason: string) => ({ ok: false, error: { category: "unauthenticated", reason } });

describe("real operations composition under strict admission", () => {
  it("reports an eligibility admission that cannot run inside mint as busy, not an invalid cookie", async () => {
    const f = await fixture("better-auth", true), h = await f.human("human");
    const admission = f.store.admission;
    vi.spyOn(f.store, "admission", "get").mockReturnValue(admission);
    const tryRun = vi.spyOn(admission, "tryRun").mockReturnValue({ ran: false });
    expect(f.composition!.providerSessionEligibility()).toBe("busy");
    expect(await f.composition!.mint("api", h.presented, h.session, {})).toEqual({ ok: false,
      error: { category: "busy", status: 503, reason: "admission_refused", retry: "retry", effect: null } });
    tryRun.mockRestore();
    expect(await f.composition!.mint("api", h.presented, h.session, {})).toMatchObject({ ok: true });
  });

  it("gives mint the same contention refusal as run while a provider holds real admission", async () => {
    const f = await fixture("token", false, 20);
    const presented = presentedBearer(f.installationSecret), context = await f.context(presented);
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { enter = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const borrowing = f.store.authenticationProviderStorage().borrow(async () => { enter(); await released; });
    try {
      await entered;
      const normal = await f.composition!.runner.run(sessionDescribe, context, {});
      expect(normal).toEqual({ ok: false, error: { category: "busy", status: 503, reason: "admission_refused", retry: "retry", effect: null } });
      const configuration = f.composition!.registry.get("profile.select");
      if (configuration?.kind !== "mutation") throw new Error("Missing profile selection");
      expect(await f.composition!.runner.run(configuration, context, { registrationId: "registration", name: "dev", expectedRevision: 1 }))
        .toEqual({ ok: false, error: { category: "busy", status: 503, reason: "admission_refused", retry: "retry", effect: "not_started" } });
      const minted = await f.composition!.mint("api", presented, null, {});
      expect(minted).toEqual(normal);
      expect(await f.composition!.mintOffline(() => true, {})).toEqual(normal);
    } finally {
      release();
      await borrowing;
    }
    // The same token still works after contention ends.
    expect(await f.composition!.mint("api", presented, null, {})).toMatchObject({ ok: true });
    expect(await f.composition!.mintOffline(() => true, {})).toMatchObject({ ok: true });
  });

  it("gives mint the runner's cancellation error for an already aborted signal", async () => {
    const f = await fixture("token");
    const presented = presentedBearer(f.installationSecret), context = await f.context(presented);
    const controller = new AbortController(); controller.abort(new Error("sensitive synthetic abort"));
    const normal = await f.composition!.runner.run(sessionDescribe, context, {}, { signal: controller.signal });
    expect(normal).toEqual({ ok: false, error: { category: "unavailable", status: 503, reason: "request_cancelled", retry: "retry", effect: null } });
    expect(await f.composition!.mint("api", presented, null, { signal: controller.signal })).toEqual(normal);
    expect(await f.composition!.mintOffline(() => true, { signal: controller.signal })).toEqual(normal);
  });

  it.each(["at once", "after a wait"] as const)("keeps an uncertain or lasting storage fault of the session's entry check over a coincident abort: %s", async entry => {
    const f = await fixture("better-auth", true);
    const cause = new Error("COMMIT failed at /private/state/control.sqlite");
    const refusalOf = async (fault: Error, abort: boolean) => {
      const controller = new AbortController(), resolveRequest = vi.fn(f.options.provider!.resolveRequest);
      const composition = f.build({ provider: { ...f.options.provider!, resolveRequest,
        isSessionAuthorityEligible: () => { if (abort) controller.abort(); throw fault; } } });
      const admission = f.store.admission;
      const busy = entry === "at once" ? null : [vi.spyOn(f.store, "admission", "get").mockReturnValue(admission),
        vi.spyOn(admission, "tryRun").mockReturnValueOnce({ ran: false })];
      try {
        const resolution = composition.resolveSession(new Headers(), { signal: controller.signal });
        const error = await resolution.result.then(() => null, (thrown: unknown) => thrown);
        await resolution.settled;
        expect(resolveRequest).not.toHaveBeenCalled();
        if (!(error instanceof OperationError)) throw new Error("expected an operation error");
        expect(error.message).not.toContain("private");
        return error.toPublic();
      } finally { for (const spy of busy ?? []) spy.mockRestore(); }
    };
    const answer = (reason: string, retry: string) => ({ category: "unavailable", status: 503, reason, retry, effect: null });
    for (const fault of [
      new SecurityFenceError("security_fence_pending", undefined, { phase: "commit", reason: "commit_unknown", commit: "unknown" }, cause),
      new SecurityFenceError("security_fence_recovery_required"),
      Object.assign(new Error("damaged at /private/state/control.sqlite"), { code: "SQLITE_NOTADB" }),
    ]) {
      for (const abort of [true, false]) expect(await refusalOf(fault, abort)).toStrictEqual(answer("database_unavailable", "none"));
    }
    const later = new SecurityFenceError("security_fence_pending");
    expect(await refusalOf(later, true)).toStrictEqual(answer("request_cancelled", "retry"));
    expect(await refusalOf(later, false)).toStrictEqual(answer("database_unavailable", "retry"));
  });

  it("reports an unexpected clock throw inside admitted mint as a sanitized internal error", async () => {
    const f = await fixture("token");
    const now = vi.fn(() => { throw new Error("sensitive synthetic clock detail"); });
    const composition = f.build({ now });
    expect(await composition.mint("api", presentedBearer(f.installationSecret), null, {})).toEqual({
      ok: false, error: { category: "internal", status: 500, reason: "unexpected_failure", retry: "none", effect: null },
    });
    expect(now).toHaveBeenCalledTimes(1);
  });

  it.each(["open", "token"])("describes the %s installation and each served listener", async mode => {
    const f = await fixture(mode);
    const presented = mode === "token" ? presentedBearer(f.installationSecret) : none();
    for (const listener of ["api", "mcp", "worker", "unix"] as const) {
      const value = await f.read(await f.context(listener === "unix" ? none() : presented, null, listener));
      expect(value).toMatchObject({ actor: { kind: listener === "unix" ? "operator" : "installation" }, mode, listener, fullAuthority: true,
        installationPermissions: [...installationPermissions], projectsTruncated: false });
      expect(value.projects).toEqual(["project-a", "project-b"].map(projectId => ({ projectId, permissions: [...projectPermissions] })));
    }
  });

  it.each(["none", "reader", "executor"] as const)("describes an agent with %s roles", async role => {
    // A provider is present, but bearer requests use only controller eligibility.
    const f = await fixture("better-auth", true);
    const { secret } = await f.store.admission.run(() => {
      const credential = f.agent(); if (role !== "none") f.grant("agent", role, "project-b"); return credential;
    });
    const value = await f.read(await f.context(presentedBearer(secret)));
    expect(value).toMatchObject({ actor: { kind: "agent", accountId: "agent" }, fullAuthority: false, installationPermissions: [] });
    expect(value.projects).toEqual(role === "none" ? [] : [{ projectId: "project-b", permissions: projectPermissions.filter(p => roleDefinitions[role].permissions.includes(p)) }]);
  });

  it.each(["admin", "secrets"] as const)("describes a human with %s only using the provider-session fixture", async role => {
    const f = await fixture("better-auth", true);
    const h = await f.human("human");
    await f.store.admission.run(() => f.grant("human", role, role === "admin" ? null : "project-b"));
    const value = await f.read(await f.context(h.presented, h.session));
    expect(value).toMatchObject({ actor: { kind: "human", accountId: "human" }, fullAuthority: false });
    expect(value.installationPermissions).toEqual(installationPermissions.filter(p => roleDefinitions[role].permissions.includes(p)));
    expect(value.projects).toEqual((role === "admin" ? ["project-a", "project-b"] : ["project-b"]).map(projectId => ({
      projectId, permissions: projectPermissions.filter(p => roleDefinitions[role].permissions.includes(p)),
    })));
    if (role === "admin") expect(value.projects.flatMap(p => p.permissions).some(p => p.startsWith("secrets:"))).toBe(false);
  });

  it("uses controller eligibility for a providerless account-mode boot, including offline CLI", async () => {
    const f = await fixture("better-auth");
    const storage = vi.spyOn(f.store, "authenticationProviderStorage");
    const c = f.build();
    expect(storage).not.toHaveBeenCalled();
    const { secret } = await f.store.admission.run(() => f.agent());
    const minted = await c.mint("api", presentedBearer(secret), null, {});
    expect(minted.ok).toBe(true);
    if (!minted.ok) throw new Error("expected agent");
    expect(await c.runner.run(sessionDescribe, minted.context, {})).toMatchObject({ ok: true, value: { actor: { kind: "agent" } } });
    const offline = await c.mintOffline(() => true, {});
    if (!offline.ok) throw new Error("expected offline operator");
    expect(c.eligible()).toBe(true);
    expect(c.providerSessionEligible()).toBe(false);
    expect(await c.runner.run(sessionDescribe, offline.context, {})).toMatchObject({ ok: true, value: { actor: { kind: "operator" }, fullAuthority: true } });
    expect(await c.mint("api", { ...none(), providerSession: { secret: "synthetic-cookie" } }, null, {}))
      .toEqual(providerUnavailable);
    f.state.maintenance = true;
    expect(c.eligible()).toBe(false);
    expect(await c.mint("api", presentedBearer(secret), null, {})).toMatchObject(unauthenticated("listener_closed"));
    expect(await c.mintOffline(() => true, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
    expect(await c.runner.run(sessionDescribe, offline.context, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
  });

  it.each(["open", "token", "better-auth"])("fences offline mint and revalidation on maintenance and stopping in %s mode", async mode => {
    const f = await fixture(mode), c = f.composition!;
    // A real strict store read proves both mint-time lock checks run in admission.
    const lockHeld = () => { f.store.getAuthenticationPolicy(); return true; };
    for (const change of ["maintenance", "stopping"] as const) {
      const offline = await c.mintOffline(lockHeld, {});
      if (!offline.ok) throw new Error("expected offline operator");
      expect(await c.runner.run(sessionDescribe, offline.context, {})).toMatchObject({
        ok: true, value: { actor: { kind: "operator", accountId: null }, mode, listener: "offline", fullAuthority: true },
      });
      f.state[change] = true;
      expect(await c.mintOffline(lockHeld, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
      expect(await c.runner.run(sessionDescribe, offline.context, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
      f.state[change] = false;
    }
  });

  it.each(["not-ready", "ineligible", "configuration"] as const)("keeps agent and operator access when the provider is %s", async change => {
    const f = await fixture("better-auth", true), c = f.composition!;
    const { secret } = await f.store.admission.run(() => f.agent());
    const requests = (["api", "mcp", "worker", "unix"] as const).map(listener => ({
      listener,
      presented: listener === "unix" ? none() : presentedBearer(secret),
      kind: listener === "unix" ? "operator" : "agent",
    }));
    const retained: AuthenticationContext[] = [];
    for (const request of requests) retained.push(await f.context(request.presented, null, request.listener));
    const offline = await c.mintOffline(() => true, {});
    if (!offline.ok) throw new Error("expected offline operator");
    if (change === "configuration") f.changeConfiguration();
    else if (change === "not-ready") f.state.ready = false;
    else f.state.runtime = false;
    expect(c.eligible()).toBe(true);
    expect(c.providerSessionEligible?.()).toBe(false);
    for (const [index, request] of requests.entries()) {
      const fresh = await f.context(request.presented, null, request.listener);
      for (const context of [retained[index], fresh]) {
        expect(await f.store.admission.run(() => context.revalidate())).toMatchObject({ actor: { kind: request.kind } });
        expect(await f.read(context)).toMatchObject({ actor: { kind: request.kind }, listener: request.listener });
        const commit = vi.fn();
        expect(await c.runner.readRelease(sessionDescribe, context, {}, {
          eligible: c.eligible, connected: () => true, deadline: NOW + 1000, commit,
        })).toEqual({ status: "committed" });
        expect(commit).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: expect.objectContaining({ kind: request.kind }) }));
      }
    }
    const freshOffline = await c.mintOffline(() => true, {});
    if (!freshOffline.ok) throw new Error("expected offline operator despite provider fence");
    for (const context of [offline.context, freshOffline.context]) {
      expect(await f.store.admission.run(() => context.revalidate())).toMatchObject({ actor: { kind: "operator", via: "offline" } });
      expect(await f.read(context)).toMatchObject({ actor: { kind: "operator" }, listener: "offline", fullAuthority: true });
      const commit = vi.fn();
      expect(await c.runner.readRelease(sessionDescribe, context, {}, {
        eligible: c.eligible, connected: () => true, deadline: NOW + 1000, commit,
      })).toEqual({ status: "committed" });
      expect(commit).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["maintenance", "stopping"] as const)("fences every agent and operator path during %s with a provider present", async change => {
    const f = await fixture("better-auth", true), c = f.composition!;
    const { secret } = await f.store.admission.run(() => f.agent());
    const retained = [];
    for (const listener of ["api", "mcp", "worker", "unix"] as const) {
      const presented = listener === "unix" ? none() : presentedBearer(secret);
      retained.push({ listener, presented, context: await f.context(presented, null, listener) });
    }
    const offline = await c.mintOffline(() => true, {});
    if (!offline.ok) throw new Error("expected offline operator");
    f.state[change] = true;
    expect(c.eligible()).toBe(false);
    expect(c.providerSessionEligible?.()).toBe(false);
    for (const { listener, presented, context } of retained) {
      expect(await c.mint(listener, presented, null, {})).toMatchObject(unauthenticated("listener_closed"));
      await f.store.admission.run(() => expect(() => context.revalidate()).toThrowError(expect.objectContaining({ category: "unauthenticated", reason: "listener_closed" })));
      expect(await c.runner.run(sessionDescribe, context, {})).toMatchObject(unauthenticated("listener_closed"));
    }
    expect(await c.mintOffline(() => true, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
    expect(await c.runner.run(sessionDescribe, offline.context, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
  });

  it("refuses lost, throwing and thenable offline locks at mint and revalidation", async () => {
    const f = await fixture("better-auth"), c = f.composition!;
    for (const invalid of [
      () => false,
      () => { throw new Error("sensitive synthetic lock detail"); },
      () => Promise.resolve(true) as never,
      () => Promise.reject(new Error("synthetic lock rejection")) as never,
      () => ({ then(resolve: (held: boolean) => void) { resolve(true); } }) as never,
    ]) {
      let lockHeld = () => true;
      const offline = await c.mintOffline(() => lockHeld(), {});
      if (!offline.ok) throw new Error("expected offline operator");
      lockHeld = invalid;
      expect(await c.mintOffline(() => lockHeld(), {})).toMatchObject(unauthenticated("offline_lock_not_held"));
      expect(await c.runner.run(sessionDescribe, offline.context, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
    }
    // A lock lost between mint and its immediate revalidation returns no context.
    const lockHeld = vi.fn().mockReturnValueOnce(true).mockReturnValue(false);
    expect(await c.mintOffline(lockHeld, {})).toMatchObject(unauthenticated("offline_lock_not_held"));
    expect(lockHeld).toHaveBeenCalledTimes(2);
  });

  // Inserts 500 durable rows to prove the production count bound.
  it("bounds the listing, omits invalid IDs and includes archived projects", async () => {
    const f = await fixture("open");
    expect((await f.read(await f.context())).projects.map(project => project.projectId)).toEqual(["project-a", "project-b"]);
    await f.store.admission.run(() => { for (let n = 0; n < MAX_DESCRIBED_PROJECTS; n++) f.project(`extra-${String(n).padStart(4, "0")}`); });
    const value = await f.read(await f.context());
    expect(value.projects).toHaveLength(MAX_DESCRIBED_PROJECTS);
    expect(value.projectsTruncated).toBe(true);
    expect(value.projects.some(p => p.projectId === "invalid project id")).toBe(false);
  }, 20_000);

  it("reads new grants after an earlier read and between mint and execution", async () => {
    const f = await fixture("better-auth", true);
    const { secret } = await f.store.admission.run(() => { const a = f.agent(); f.grant("agent", "reader", "project-b"); return a; });
    const context = await f.context(presentedBearer(secret));
    expect((await f.read(context)).projects.map(p => p.projectId)).toEqual(["project-b"]);
    await f.store.admission.run(() => f.database.prepare("DELETE FROM account_grants WHERE account_id='agent'").run());
    expect((await f.read(context)).projects).toEqual([]);
    await f.store.admission.run(() => f.grant("agent", "reader", "project-a"));
    const next = await f.context(presentedBearer(secret));
    await f.store.admission.run(() => f.database.prepare("DELETE FROM account_grants WHERE account_id='agent'").run());
    expect((await f.read(next)).projects).toEqual([]);
  });

  it.each(["credential", "account", "fingerprint", "rotation"])("refuses a changed %s after mint", async change => {
    const f = await fixture("better-auth", true);
    const a = await f.store.admission.run(() => f.agent());
    const context = await f.context(presentedBearer(a.secret));
    await f.store.admission.run(() => {
      if (change === "account") f.store.savePrincipal({ id: "agent", kind: "agent", status: "revoked" }, "fixture");
      else if (change === "fingerprint") f.database.prepare("UPDATE principal_credentials SET created_at=? WHERE id=?").run(iso(NOW - 1), a.credentialId);
      else if (change === "rotation") f.database.prepare("UPDATE principal_credentials SET verifier_hash=? WHERE id=?").run(hash(token("wts", a.credentialId)), a.credentialId);
      else storedCredentials(f.store).revokeCredential(a.credentialId, iso(NOW), "fixture");
    });
    expect(await f.composition!.runner.run(sessionDescribe, context, {})).toMatchObject(unauthenticated("credential_no_longer_valid"));
  });

  it("invalidates installation contexts on token rotation and shares the injected clock", async () => {
    const f = await fixture("token");
    const context = await f.context(presentedBearer(f.installationSecret));
    await f.store.admission.run(() => {
      const policy = f.store.getAuthenticationPolicy();
      f.store.saveAuthenticationPolicy({ ...policy, token: { ...policy.token!, verifierHash: hash(token("wsi")) } }, "fixture", "fixture");
    });
    expect(await f.composition!.runner.run(sessionDescribe, context, {})).toMatchObject(unauthenticated("credential_no_longer_valid"));
    expect(f.composition!.runtime.now).toBe(f.options.now);
  });

  it.each(["open", "token"])("ignores a pending next-start mode selection during a %s boot", async mode => {
    const f = await fixture(mode);
    const context = await f.context(mode === "open" ? none() : presentedBearer(f.installationSecret));
    await f.store.admission.run(() => f.store.saveAuthenticationPolicy({ ...f.store.getAuthenticationPolicy(), mode: "better-auth" }, "fixture", "fixture"));
    expect((await f.read(context)).mode).toBe(mode);
    expect((await f.read(await f.context(mode === "open" ? none() : presentedBearer(f.installationSecret)))).mode).toBe(mode);
  });

  it.each(["maintenance", "stopping", "configuration", "runtime", "not-ready"] as const)("fences human sessions after %s between resolve and mint and between mint and execution", async change => {
    const f = await fixture("better-auth", true);
    const h = await f.human("human");
    const context = await f.context(h.presented, h.session);
    expect((await f.read(context)).actor.kind).toBe("human");
    if (change === "configuration") f.changeConfiguration();
    else if (change === "runtime") f.state.runtime = false;
    else if (change === "not-ready") f.state.ready = false;
    else f.state[change] = true;
    const controllerClosed = change === "maintenance" || change === "stopping";
    const c = f.composition!;
    expect(c.eligible()).toBe(!controllerClosed);
    expect(c.providerSessionEligible?.()).toBe(false);
    for (const resolved of [h.session, null]) {
      expect(await c.mint("api", h.presented, resolved, {})).toMatchObject(controllerClosed ? unauthenticated("listener_closed") : providerUnavailable);
    }
    const reason = controllerClosed ? "listener_closed" : "credential_no_longer_valid";
    await f.store.admission.run(() => expect(() => context.revalidate()).toThrowError(expect.objectContaining({ category: "unauthenticated", reason })));
    expect(await c.runner.run(sessionDescribe, context, {})).toMatchObject(unauthenticated(reason));
    const commit = vi.fn();
    expect(await c.runner.readRelease(sessionDescribe, context, {}, {
      eligible: c.eligible, connected: () => true, deadline: NOW + 1000, commit,
    })).toMatchObject({ status: "refused", error: { category: "unauthenticated", reason } });
    expect(commit).not.toHaveBeenCalled();
  });

  it.each(["open", "token"])("fences maintenance in %s mode without a provider", async mode => {
    const f = await fixture(mode); f.state.maintenance = true;
    expect(f.eligibility.controllerEligible()).toBe(false);
    expect(f.composition!.eligible()).toBe(false);
    expect(await f.composition!.mint("unix", none(), null, {})).toMatchObject(unauthenticated("listener_closed"));
  });

  it("returns unknown_mode for legacy and other unknown modes without constructing ports or boundaries", async () => {
    const f = await fixture("legacy");
    const ports = vi.spyOn(f.store, "machineCredentialReader").mockImplementation(() => { throw new Error("must not construct"); });
    const boundary = vi.spyOn(f.store, "projectDirectoryReader").mockImplementation(() => { throw new Error("must not construct"); });
    for (const activeMode of ["legacy", "unknown"]) {
      const built = buildOperationsRuntime({ ...f.options, activeMode });
      expect(built.supported).toBe(false);
      expect(built.eligible()).toBe(false);
      expect(built.providerSessionEligible()).toBe(false);
      expect(Object.isFrozen(built)).toBe(true);
      expect("boundaries" in built).toBe(false);
      expect(await built.mint("api", none(), null, {})).toMatchObject(unauthenticated("unknown_mode"));
      const lockHeld = vi.fn(() => true);
      expect(await built.mintOffline(lockHeld, {})).toMatchObject(unauthenticated("unknown_mode"));
      expect(lockHeld).not.toHaveBeenCalled();
    }
    expect(ports).not.toHaveBeenCalled(); expect(boundary).not.toHaveBeenCalled();
  });

  it("sanitizes a throwing or thenable policy reader", async () => {
    const f = await fixture("open");
    const reader = vi.spyOn(f.store, "getAuthenticationPolicy");
    reader.mockImplementation(() => { throw new Error("sensitive synthetic detail"); });
    expect(await f.composition!.mint("api", none(), null, {})).toMatchObject(unauthenticated("invalid_credential"));
    reader.mockReturnValue(Promise.reject(new Error("synthetic failure")) as never);
    expect(await f.composition!.mint("api", none(), null, {})).toMatchObject(unauthenticated("invalid_credential"));
  });

  it("refuses closed/throwing/thenable listener predicates, clocks and eligibility", async () => {
    const f = await fixture("open");
    for (const open of [() => false, () => { throw new Error("synthetic"); }, () => Promise.reject(new Error("synthetic")) as never]) {
      expect(await f.build({ listeners: { api: open } }).mint("api", none(), null, {})).toMatchObject(unauthenticated("listener_closed"));
    }
    const now = () => Promise.reject(new Error("synthetic")) as never;
    expect(await f.build({ now }).mint("api", none(), null, {})).toMatchObject(unauthenticated("invalid_credential"));
    const eligibility = { ...f.eligibility, controllerEligible: () => Promise.reject(new Error("synthetic")) as never };
    expect(await f.build({ eligibility }).mint("api", none(), null, {})).toMatchObject(unauthenticated("listener_closed"));
  });

  it("refuses mixed credentials, unserved listeners and unresolved cookies", async () => {
    const f = await fixture("better-auth", true), h = await f.human("human");
    const a = await f.store.admission.run(() => f.agent());
    expect(await f.composition!.mint("api", { ...h.presented, bearers: presentedBearer(a.secret).bearers }, h.session, {}))
      .toMatchObject(unauthenticated("mixed_credentials"));
    expect(await f.composition!.mint("api", h.presented, null, {})).toMatchObject(unauthenticated("invalid_credential"));
    expect(await f.build({ listeners: {} }).mint("api", none(), null, {})).toMatchObject(unauthenticated("listener_closed"));
  });

  it("keeps session and credential row identifiers out of DTOs and diagnostics, including a zero-role human", async () => {
    const f = await fixture("better-auth", true), h = await f.human("human");
    const a = await f.store.admission.run(() => f.agent());
    const human = await f.read(await f.context(h.presented, h.session));
    expect(human.projects).toEqual([]); expect(human.installationPermissions).toEqual([]);
    const agent = await f.read(await f.context(presentedBearer(a.secret)));
    f.composition!.runtime.observer.streamDisposalFailed({ operationId: "session.describe", kind: "timed_out" });
    const released = JSON.stringify([human, agent, f.logs.controller.mock.calls]);
    expect(released).not.toContain(h.session.sessionId); expect(released).not.toContain(a.credentialId);
    expect(released).not.toMatch(/sessionId|credentialId|verifierHash|last_used_at/);
  });

  it("pins the production registry and logs disposal failures without thrown values or credential facts", async () => {
    const f = await fixture("open"), c = f.composition!;
    const accounts = ["account.create", "account.disable", "account.enroll", "account.get", "account.list", "account.recover",
      "account.token_issue", "account.token_revoke"];
    const roles = ["admin_role.grant", "admin_role.revoke", "role.grant", "role.list", "role.revoke"];
    // D1c-2: the three coordination lifecycle operations, mounted on API, unix and as MCP protocol (initialize, DELETE) only.
    const coordination = ["coordination.close", "coordination.open", "coordination.renew"];
    // D3-3b: the six project and registration mutations, declared here independently of the shared contract's list.
    const projectMutations = ["project.archive", "project.create", "project.restore", "registration.attach", "registration.detach", "registration.move"];
    expect(projectMutations).toEqual([...projectMutationIds].sort());
    // D3-2b and D3-2c: the 26 Knowledge content operations, knowledge.create_thread and the five attachment operations,
    // from the independent fixture.
    checkKnowledgeExpectations();
    // D3-3c: the one project wait, a bounded stream, excluded from the worker and offline listeners.
    const projectWait = "project.wait";
    // D3-8b: the event stream, a browser's and therefore on the API listener only.
    const events = "events.subscribe";
    // D3-5: the four claim operations and the six runtime operations (five lifecycle mutations and the metrics read), all
    // excluded from the worker and offline listeners; the two forced ones are human-only and excluded from MCP as well.
    const claims = ["claim.acquire", "claim.force_release", "claim.release", "claim.renew"];
    const runtimeMutations = ["runtime.force_stop", "runtime.restart", "runtime.start", "runtime.stop", "runtime.switch"];
    const runtimeMetrics = "runtime.metrics";
    const runtimeOperations = [runtimeMutations[0], runtimeMetrics, ...runtimeMutations.slice(1)];
    const sessionless = [...claims, ...runtimeOperations];
    const humanOnly = ["claim.force_release", "runtime.force_stop"];
    expect(sessionless).toHaveLength(10);
    const all = [...accounts, roles[0], roles[1], ...claims, ...coordination, events, ...EXPECTED_KNOWLEDGE_IDS, projectMutations[0], projectMutations[1], "project.list",
      projectMutations[2], "project.status", projectWait, "project.worktrees", projectMutations[3], projectMutations[4], projectMutations[5],
      roles[2], roles[3], roles[4], ...runtimeOperations, "session.describe", ...EXPECTED_CONFIGURATION_IDS, ...EXPECTED_TEST_RUN_IDS,
      ...EXPECTED_SYSTEM_IDS, ...EXPECTED_USER_BACKUP_IDS, ...EXPECTED_VAULT_IDS, ...EXPECTED_PROJECT_TRANSFER_IDS, ...EXPECTED_BACKUP_IDS, ...EXPECTED_REMOTE_IDS, ...EXPECTED_WORKER_RECOVERY_IDS].sort();
    expect([...configurationOperationIds].sort()).toEqual(EXPECTED_CONFIGURATION_IDS);
    // D3-7: the fourteen test-run operations, from the independent fixture, each once.
    expect([...testRunOperationIds].sort()).toEqual(EXPECTED_TEST_RUN_IDS);
    // D3-8a: the twelve system operations.
    expect([...systemOperationIds].sort()).toEqual(EXPECTED_SYSTEM_IDS);
    // D3-9: the six Vault operations.
    expect([...vaultOperationIds].sort()).toEqual(EXPECTED_VAULT_IDS);
    // D3-10: the seven operations of export schedules and of the recovery of their files.
    expect([...userBackupOperationIds].sort()).toEqual(EXPECTED_USER_BACKUP_IDS);
    // D3-10b: the three project transfers.
    expect([...projectTransferIds].sort()).toEqual(EXPECTED_PROJECT_TRANSFER_IDS);
    // D3-11: the ten operations of the installation backups.
    expect([...backupOperationIds].sort()).toEqual(EXPECTED_BACKUP_IDS);
    // D3-12: the eight operations of remote verification.
    expect([...remoteOperationIds].sort()).toEqual(EXPECTED_REMOTE_IDS);
    expect(new Set(all).size).toBe(all.length);
    // D3-12: the two recovery operations of a stopped worker.
    expect([...workerRecoveryOperationIds].sort()).toEqual(EXPECTED_WORKER_RECOVERY_IDS);
    expect(all).toHaveLength(151);
    const testRunKinds: Record<string, string> = { "test_run.wait": "stream", "test_run.lookup_intent": "query" };
    for (const id of EXPECTED_TEST_RUN_IDS) {
      const kind = testRunMutationIds.some(mutation => mutation === id) ? "mutation" : testRunKinds[id] ?? "read";
      expect(c.registry.get(id)?.kind, id).toBe(kind);
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(["offline", "worker"]);
    }
    for (const id of EXPECTED_SYSTEM_IDS) {
      const kind = systemMutationIds.some(mutation => mutation === id) ? "mutation" : systemQueryIds.some(query => query === id) ? "query" : "read";
      expect(c.registry.get(id)?.kind, id).toBe(kind);
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(["offline", "worker"]);
    }
    for (const id of EXPECTED_VAULT_IDS) {
      expect(c.registry.get(id)?.kind, id).toBe(vaultMutationIds.some(mutation => mutation === id) ? "mutation" : "read");
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(["offline", "worker"]);
    }
    for (const id of EXPECTED_USER_BACKUP_IDS) {
      expect(c.registry.get(id)?.kind, id).toBe(userBackupMutationIds.some(mutation => mutation === id) ? "mutation" : "read");
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(["offline", "worker"]);
    }
    // A copy and a restore also work with the controller stopped; moving the remote binding works only then.
    for (const id of EXPECTED_WORKER_RECOVERY_IDS) {
      expect(c.registry.get(id)?.kind, id).toBe(id === "worker.recovery_inspect" ? "read" : "mutation");
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(["api", "mcp", "unix", "worker"]);
    }
    const offlineBackups = ["backup.create", "backup.restore"], onlineBackups = EXPECTED_BACKUP_IDS.filter(id => ![...offlineBackups, "backup.remote_rebind"].includes(id));
    for (const id of EXPECTED_BACKUP_IDS) {
      expect(c.registry.get(id)?.kind, id).toBe(backupMutationIds.some(mutation => mutation === id) ? "mutation" : id === "backup.preview" ? "query" : "read");
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(id === "backup.remote_rebind" ? ["api", "mcp", "unix", "worker"] : offlineBackups.includes(id) ? ["worker"] : ["offline", "worker"]);
    }
    for (const id of EXPECTED_REMOTE_IDS) {
      expect(c.registry.get(id)?.kind, id).toBe(id.includes(".get") || id === "remote_verification.list" ? "read" : "mutation");
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(EXPECTED_WORKER_PROTOCOL_IDS.includes(id) ? ["api", "mcp", "offline", "unix"] : ["offline", "worker"]);
    }
    for (const id of EXPECTED_PROJECT_TRANSFER_IDS) {
      expect(c.registry.get(id)?.kind, id).toBe("mutation");
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(["api", "mcp", "worker"]);
    }
    for (const id of configurationOperationIds) {
      const kind = configurationMutationIds.some(mutation => mutation === id) ? "mutation" : id === "test_preset.list" ? "query" : "read";
      expect(c.registry.get(id)?.kind, id).toBe(kind);
    }
    expect(c.registry.ids()).toEqual(all);
    for (const id of EXPECTED_KNOWLEDGE_IDS) {
      const kind = EXPECTED_KNOWLEDGE_WRITES.includes(id) ? "mutation" : "read";
      expect(c.registry.get(id)?.kind, id).toBe(kind);
    }
    for (const id of projectMutations) expect(c.registry.get(id)?.kind, id).toBe("mutation");
    for (const id of [...claims, ...runtimeMutations]) expect(c.registry.get(id)?.kind, id).toBe("mutation");
    expect(c.registry.get(runtimeMetrics)?.kind).toBe("read");
    for (const id of sessionless) {
      expect([...(c.registry.get(id)?.excludedListeners ?? [])].sort(), id).toEqual(humanOnly.includes(id) ? ["mcp", "offline", "worker"] : ["offline", "worker"]);
    }
    expect(c.registry.get(projectWait)?.kind).toBe("stream");
    expect([...(c.registry.get(projectWait)?.excludedListeners ?? [])].sort()).toEqual(["offline", "worker"]);
    expect([...(c.registry.get(events)?.excludedListeners ?? [])].sort()).toEqual(["mcp", "offline", "unix", "worker"]);
    // Every stream in the registry is the event stream or one of the two waits.
    expect(all.filter(id => c.registry.get(id)?.kind === "stream")).toEqual([events, projectWait, "test_run.wait"]);
    expect(Object.isFrozen(c.registry)).toBe(true);
    expect("register" in c.registry).toBe(false);
    const another = { ...sessionDescribe, id: "session.another" };
    expect(() => (c.registry as unknown as OperationRegistry).register(another)).toThrow(TypeError);
    expect(() => OperationRegistry.prototype.register.call(c.registry, another)).toThrow(TypeError);
    const { get, ids, idsOn, availableOn } = c.registry;
    expect(get("session.describe")?.id).toBe("session.describe");
    expect(get("session.another")).toBeUndefined();
    expect(ids()).toEqual(all);
    for (const listener of ["api", "mcp", "worker", "unix", "offline"] as const) {
      // Project reads, every Knowledge operation (the thread write, the 26 content operations of D3-2b and the five
      // attachment operations of D3-2c), the six project and registration mutations (D3-3b), account (enrollment
      // and recovery included), token and role administration are HTTP (API and unix), MCP and CLI operations; the worker
      // listener serves describe and the worker's own protocol (D3-12). On MCP the account and role tools and knowledge.approve_memory are M†: the request
      // adapter lists and dispatches them for full authority only, so the registry does not exclude the listener. The coordination operations exclude
      // exactly the worker and offline listeners: no worker binding and no offline session (D1c-2). So do the project wait (D3-3c)
      // and the ten claim and runtime operations (D3-5), of which the forced claim release and runtime stop also exclude MCP.
      // The event stream is on the API alone (D3-8b), the project transfers on the private socket and offline alone (D3-10b),
      // and the move of the remote backup binding (D3-11) and the worker recovery (D3-12) offline alone.
      const offlineOnly = ["backup.remote_rebind", ...EXPECTED_WORKER_RECOVERY_IDS];
      const offlineExcluded = [...coordination, events, projectWait, ...sessionless, ...configurationOperationIds, ...EXPECTED_TEST_RUN_IDS, ...EXPECTED_SYSTEM_IDS, ...EXPECTED_USER_BACKUP_IDS, ...EXPECTED_VAULT_IDS, ...onlineBackups];
      const protocol = EXPECTED_WORKER_PROTOCOL_IDS;
      const expected = listener === "worker" ? ["session.describe", ...protocol] : listener === "offline" ? all.filter(id => !offlineExcluded.includes(id) && !EXPECTED_REMOTE_IDS.includes(id))
        : listener === "mcp" ? all.filter(id => id !== events && !offlineOnly.includes(id) && !protocol.includes(id) && !humanOnly.includes(id) && !EXPECTED_PROJECT_TRANSFER_IDS.includes(id)) : listener === "unix" ? all.filter(id => id !== events && !offlineOnly.includes(id) && !protocol.includes(id))
          : all.filter(id => !offlineOnly.includes(id) && !protocol.includes(id) && !EXPECTED_PROJECT_TRANSFER_IDS.includes(id));
      expect(expected).toHaveLength(listener === "worker" ? 3 : listener === "offline" ? 63 : listener === "mcp" ? 140 : listener === "unix" ? 145 : 143);
      for (const id of offlineExcluded) {
        expect(availableOn(id, listener), `${id} ${listener}`).toBe(id === events ? listener === "api" : listener !== "worker" && listener !== "offline" && !(listener === "mcp" && humanOnly.includes(id)));
      }
      // Eight of the ten are on MCP.
      if (listener === "mcp") expect(sessionless.filter(id => availableOn(id, listener))).toHaveLength(8);
      expect([...accounts, ...roles, ...EXPECTED_KNOWLEDGE_IDS].every(id => all.includes(id))).toBe(true);
      for (const id of [...EXPECTED_KNOWLEDGE_CONTENT_IDS, ...EXPECTED_KNOWLEDGE_ATTACHMENT_IDS, ...projectMutations]) {
        expect(availableOn(id, listener), `${id} ${listener}`).toBe(listener !== "worker");
      }
      expect(idsOn(listener)).toEqual(expected);
      for (const id of all) expect(availableOn(id, listener)).toBe(expected.includes(id));
      expect(availableOn("session.describe", listener)).toBe(true);
      expect(availableOn("session.another", listener)).toBe(false);
    }
    expect(Object.isFrozen(c)).toBe(true); expect(Object.isFrozen(c.boundaries)).toBe(true);
    // The store returns a new wrapper on each access. Exercise the owned gate
    // instead of comparing wrapper identity: strict SQLite refuses this outside it.
    expect(await c.runtime.admission.run(() => f.store.getAuthenticationPolicy().mode)).toBe("open");
    c.runtime.observer.streamDisposalFailed({ operationId: "session.describe", kind: "timed_out" });
    expect(f.logs.controller).toHaveBeenCalledExactlyOnceWith("operations.stream_disposal_failed", { operationId: "session.describe", kind: "timed_out" });
    expect(CONTROLLER_OPERATION_SESSION_POLICY).toEqual({ stagedCapacity: 16, stagedTtlMs: 5000 });
  });
});

describe("test-run operations without a job queue (D3-7)", () => {
  it("keeps all fourteen registered and refuses them as unavailable, session-bound ones first for their missing session", async () => {
    const f = await fixture("open"), c = f.composition!, context = await f.context();
    const runId = randomUUID();
    const inputs: Record<string, object> = {
      "test_run.read": { runId }, "test_run.logs": { runId }, "test_run.summary": { runId }, "test_run.compare": { leftRunId: runId, rightRunId: randomUUID() },
      "test_run.admin_inspect": { runId }, "test_run.admin_stop": { runId, reason: "stuck run" }, "test_queue.read": {}, "test_queue.set": { limit: 2 },
    };
    for (const id of EXPECTED_TEST_RUN_IDS) expect(c.registry.get(id), id).toBeDefined();
    for (const [id, input] of Object.entries(inputs)) {
      const effect = c.registry.get(id)!.kind === "mutation" ? "not_started" : null;
      expect(await c.runner.run(c.registry.get(id) as Operation<unknown, unknown, object>, context, input), id)
        .toMatchObject({ ok: false, error: { category: "unavailable", reason: "test_runs_unavailable", effect } });
    }
    const wait = c.registry.get("test_run.wait") as unknown as StreamOperation<unknown, unknown, object>;
    expect(await c.runner.stream(wait, context, { runId, cursor: "never-issued" })).toMatchObject({ ok: false, error: { category: "unavailable", reason: "test_runs_unavailable" } });
    expect(await c.runner.run(c.registry.get("test_run.cancel") as Operation<unknown, unknown, object>, context, { runId }))
      .toMatchObject({ ok: false, error: { category: "unauthenticated", reason: "coordination_session_required", effect: "not_started" } });
  });
});

describe("system operations without ports (D3-8a)", () => {
  it("keeps all twelve registered and refuses them as unavailable before any effect", async () => {
    const f = await fixture("open"), c = f.composition!, context = await f.context();
    const repositoryPath = join(f.root, "repository");
    await f.store.admission.run(() => f.store.projectCreationWriter().attach("project-a", {
      id: "registration-a", name: "Registration A", repositoryPath, selectedWorktreePath: repositoryPath, port: 41_000,
      launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js"],
    }, "fixture", iso(NOW)));
    const registrationId = "registration-a", worktreePath = repositoryPath;
    const inputs: Record<string, object> = {
      "capacity.detail_read": {}, "capacity.read": {}, "capacity.set": { enabled: true, limit: 2 }, "diagnostics.mcp": {}, "directory.browse": {},
      "godot_web.configure": { registrationId, config: null }, "godot_web.rebuild": { registrationId }, "godot_web.status": { registrationId },
      "runtime_logs.read": { registrationId }, "storage.cache_delete": { registrationId, worktreePath, cache: "next" },
      "storage.read": { registrationId }, "storage.refresh": { registrationId, worktreePath },
    };
    expect(Object.keys(inputs)).toEqual(EXPECTED_SYSTEM_IDS);
    for (const [id, input] of Object.entries(inputs)) {
      const effect = c.registry.get(id)!.kind === "mutation" ? "not_started" : null;
      expect(await c.runner.run(c.registry.get(id) as Operation<unknown, unknown, object>, context, input), id)
        .toMatchObject({ ok: false, error: { category: "unavailable", reason: "system_operations_unavailable", effect } });
    }
  });
});

describe("Vault operations without ports (D3-9)", () => {
  it("keeps all six registered and refuses them as unavailable before any effect", async () => {
    const f = await fixture("open"), c = f.composition!, context = await f.context();
    const repositoryPath = join(f.root, "repository");
    await f.store.admission.run(() => f.store.projectCreationWriter().attach("project-a", {
      id: "registration-a", name: "Registration A", repositoryPath, selectedWorktreePath: repositoryPath, port: 41_000,
      launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js"],
    }, "fixture", iso(NOW)));
    const registrationId = "registration-a", entryId = randomUUID();
    const inputs: Record<string, object> = {
      "vault.audit": { registrationId }, "vault.import": { registrationId, name: "app", values: { FAKE_NAME: "FAKE_VALUE" } }, "vault.list": { registrationId },
      "vault.read": { registrationId, entryId }, "vault.recover_key": {}, "vault.update": { registrationId, entryId, expectedRevision: 1, name: "app" },
    };
    expect(Object.keys(inputs)).toEqual(EXPECTED_VAULT_IDS);
    for (const [id, input] of Object.entries(inputs)) {
      const effect = c.registry.get(id)!.kind === "mutation" ? "not_started" : null;
      expect(await c.runner.run(c.registry.get(id) as Operation<unknown, unknown, object>, context, input), id)
        .toMatchObject({ ok: false, error: { category: "unavailable", reason: "vault_operations_unavailable", effect } });
    }
  });
});

describe("export schedule operations without ports (D3-10)", () => {
  it("keeps all seven registered and refuses them as unavailable before any effect", async () => {
    const f = await fixture("open"), c = f.composition!, context = await f.context();
    const executionId = randomUUID();
    const settings = { projectId: "project-a", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 1, retainDays: 1 };
    const inputs: Record<string, object> = {
      "user_backup.artifact": { executionId }, "user_backup.overview": {}, "user_backup.save": settings, "user_backup.status": {},
      "user_export.recovery_cleanup": { executionId, confirmation: "0".repeat(64) }, "user_export.recovery_list": {}, "user_export.recovery_preview": { executionId },
    };
    expect(Object.keys(inputs)).toEqual(EXPECTED_USER_BACKUP_IDS);
    for (const [id, input] of [...Object.entries(inputs), ["user_backup.save", { ...settings, scheduleId: randomUUID(), expectedVersion: 1 }] as const]) {
      const effect = c.registry.get(id)!.kind === "mutation" ? "not_started" : null;
      expect(await c.runner.run(c.registry.get(id) as Operation<unknown, unknown, object>, context, input), id)
        .toMatchObject({ ok: false, error: { category: "unavailable", reason: "user_backups_unavailable", effect } });
    }
  });
});

describe("worker recovery in the composition (D3-12)", () => {
  it("is registered without ports and reached on no listener, nor by the offline composition of the other commands", async () => {
    const f = await fixture("open"), c = f.composition!, context = await f.context();
    const inputs: Record<string, unknown> = { "worker.recovery_inspect": {}, "worker.recovery_reconcile": { attemptId: "attempt", operationId: "operation" } };
    expect(Object.keys(inputs)).toEqual(EXPECTED_WORKER_RECOVERY_IDS);
    for (const [id, input] of Object.entries(inputs)) {
      const operation = c.registry.get(id) as Operation<unknown, unknown, object>, effect = operation.kind === "mutation" ? "not_started" : null;
      expect(await c.runner.run(operation, context, input), id).toMatchObject({ ok: false, error: { category: "not_found", reason: "operation_not_registered", effect } });
      expect(await c.runner.run(operation, mintOfflineContext({ mode: "open", lockHeld: () => true }), input), id).toMatchObject({ ok: false, error: { category: "unavailable", reason: "worker_recovery_unavailable", effect } });
    }
  });
});

describe("installation backups without ports (D3-11)", () => {
  it("keeps all ten registered and refuses the nine it serves as unavailable before any effect", async () => {
    const f = await fixture("open"), c = f.composition!, context = await f.context(), backupId = `backup-${randomUUID()}`;
    const inputs: Record<string, object> = {
      "backup.create": {}, "backup.monitor": {}, "backup.overview": {}, "backup.preview": { backupId }, "backup.remote_rebind": { from: "a".repeat(64), targetConfigPath: "/FAKE_CONFIG", generation: 1 },
      "backup.remote_retry": { backupId, generation: 1 }, "backup.remote_reupload": { backupId }, "backup.remote_status": {},
      "backup.restore": { backupId, confirmation: "replace-entire-installation" }, "backup.status": { operationId: randomUUID() },
    };
    expect(Object.keys(inputs)).toEqual(EXPECTED_BACKUP_IDS);
    for (const [id, input] of Object.entries(inputs)) {
      const effect = c.registry.get(id)!.kind === "mutation" ? "not_started" : null;
      expect(await c.runner.run(c.registry.get(id) as Operation<unknown, unknown, object>, context, input), id)
        .toMatchObject({ ok: false, error: id === "backup.remote_rebind" ? { effect } : { category: "unavailable", reason: "backups_unavailable", effect } });
    }
  });
});

describe("project transfers without ports (D3-10b)", () => {
  it("keeps all three registered and refuses them offline as unavailable, and on every other listener as absent", async () => {
    const f = await fixture("open"), c = f.composition!;
    const offline = await c.mintOffline(() => true, {});
    if (!offline.ok) throw new Error("expected offline operator");
    const directory = join(f.root, "bundle");
    const inputs: Record<string, object> = {
      "knowledge.project_export": { projectId: "project-a", directory }, "knowledge.project_import": { projectId: "project-a", directory }, "project.create_from_import": { directory },
    };
    expect(Object.keys(inputs)).toEqual(EXPECTED_PROJECT_TRANSFER_IDS);
    for (const [id, input] of Object.entries(inputs)) {
      const operation = c.registry.get(id) as Operation<unknown, unknown, object>;
      expect(await c.runner.run(operation, offline.context, input), id).toMatchObject({ ok: false, error: { category: "unavailable", reason: "transfer_unavailable", effect: "not_started" } });
      for (const listener of ["api", "mcp", "worker"] as const) {
        expect(await c.runner.run(operation, await f.context(none(), null, listener), input), `${id} ${listener}`).toMatchObject({ ok: false, error: { category: "not_found", effect: "not_started" } });
      }
    }
    expect(existsSync(directory)).toBe(false);
  });
});

describe("the event stream without a source (D3-8b)", () => {
  it("keeps events.subscribe registered and refuses it as closed", async () => {
    const f = await fixture("open"), c = f.composition!;
    const operation = c.registry.get("events.subscribe") as unknown as StreamOperation<unknown, unknown, object>;
    expect(await c.runner.stream(operation, await f.context(), {}))
      .toMatchObject({ ok: false, error: { category: "unavailable", reason: "stream_closed", retry: "retry" } });
  });
});

describe("project and registration mutations (D3-3b)", () => {
  /** The six mutations, each with an input that passes parsing, authorization and resolution on the fixture below. */
  const inputs = (repositoryPath: string, mappingVersion: number): ReadonlyArray<readonly [string, Record<string, unknown>]> => [
    ["project.create", { name: "Alpha", registration: { repositoryPath, launchPreset: "node" } }],
    ["project.archive", { projectId: "project-a", expectedRevision: 1 }],
    ["project.restore", { projectId: "project-b", expectedRevision: 1 }],
    ["registration.attach", { projectId: "project-a", name: "Beta", repositoryPath, launchPreset: "node" }],
    ["registration.detach", { registrationId: "registration-a", expectedMappingVersion: mappingVersion }],
    ["registration.move", { registrationId: "registration-a", expectedMappingVersion: mappingVersion, destinationProjectId: "project-c" }],
  ];
  const unavailable = { ok: false, error: { category: "unavailable", status: 503, reason: "project_mutations_unavailable", retry: "none", effect: "not_started" } };

  it.each(["open", "token", "better-auth"])("registers all six in %s mode and, without project mutation options, refuses each before any effect", async mode => {
    const f = await fixture(mode), c = f.composition!;
    // A registration under project-a and an active destination, written through the store.
    const repositoryPath = join(f.root, "repository");
    const mappingVersion = await f.store.admission.run(() => {
      f.project("project-c");
      return f.store.projectCreationWriter().attach("project-a", {
        id: "registration-a", name: "Registration A", repositoryPath, selectedWorktreePath: repositoryPath, port: 41_000,
        launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js"],
      }, "fixture", iso(NOW));
    });
    const durable = () => f.store.admission.run(() => ({
      registrations: f.database.prepare("SELECT * FROM projects ORDER BY id").all(),
      projects: f.database.prepare("SELECT * FROM knowledge_projects ORDER BY id").all(),
      history: f.database.prepare("SELECT * FROM knowledge_history ORDER BY id").all(),
      audits: f.database.prepare("SELECT * FROM controller_audit_events ORDER BY id").all(),
      grants: f.database.prepare("SELECT * FROM account_grants ORDER BY rowid").all(),
    }));
    const before = await durable();
    const cases = inputs(repositoryPath, mappingVersion);
    expect(cases.map(([id]) => id)).toEqual([...projectMutationIds]);
    // The offline operator holds full authority in every mode, so each refusal is the ports' own, not an authorization answer.
    const offline = await c.mintOffline(() => true, {});
    if (!offline.ok) throw new Error("expected offline operator");
    const context = offline.context;
    for (const [id, input] of cases) {
      const operation = c.registry.get(id);
      expect(operation?.kind, id).toBe("mutation");
      expect(operation?.excludedListeners, id).toEqual(["worker"]);
      for (const listener of ["api", "mcp", "unix", "offline"] as const) expect(c.registry.availableOn(id, listener), `${id} ${listener}`).toBe(true);
      expect(c.registry.availableOn(id, "worker"), id).toBe(false);
      expect(await c.runner.run(operation as unknown as Operation<unknown, unknown, object>, context, input), id).toEqual(unavailable);
    }
    expect(await durable()).toEqual(before);
  });

  it("checks configured project mutation options at composition and registers the six over them", async () => {
    const f = await fixture("open");
    const configured = {
      acquireRegistration: async () => null, changed: () => undefined, registrationSettled: () => true, registrationDetached: () => undefined,
    } as unknown as ConfiguredProjectMutationOptions;
    const built = f.build({ projectMutations: configured });
    for (const id of projectMutationIds) expect(built.registry.get(id)?.kind, id).toBe("mutation");
    expect(built.registry.ids()).toEqual(f.composition!.registry.ids());
    expect(built.registry.ids()).toHaveLength(151);
    // Both runtime hooks are required on configured options; a missing or non-function one fails the composition.
    for (const projectMutations of [
      { ...configured, registrationSettled: undefined }, { ...configured, registrationDetached: undefined },
      { ...configured, registrationSettled: true }, { ...configured, registrationDetached: "cleanup" }, null,
    ]) {
      expect(() => buildOperationsRuntime({ ...f.options, projectMutations: projectMutations as unknown as ConfiguredProjectMutationOptions }),
        JSON.stringify(projectMutations)).toThrow(TypeError);
    }
    // The ports' own checks still apply beneath.
    for (const projectMutations of [{ ...configured, acquireRegistration: undefined }, { ...configured, changed: "notify" }]) {
      expect(() => buildOperationsRuntime({ ...f.options, projectMutations: projectMutations as unknown as ConfiguredProjectMutationOptions })).toThrow(TypeError);
    }
  });
});

describe("project wait composition (D3-3c)", () => {
  type Built = ReturnType<Awaited<ReturnType<typeof fixture>>["build"]>;
  const waitOf = (c: Built) => {
    const operation = c.registry.get("project.wait");
    expect(operation?.kind).toBe("stream");
    return operation as unknown as StreamOperation<unknown, unknown, object>;
  };
  /** Opens one `project.wait` stream on the runner, failing the test on a refused opening. */
  const open = async (c: Built, context: AuthenticationContext, input: Record<string, unknown>) => {
    const opened = await c.runner.stream(waitOf(c), context, input);
    if (!opened.ok) throw new Error(`wait refused: ${opened.error.reason}`);
    return opened.events;
  };
  /** The first answer to a never-issued cursor: an immediate event with the composition's epoch and a fresh cursor. */
  const observe = async (c: Built, context: AuthenticationContext) => {
    const events = await open(c, context, { projectId: "project-a", cursor: "never-issued", timeoutMs: 1_000 });
    const first = await events.next();
    await events.return?.();
    if (first.done || !("event" in first.value)) throw new Error(`expected an immediate answer: ${JSON.stringify(first)}`);
    return first.value.event as { projectId: string; epoch: string; cursor: string; changed: boolean };
  };

  it("registers the wait once over the shared runner, which releases waits as it releases queries", async () => {
    const f = await fixture("open"), c = f.composition!;
    expect(c.registry.ids().filter(id => id === "project.wait")).toEqual(["project.wait"]);
    expect(typeof c.runner.waitRelease).toBe("function");
    expect(typeof c.runner.queryRelease).toBe("function");
    for (const listener of ["api", "mcp", "unix"] as const) expect(c.registry.availableOn("project.wait", listener), listener).toBe(true);
    for (const listener of ["worker", "offline"] as const) expect(c.registry.availableOn("project.wait", listener), listener).toBe(false);
  });

  it("refuses a malformed wait pool at composition and accepts the controller's pool type", async () => {
    const f = await fixture("open");
    const projectReads = f.options.projectReads;
    for (const waitPool of [null, {}, { epoch: "epoch" }, { openProject: () => "busy" }, { epoch: 1, openProject: () => "busy" },
      { epoch: "epoch", openProject: "open" }]) {
      expect(() => f.build({ projectReads: { ...projectReads, waitPool: waitPool as never } }), JSON.stringify(waitPool)).toThrow(TypeError);
    }
    expect(f.build({ projectReads: { ...projectReads, waitPool: new StatusWaitPool() } }).registry.ids()).toEqual(f.composition!.registry.ids());
  });

  it("waits in the given pool, sharing its epoch and counts, and leaves another composition's pool alone", async () => {
    const f = await fixture("open");
    const pool = new StatusWaitPool(), other = new StatusWaitPool();
    const openProject = vi.spyOn(pool, "openProject"), otherOpen = vi.spyOn(other, "openProject");
    const shared = f.build({ projectReads: { ...f.options.projectReads, waitPool: pool } });
    const separate = f.build({ projectReads: { ...f.options.projectReads, waitPool: other } });
    const context = await f.context(none(), null, "unix");
    try {
      // Positive control: the answer carries the given pool's epoch. Negative controls: neither a separate pool nor the
      // fixture's default composition shares it.
      const observed = await observe(shared, context);
      expect(observed).toMatchObject({ projectId: "project-a", epoch: pool.epoch, changed: true });
      expect((await observe(separate, context)).epoch).toBe(other.epoch);
      const defaulted = await observe(f.composition!, context);
      expect(defaulted.epoch).not.toBe(pool.epoch);
      expect(defaulted.epoch).not.toBe(other.epoch);
      // Two compositions without a pool each get their own.
      expect((await observe(f.build(), context)).epoch).not.toBe(defaulted.epoch);
      openProject.mockClear(); otherOpen.mockClear();
      // Without a change the wait holds one project slot of the given pool until the consumer ends it.
      const events = await open(shared, context, { projectId: "project-a", cursor: observed.cursor, timeoutMs: 20_000 });
      const pending = events.next();
      await vi.waitFor(() => expect(openProject).toHaveBeenCalledTimes(1));
      expect(openProject).toHaveBeenCalledWith("project-a", expect.any(String));
      expect(pool.diagnostics()).toMatchObject({ waiters: 1, projectWaiters: 1, legacyWaiters: 0 });
      expect(other.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0 });
      expect(otherOpen).not.toHaveBeenCalled();
      expect(await events.return?.()).toEqual({ done: true, value: undefined });
      expect(await pending).toMatchObject({ done: true });
      await vi.waitFor(() => expect(pool.diagnostics()).toMatchObject({ waiters: 0, projectWaiters: 0, samplerTimers: 0 }));
    } finally {
      pool.close(); other.close();
    }
  });
});

describe("provider account operations (D3-1d)", () => {
  /** The thrown value's `reason`, or the value itself when it is no operation error. */
  const outcome = (call: () => void): unknown => {
    try { call(); return "ok"; } catch (error) { return error instanceof OperationError ? error.reason : error; }
  };

  it("decides on the provider's actual borrow only, outside a transaction at commit and inside one at recheck", async () => {
    const f = await fixture("better-auth"), decision = f.composition!.runtime.providerDecision!;
    const storage = f.store.authenticationProviderStorage();
    // Strict admission refuses this read anywhere but an admitted phase or the borrow's controller operation.
    const decide = vi.fn(() => { f.store.getAuthenticationPolicy(); });
    expect(typeof decision).toBe("function");
    expect(outcome(() => decision("commit", decide))).toBe("provider_borrow_inactive");
    expect(outcome(() => decision("recheck", decide))).toBe("provider_borrow_inactive");
    expect(outcome(() => decision("bogus" as never, decide))).toBe("provider_decision_phase");
    expect(await f.store.admission.run(() => outcome(() => decision("commit", decide)))).toBe("provider_borrow_inactive");
    expect(decide).not.toHaveBeenCalled();
    const failure = new Error("synthetic refusal");
    const seen: unknown[] = [];
    await storage.borrow(async () => {
      seen.push(outcome(() => decision("commit", decide)));
      seen.push(outcome(() => decision("recheck", decide)));
      storage.runControllerOperation(() => f.database.transaction(() => {
        seen.push(outcome(() => decision("commit", decide)));
        seen.push(outcome(() => decision("recheck", decide)));
      })());
      // What `decide` throws comes back unchanged.
      seen.push(outcome(() => decision("commit", () => { throw failure; })));
    });
    expect(seen).toEqual(["ok", "provider_transaction_state", "provider_transaction_state", "ok", failure]);
    expect(seen[4]).toBe(failure);
    expect(decide).toHaveBeenCalledTimes(2);
    // After the borrow ended its decisions are closed again.
    expect(outcome(() => decision("commit", decide))).toBe("provider_borrow_inactive");
    expect(decide).toHaveBeenCalledTimes(2);
  });

  it("registers enrollment and recovery without a provider port, answering provider_unavailable before anything else", async () => {
    const f = await fixture("better-auth"), c = f.composition!;
    const context = await f.context(none(), null, "unix");
    const mutation = (registry: typeof c.registry, id: string) => {
      const operation = registry.get(id);
      expect(operation?.kind).toBe("mutation");
      return operation as unknown as Operation<unknown, unknown, object>;
    };
    const enroll = mutation(c.registry, "account.enroll"), recover = mutation(c.registry, "account.recover");
    const unavailable = { ok: false, error: { category: "unavailable", status: 503, reason: "provider_unavailable", retry: "none", effect: "not_started" } };
    expect(await c.runner.run(enroll, context, { accountId: "hana", email: "hana@example.org", name: "Hana", password: "Correct horse battery 1" }))
      .toEqual(unavailable);
    expect(await c.runner.run(recover, context, { accountId: "hana", newPassword: "Correct horse battery 1" })).toEqual(unavailable);
    // An explicit null is the same; a port given here is the one both operations call.
    const port = { enroll: vi.fn(async () => undefined), recover: vi.fn(async () => undefined) };
    const withNull = f.build({ accountProvider: null });
    expect(await withNull.runner.run(mutation(withNull.registry, "account.recover"), context, { accountId: "hana", newPassword: "Correct horse battery 1" }))
      .toEqual(unavailable);
    const withPort = f.build({ accountProvider: port });
    const refused = await withPort.runner.run(mutation(withPort.registry, "account.enroll"), context,
      { accountId: "hana", email: "hana@example.org", name: "Hana", password: "Correct horse battery 1" });
    // The port resolved without either hook: the handler cannot know what it did.
    expect(refused).toMatchObject({ ok: false, error: { category: "outcome_unknown", reason: "commit_point_not_declared", effect: "unknown" } });
    expect(port.enroll).toHaveBeenCalledTimes(1); expect(port.recover).not.toHaveBeenCalled();
  });
});

it("keeps the old guard's errors, precedence and configuration-read throws", () => {
  const state = { maintenance: false, stopping: false, configuration: false };
  const configurationRestartRequired = vi.fn(() => state.configuration);
  const policy = createControllerOperationEligibility({ maintenance: () => state.maintenance, stopping: () => state.stopping,
    configurationRestartRequired, runtime: () => ({ isSessionAuthorityEligible: () => true }) });
  expect(() => policy.guard()).not.toThrow();
  state.maintenance = true; configurationRestartRequired.mockClear();
  expect(() => policy.guard()).toThrowError(expect.objectContaining({ code: "maintenance", message: "Controller provider administration is in maintenance." }));
  expect(configurationRestartRequired).not.toHaveBeenCalled();
  state.maintenance = false; state.stopping = true;
  expect(() => policy.guard()).toThrowError(expect.objectContaining({ code: "maintenance" }));
  state.stopping = false; state.configuration = true;
  expect(() => policy.guard()).toThrowError(expect.objectContaining({ code: "provider_configuration_restart_required", message: "Provider configuration requires a new owner boot." }));
  const original = new Error("configuration read failed");
  configurationRestartRequired.mockImplementation(() => { throw original; });
  expect(() => policy.guard()).toThrow(original);
  expect(policy.providerSessionEligible()).toBe(false);
});

it("fails closed on thenables and throws in every eligibility input", () => {
  const inputs = { maintenance: () => false, stopping: () => false, configurationRestartRequired: () => false,
    runtime: () => ({ isSessionAuthorityEligible: () => true }) };
  for (const key of ["maintenance", "stopping", "configurationRestartRequired", "runtime"] as const) {
    for (const value of [() => Promise.reject(new Error("synthetic")), () => { throw new Error("synthetic"); }]) {
      const policy = createControllerOperationEligibility({ ...inputs, [key]: value } as typeof inputs);
      expect(policy.providerSessionEligible()).toBe(false);
    }
  }
  const policy = createControllerOperationEligibility({ ...inputs, runtime: () => ({ isSessionAuthorityEligible: () => Promise.resolve(true) as never }) });
  expect(policy.providerSessionEligible()).toBe(false);
});

it("retains configuration receipts without literals in SQLite or its copy and rejects replay after loss of secrets", async () => {
  const f = await fixture("better-auth");
  const registrationId = "reg-test";
  const path = "/repo";
  const git = new SystemGitWorktreeReader(), processes = new ProcessManager();
  const list = vi.spyOn(git, "listTrees").mockResolvedValue([
    { path, head: "0".repeat(40), shortHead: "0000000", branch: null, detached: true, locked: false, prunable: false },
  ]);
  const agent = await f.store.admission.run(() => {
    f.store.projectCreationWriter().attach("project-a", {
      id: registrationId, name: "Example", repositoryPath: path, selectedWorktreePath: path, port: 4100,
      launchPreset: "node", godotWeb: null, executable: "node", args: [],
    }, "fixture", iso(NOW));
    const agent = f.agent();
    f.grant("agent", "reader", "project-a");
    f.grant("agent", "secrets", "project-a");
    f.store.writeConfiguration({ operation: "config.environment_structure_set", input: { registrationId, variableNames: ["SECRET"] } },
      "fixture", () => {});
    return agent;
  });
  const retention = await initializeOperationRetention({ store: f.store, logs: f.options.logs, now: f.options.now });
  const service = new ControlService(f.store, git, processes);
  const c = f.build({ retention, runtimeLifecycle: { service, git, processes } });
  const operation = c.registry.get("config.environment_values_set");
  if (operation?.kind !== "mutation") throw new Error("Missing environment operation");
  const minted = await c.mint("mcp", presentedBearer(agent.secret), null, {});
  if (!minted.ok) throw new Error("Missing agent");
  const literal = "config_fixture_literal_129837";
  const save = () => c.runner.run(operation, minted.context, { registrationId, values: { SECRET: literal } }, { idempotencyKey: "env-secret" });
  const receipt = { registrationId, revision: 2, name: "default", variableNames: ["SECRET"] };
  expect(await save()).toEqual({ ok: true, value: receipt, replayed: false });
  expect(await save()).toEqual({ ok: true, value: receipt, replayed: true });
  const image = await f.store.admission.run(() => {
    const row = f.database.prepare("SELECT * FROM operation_idempotency WHERE idempotency_key='env-secret'").get() as { result_json: string };
    expect(JSON.parse(row.result_json)).toEqual(receipt);
    expect(JSON.stringify(row)).not.toContain(literal);
    f.database.prepare("DELETE FROM account_grants WHERE account_id='agent' AND role='secrets'").run();
    return f.database.serialize();
  });
  expect(await save()).toEqual({ ok: false, error: { category: "forbidden", status: 403, reason: "permission_denied", retry: "none", effect: "not_started" } });
  expect(list).toHaveBeenCalledOnce();
  const copyPath = join(f.root, "configuration-copy.sqlite");
  writeFileSync(copyPath, image, { mode: 0o600 });
  const copy = unmanagedFixtureDatabase(copyPath, { readonly: true });
  try {
    // The development profile and its selected runtime environment are the intended storage.
    const source = copy.prepare("SELECT environment_json, environment_profiles_json FROM projects WHERE id=?").get(registrationId);
    expect(JSON.stringify(source)).toContain(literal);
    expect(JSON.stringify(copy.prepare("SELECT * FROM operation_idempotency").all())).not.toContain(literal);
    const audit = copy.prepare("SELECT * FROM audit_events WHERE project_id=?").all(registrationId);
    expect(audit).toContainEqual(expect.objectContaining({ event_type: operation.id, actor: "account:agent" }));
    expect(JSON.stringify(audit)).not.toContain(literal);
  } finally { copy.close(); }
});
