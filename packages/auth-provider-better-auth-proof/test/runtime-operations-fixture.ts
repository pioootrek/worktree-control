import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { runAccountCommand, runRoleCommand, SessionDescribeError } from "@/cli/session-describe";
import { AdminSocketStartupError, listenAdminSocket, type AdminSocketServer } from "@/server/admin-socket";
import { authenticationAdminHandler } from "@/server/authentication-admin";
import { createControllerAuthentication, CONTROLLER_AUTHENTICATION_POLICY } from "@/server/bootstrap/authentication";
import { activateCoordinationSessions } from "@/server/bootstrap/coordination-activation";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { testRunPorts } from "@/server/bootstrap/test-runs";
import { scheduleOwnerRefusal, userBackupPorts } from "@/server/bootstrap/user-backups";
import { createDevVault, vaultPorts } from "@/server/bootstrap/vault";
import { configurationFixture } from "@/server/configuration-fixture";
import { ControlService } from "@/server/control-service";
import { acquireControllerLock } from "@/server/controller-lock";
import { SystemGitWorktreeReader } from "@/server/git-worktrees";
import { createControllerServer } from "@/server/http-server";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { nullLogWriter } from "@/server/log-writer";
import { AuthenticationService } from "@/server/modules/authentication";
import { BackupOperations, backupPolicySchema, UserSchedules, userBackupPolicySchema } from "@/server/modules/backups";
import { createBoundaryDriver, type Reply } from "@/server/modules/operations/http-boundary-driver";
import type { LaunchCommandResolver } from "@/server/launch-command";
import { resolveAppPaths } from "@/server/paths";
import { ProcessManager } from "@/server/process-manager";
import type { ProjectTestCommandResolver } from "@/server/test-command";
import { TestJobManager } from "@/server/test-job-manager";
import { seedKnowledgeProject } from "./account-seeds";
import { HUMAN_PASSWORD, ORIGIN, PROVIDER_ENTRY } from "./fixture";
import { gate } from "./strict-fixture";

export type { Reply };

/**
 * Mounted provider fixture for claim, runtime and configuration operations.
 * Every account comes from account.create, every sign-in from account.enroll
 * and every project role from role.grant and role.revoke of the trusted local
 * operator on the running controller's private socket. The registration is
 * attached offline under the controller lock. The controller starts in the
 * production order. Git, preset discovery, launch command resolution and
 * the process manager's spawn are doubles. The port probe answers free.
 *
 * With `tests`, both registrations name real directories and the controller
 * owns a real finite-job queue. Its one preset runs a Node process that adds a
 * line to `marker` and then sleeps for the delay the test chose. Git listing
 * and source observation stay doubles that a test can hold (`hooks`).
 *
 * With `vault`, the controller has the DEV Vault of controller start over a
 * synthetic key file outside its data directory.
 *
 * With `exports`, it has the export schedules of controller start over one
 * target directory. `runExports` lets their interval pass.
 */
let peers = 80;
const closes: Array<() => Promise<unknown> | unknown> = [];
/** Product variables that would otherwise choose directories or credentials from the caller's environment. */
const PRODUCT_VARIABLES = ["DATA_DIR", "STATE_DIR", "TOKEN", "OWNER_TOKEN", "KNOWLEDGE_TOKEN"]
  .flatMap(name => [`WORKTREE_CONTROL_${name}`, `WORKTREE_SWITCHER_${name}`]);
beforeEach(() => { for (const name of PRODUCT_VARIABLES) vi.stubEnv(name, undefined); });
afterEach(async () => {
  try { for (const close of closes.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); vi.unstubAllEnvs(); }
});
const SESSION = "__Secure-wtc.session_token=";
/** Runtime replies must omit this marker. A config reader can separately see the launch arguments. */
export const SECRET = "sentinel-runtime-mutate-environment-claim";
export const REGISTRATION = "runtime-registration";
export const WORKTREE = "/code/runtime";
/** The second registration of a `tests` fixture. Its runs only occupy the queue. */
export const BLOCKER = "blocker-registration";
export const PRESET = "node:test";
/** Runs every registered step in reverse order, all of them even when one fails. */
function unwinder() {
  const steps: Array<() => unknown> = [];
  return {
    push(step: () => unknown) { steps.push(step); },
    async run() {
      const errors: unknown[] = [];
      for (const step of steps.splice(0).reverse()) { try { await step(); } catch (error) { errors.push(error); } }
      if (errors.length) throw new AggregateError(errors, "Fixture cleanup failed.");
    },
  };
}

export async function runtimeFixture(options: { tests?: boolean; vault?: boolean; exports?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "provider-runtime-mutate-")); closes.push(() => rmSync(root, { recursive: true, force: true }));
  const paths = resolveAppPaths(join(root, "data"), join(root, "data", "state"), { environment: {}, homeDirectory: root });
  const worktree = options.tests ? join(root, "runtime") : WORKTREE, blockerPath = join(root, "blocker"), marker = join(root, "spawned");
  if (options.tests) { mkdirSync(worktree); mkdirSync(blockerPath); }
  const vaultKey = join(root, "vault.key");
  if (options.vault) writeFileSync(vaultKey, randomBytes(32), { mode: 0o600 });

  // The operator's offline setup under the controller lock: provider configuration, the next-start selection of
  // better-auth with nothing enrolled, and one project with one registration.
  const projectId = await (async () => {
    const undo = unwinder();
    try {
      const lock = acquireControllerLock(paths.controllerLockPath); undo.push(() => lock.release());
      const store = new SqliteStateStore(paths.databasePath); undo.push(() => store.closeAfterDrain());
      const offline = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
      offline.generateToken("fixture"); offline.setMode("token", "fixture");
      const authentication = new AuthenticationService(store);
      const administration = createControllerAuthentication({ store, authentication, dataDirectory: paths.dataDirectory, actor: "local-cli" });
      undo.push(() => administration.dispose());
      const entry = join(root, "provider.mjs"); writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(PROVIDER_ENTRY)};`, { mode: 0o600 });
      await administration.execute({ command: "auth-provider", action: "configure", input: { module: entry, origin: ORIGIN, signingSecret: { kind: "generate" } } });
      await authenticationAdminHandler({ authentication, closeMcpSessions: async () => {}, disconnectEvents() {} })({ command: "mode set", value: "better-auth" });
      const parent = seedKnowledgeProject(store, "Runtime project").id;
      store.projectCreationWriter().attach(parent, {
        id: REGISTRATION, name: "runtime", repositoryPath: worktree, selectedWorktreePath: worktree, port: 7471,
        launchPreset: "node", godotWeb: null, executable: "node", args: [SECRET],
      }, "fixture", new Date().toISOString());
      if (options.tests) store.projectCreationWriter().attach(parent, {
        id: BLOCKER, name: "blocker", repositoryPath: blockerPath, selectedWorktreePath: blockerPath, port: 7472,
        launchPreset: "node", godotWeb: null, executable: "node", args: [SECRET],
      }, "fixture", new Date().toISOString());
      configurationFixture(store, REGISTRATION).profile("default", { SECRET });
      return parent;
    } finally { await undo.run(); }
  })();

  const logs = { lines: [] as string[], controller(message: string) { logs.lines.push(message); } };
  // Git discovery: one managed worktree. No status read reaches it.
  const git = new SystemGitWorktreeReader();
  vi.spyOn(git, "listTrees").mockImplementation(async (path: string) => [{ path, head: "c".repeat(40), shortHead: "ccccccc", branch: "main", detached: false, locked: false, prunable: false }]);
  const hooks: { readiness?: () => Promise<void>; list?: () => Promise<void>; observe?: () => Promise<void> } = {};
  const observation = () => ({ observedAt: new Date().toISOString(), head: "c".repeat(40), branch: "main", dirty: false,
    statusDigest: "empty", statusEntries: 0, complete: true, errorCode: null });
  let delay = 0;
  const preset = { id: PRESET, name: "test", adapter: "node" as const, timeoutMs: 5_000 };
  const testCommands = {
    discover: () => [preset],
    resolve(path: string, id: string, args: readonly string[] = []) {
      if (id !== PRESET || args.length) throw new Error("Unknown fixture command.");
      return { preset, executable: process.execPath, cwd: path, args: ["-e",
        `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "spawn\\n"); console.log(${JSON.stringify(SECRET)}); setTimeout(() => {}, ${delay})`] };
    },
  };
  if (options.tests) {
    vi.spyOn(git, "list").mockImplementation(async (path: string) => {
      await hooks.list?.();
      return [{ path, head: "c".repeat(40), shortHead: "ccccccc", branch: "main", detached: false, locked: false, prunable: false, dirty: false }];
    });
    vi.spyOn(git, "observe").mockImplementation(async () => { await hooks.observe?.(); return observation(); });
  }
  // The process manager with its spawn and stop doubled: `beforeSpawn` is the real last decision, then readiness waits on `ready`.
  const processes = new ProcessManager();
  const idle = processes.snapshot(REGISTRATION);
  let snapshot = idle;
  vi.spyOn(processes, "snapshot").mockImplementation(() => snapshot);
  vi.spyOn(processes, "statusSummary").mockImplementation(() => ({
    phase: snapshot.phase, worktreePath: snapshot.worktreePath, startedAt: snapshot.startedAt, failureCode: null, ownsProcess: snapshot.pid !== null,
  }));
  const start = vi.spyOn(processes, "start").mockImplementation(async (_project, worktreePath, beforeSpawn) => {
    beforeSpawn!();
    snapshot = { ...idle, phase: "running", pid: 4242, worktreePath, startedAt: new Date().toISOString() };
    await store!.admission.idle(async () => { await hooks.readiness?.(); });
  });
  const stop = vi.spyOn(processes, "stop").mockImplementation(async () => {
    await store!.admission.idle(async () => undefined);
    snapshot = idle;
  });
  const changed = vi.fn();
  /** Every reply a browser received: bodies and headers. */
  const seen: unknown[] = [];
  let store: SqliteStateStore | undefined;
  let server: ReturnType<typeof createControllerServer> | undefined;
  let running: ReturnType<typeof unwinder> | null = null;
  let jobs: TestJobManager | undefined;
  let service: ControlService | undefined;
  let exports: { schedules: UserSchedules; backups: BackupOperations } | undefined;
  let elapsed = 0;
  let administration: ReturnType<typeof createControllerAuthentication> | undefined;

  /** One controller start on the configured better-auth mode, in the production order. */
  const startController = async () => {
    if (running) throw new Error("The fixture controller is already running.");
    const undo = unwinder();
    try {
      const lock = acquireControllerLock(paths.controllerLockPath); undo.push(() => lock.release());
      const owned = new SqliteStateStore(paths.databasePath, undefined, { admission: "strict" }); undo.push(() => owned.closeAfterDrain());
      store = owned;
      const authentication = await owned.admission.run(() => new AuthenticationService(owned));
      // Before services and listeners, as every production start: sessions the activated mode cannot use are deleted.
      await activateCoordinationSessions(owned, authentication.mode());
      const lifetime = createControllerAuthentication({ store: owned, authentication, dataDirectory: paths.dataDirectory, actor: "local-cli" });
      administration = lifetime;
      undo.push(() => lifetime.dispose());
      expect(authentication.mode()).toBe("better-auth");
      await authentication.prepareAccountMode();
      await owned.admission.run(() => authentication.assertStartupPolicy());
      const browserAuthentication = await lifetime.prepareBrowserAuthentication({ origin: ORIGIN });
      const retention = await initializeOperationRetention({ store: owned, now: Date.now, logs, excludedRoots: [paths.knowledgeAttachmentDirectory] });
      if (!retention) throw new Error(`Operation retention is unavailable: ${JSON.stringify(logs.lines)}`);
      const commands: LaunchCommandResolver = {
        resolve: (_path, _port, _preset, tls) => ({
          preset: "node", executable: "node", args: [SECRET], portMethod: "environment",
          tls: tls ?? { mode: "off", keyPath: null, certPath: null, caPath: null },
        }),
      };
      const queue = options.tests ? await owned.admission.run(() => new TestJobManager(owned, nullLogWriter)) : undefined;
      const control = new ControlService(owned, git, processes, undefined, commands, undefined, undefined,
        options.tests ? testCommands as unknown as ProjectTestCommandResolver : undefined, queue);
      jobs = queue; service = control;
      undo.push(() => control.shutdown());
      const privateSocket: { current?: AdminSocketServer } = {};
      if (options.exports) {
        const clock = () => Date.now() + elapsed;
        const backups = new BackupOperations(backupPolicySchema.parse({ directory: join(root, "copies") }), { source: owned, databasePath: paths.databasePath, attachmentDirectory: paths.knowledgeAttachmentDirectory,
          applicationVersion: "test", estimateBytes: () => owned.backupEstimateBytes(), permitted: () => false, maintenance: () => false, manageSchedule: false, clock, admission: owned.admission });
        undo.push(() => backups.close());
        const policy = userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: [projectId], targets: [{ id: "local", directory: join(root, "exports") }], minIntervalSeconds: 60 });
        const schedules = await owned.admission.run(() => new UserSchedules(policy, backups, { refusal: scheduleOwnerRefusal(owned, () => authentication.mode()), exportDiscussions: (id, bytes) => owned.exportUserDiscussions(id, bytes), clock }));
        undo.push(() => schedules.close());
        exports = { schedules, backups };
      }
      const built = buildOperationsRuntime({ store: owned, activeMode: authentication.mode(), now: Date.now, logs, retention,
        eligibility: lifetime, provider: lifetime.operationSessionAuthority(), accountProvider: lifetime.accountProviderPort(), requestBudget: lifetime.requestBudget,
        projectReads: { placement: processes, git, waitPool: control.statusWaitPool() },
        ...(queue ? { testRuns: testRunPorts(owned, { jobs: queue, service: control, git, logs, commands: testCommands as unknown as ProjectTestCommandResolver }) } : {}),
        ...(options.vault ? { vault: vaultPorts(owned, createDevVault(owned.devVault, paths, { WORKTREE_CONTROL_DEV_VAULT_KEY_FILE: vaultKey }), changed) } : {}),
        ...(exports ? { userBackups: userBackupPorts(owned, exports.schedules) } : {}),
        configuration: {
          changed, commands,
          testCommands: { discover: () => [preset] },
        },
        runtimeLifecycle: { service: control, git, processes, changed, portInUse: async () => false },
        listeners: { api: () => http.server.listening, unix: () => privateSocket.current?.server.listening === true } });
      retention.fingerprintKey.fill(0);
      const http = createControllerServer({
        webRoot: root, host: "127.0.0.1", port: 0, accessToken: "synthetic", authentication, admission: owned.admission,
        operations: built, publicOrigin: ORIGIN, browserAuthentication,
        operationsCookieBoundary: { origin: ORIGIN, cookieBytes: CONTROLLER_AUTHENTICATION_POLICY.limits.cookieBytes } });
      undo.push(() => http.close());
      undo.push(() => lifetime.stop());
      await new Promise<void>((resolve, reject) => { http.server.once("error", reject); http.server.listen(0, "127.0.0.1", () => { http.server.off("error", reject); resolve(); }); });
      const socket = await listenAdminSocket(paths.adminSocketPath, body => lifetime.execute(body), built).catch((error: unknown) => {
        if (error instanceof AdminSocketStartupError) undo.push(() => error.owner.close());
        throw error;
      });
      privateSocket.current = socket; undo.push(() => socket.close());
      server = http;
      running = undo;
    } catch (error) {
      server = undefined;
      await undo.run().catch(() => undefined);
      throw error;
    }
  };
  const stopController = async () => { const current = running; running = null; server = undefined; await current?.run(); };
  closes.push(stopController);

  const driver = () => createBoundaryDriver({ kind: "api", localAddress: `127.0.0.${peers++}`, get server() { return server!.server; }, close: () => server!.close(),
    legacyPath: "/api/auth/get-session", acceptedCredentials: ["cookie"] });
  /** One browser with its own peer and session cookie on the real listener. */
  const browser = () => {
    const d = driver(); let cookie = `${SESSION}unresolved`;
    const headersOf = (extra: Record<string, string>, withCookie = true) =>
      ({ Host: "controller.test", Origin: ORIGIN, "Content-Type": "application/json", ...(withCookie ? { Cookie: cookie } : {}), ...extra });
    const call = async (path: string, body: unknown = {}, extra: Record<string, string> = {}, withCookie = true) => {
      const reply = await d.send({ path, body: JSON.stringify(body), headers: headersOf(extra, withCookie) }).reply;
      seen.push({ body: reply.body, headers: reply.headers });
      for (const line of reply.headers["set-cookie"] ?? []) if (line.startsWith(SESSION) && !line.startsWith(`${SESSION};`)) cookie = line.split(";")[0]!;
      return reply;
    };
    let secret: string | undefined;
    const client = {
      call,
      /** An operation with this browser's coordination session, when it opened one, and an optional idempotency key. */
      run: (operation: string, input: unknown = {}, key?: string, session = secret) => call(`/api/operations/${operation}`, input, {
        ...(session ? { "Coordination-Session": session } : {}), ...(key ? { "Idempotency-Key": key } : {}) }),
      /** The same operation as an open request that the test can destroy. */
      begin: (operation: string, input: unknown) => d.send({ path: `/api/operations/${operation}`, body: JSON.stringify(input),
        headers: headersOf(secret ? { "Coordination-Session": secret } : {}) }),
      /** coordination.open with the ordinary cookie; the secret is presented on every later `run`. */
      async open() {
        const opened = await call("/api/operations/coordination.open", {});
        expect(opened).toMatchObject({ status: 200, body: { sessionId: expect.any(String), secret: expect.any(String), expiresAt: expect.any(String) } });
        secret = opened.body.secret as string;
        return secret;
      },
      login: (address: string, password = HUMAN_PASSWORD) => call("/api/auth/sign-in/email", { email: address, password }),
      cookie: () => cookie,
    };
    return client;
  };
  /** The trusted local operator's `account` command on the private socket. */
  const account = async (...args: string[]) => {
    const lines: string[] = [], errors: string[] = [];
    await runAccountCommand([...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], { write: line => lines.push(line), reportError: line => errors.push(line) }, 2_000);
    if (errors.length || lines.length !== 1) throw new Error(`Unexpected account command output: ${JSON.stringify({ lines, errors })}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  const role = async (...args: string[]) => {
    const lines: string[] = [], errors: string[] = [];
    await runRoleCommand("role", [...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory], { write: line => lines.push(line), reportError: line => errors.push(line) }, 2_000);
    if (errors.length || lines.length !== 1) throw new Error(`Unexpected role command output: ${JSON.stringify({ lines, errors })}`);
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  const enroll = async (accountId: string, address: string) => {
    const lines: string[] = [], errors: string[] = [];
    const input = Readable.from([Buffer.from(JSON.stringify({ email: address, name: "Operator", password: HUMAN_PASSWORD }), "utf8")]);
    try {
      await runAccountCommand(["enroll", accountId, "--input-stdin", "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
        { write: line => lines.push(line), reportError: line => errors.push(line) }, undefined, { input });
    } catch (error) {
      if (error instanceof SessionDescribeError) throw new Error(`Enrollment refused: ${JSON.stringify(error.error)}`);
      throw error;
    }
    expect(errors).toEqual([]); expect(lines).toHaveLength(1);
  };
  /** Human accounts with nothing (account.create), each enrolled and signed in on its own browser. */
  const humans = async (count: number) => {
    const clients: Array<ReturnType<typeof browser> & { accountId: string; address: string }> = [];
    for (let index = 0; index < count; index += 1) {
      const accountId = ((await account("create", "human")) as { account: { accountId: string } }).account.accountId;
      const address = `operator-${accountId.slice(0, 8)}@fixture.invalid`;
      await enroll(accountId, address);
      const client = browser();
      expect((await client.login(address)).status).toBe(200);
      expect(client.cookie()).not.toBe(`${SESSION}unresolved`);
      clients.push(Object.assign(client, { accountId, address }));
    }
    return clients;
  };
  const revision = async () => ((await role("list", projectId)) as { revision: string }).revision;
  const grant = async (accountId: string, name = "operator") =>
    expect(await role("grant", projectId, accountId, name, "--expected-revision", await revision())).toMatchObject({ granted: true, changed: true });
  const revoke = async (accountId: string, name = "operator") =>
    expect(await role("revoke", projectId, accountId, name, "--expected-revision", await revision())).toMatchObject({ granted: false, changed: true });
  const slot = () => store!.admission.run(() => store!.claimSlots().readSlot(REGISTRATION, Date.now())?.claim ?? null);
  const phase = () => snapshot.phase;
  const core = <T>(work: (store: SqliteStateStore) => T | Promise<T>) => store!.admission.run(() => work(store!));
  /** Provider tables only: one statement on a connection of the provider's own borrow. */
  const sql = async (statement: string, ...parameters: unknown[]) => {
    const storage = store!.authenticationProviderStorage(), connection = storage.createProviderConnection();
    try { await storage.borrow(async () => { connection.prepare(statement).run(parameters as never); }); } finally { connection.close(); }
  };
  /** The trusted operator's `account recover`: a new password, with the factors kept or reset. */
  const recover = async (accountId: string, newPassword: string, factors: "preserve" | "reset") => {
    const errors: string[] = [];
    await runAccountCommand(["recover", accountId, "--input-stdin", "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
      { write: () => undefined, reportError: line => errors.push(line) }, undefined,
      { input: Readable.from([Buffer.from(JSON.stringify({ newPassword, factors }), "utf8")]) });
    expect(errors).toEqual([]);
  };
  /** Work on the stored database between two controller starts, under the controller lock. */
  const offline = async (work: (store: SqliteStateStore) => void) => {
    if (running) throw new Error("The fixture controller is still running.");
    const undo = unwinder();
    try {
      const lock = acquireControllerLock(paths.controllerLockPath); undo.push(() => lock.release());
      const owned = new SqliteStateStore(paths.databasePath); undo.push(() => owned.closeAfterDrain());
      work(owned);
    } finally { await undo.run(); }
  };
  /** The stored run once its owner finished with it. */
  const terminal = async (runId: string, timeout = 10_000) => {
    await vi.waitFor(async () => expect((await core(owned => owned.getTestRun(runId)))?.telemetry?.finalizedAt).toBeTruthy(), { timeout });
    return (await core(owned => owned.getTestRun(runId)))!;
  };
  /** A gate that the cleanup opens too, so a failed test never blocks the controller's shutdown. */
  const held = () => { const barrier = gate(); closes.push(barrier.open); return barrier; };
  /** Holds the one connection in a provider transaction until the returned release. */
  const holdProvider = async () => {
    const entered = gate(), barrier = held();
    const borrowed = store!.authenticationProviderStorage().borrow(async () => { entered.open(); await barrier.opened; });
    await entered.opened;
    return async () => { barrier.open(); await borrowed; };
  };
  /** Occupies the one queue slot until `release`, so that every later run stays queued. */
  const block = async () => {
    const barrier = held();
    await core(owned => {
      expect(owned.getTestQueueSettings().limit).toBe(1);
      jobs!.enqueue({ projectId: BLOCKER, actor: "local-user", sourceObservation: observation(),
        worktree: { path: blockerPath, head: "c".repeat(40), shortHead: "ccccccc", branch: "main", detached: false, locked: false, prunable: false, dirty: false },
        command: { preset, executable: process.execPath, args: ["-e", ""], cwd: blockerPath },
        environment: { environment: {}, mode: "clean", profile: "unit", inheritedServerProfile: null, variableNames: [] },
        observe: async () => { await barrier.opened; return observation(); } });
    });
    await vi.waitFor(async () => expect((await core(() => jobs!.status())).running).toBe(1));
    return barrier.open;
  };
  /** One interval passes, and every due export runs to its end. */
  const runExports = async () => { elapsed += 60_000; await core(() => exports!.schedules.tick()); await exports!.backups.drain(); };
  /** Processes started by the fixture preset. */
  const spawns = () => existsSync(marker) ? readFileSync(marker, "utf8").split("\n").length - 1 : 0;
  return { root, projectId, databasePath: paths.databasePath, startController, stopController, offline, humans, browser, grant, revoke, account, recover, slot, phase, hooks, start, stop,
    changed, seen, listTrees: vi.mocked(git.listTrees), worktree, core, sql, terminal, held, holdProvider, block, runExports, spawns, setDelay: (ms: number) => { delay = ms; },
    waiters: () => service!.statusWaitPool().diagnostics().waiters, admission: () => store!.admissionSnapshot(),
    provider: () => administration! };
}
