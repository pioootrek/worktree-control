import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAuthCommand, type AuthCommandDependencies } from "@/cli/auth-management";
import { runAccountCommand, SessionDescribeError, type AccountCommandDependencies } from "@/cli/session-describe";
import { createAuthenticationAdministration } from "@/server/bootstrap/authentication-administration";
import { initializeOperationRetention } from "@/server/bootstrap/operation-retention";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { acquireControllerLock } from "@/server/controller-lock";
import { listenAdminSocket, type AdminSocketServer } from "@/server/admin-socket";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { AuthenticationService, loadAuthenticationProvider, type AuthenticationProviderRuntime, type ProviderFactorOptions } from "@/server/modules/authentication";
import { resolveAppPaths } from "@/server/paths";
import type { PublicOperationError } from "@/shared/contracts/operations";
import type { ProofFaultInjection } from "../src/index";
import { disableSeededAccount, seedHuman } from "./account-seeds";
import { ISSUANCE, ORIGIN, PROVIDER_ENTRY, readyIssuance, type SESSION_POLICY } from "./fixture";

export function cliFixture() {
  const root = mkdtempSync(join(tmpdir(), "provider-cli-")), paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  let sequence = 0;
  const input = (body: unknown) => {
    const path = join(root, `input-${++sequence}.json`);
    writeFileSync(path, JSON.stringify(body), { mode: 0o600 }); return ["--input-file", path];
  };
  /** `auth provider ...`: status, configure and the retired-command negative controls. */
  const run = async (args: string[], dependencies: AuthCommandDependencies = {}) => {
    const lines: string[] = [];
    await runAuthCommand(["provider", ...args], paths, { ...dependencies, write: line => lines.push(line) });
    if (lines.length !== 1) throw new Error("Expected one sanitized CLI result.");
    return JSON.parse(lines[0]) as Record<string, unknown>;
  };
  /**
   * `account ...` (D3-1d) through the real `runAccountCommand`, lock-first: the
   * private socket's operations mount while a controller holds the lock,
   * otherwise the offline runner under the lock. Arguments are the verb's, e.g.
   * `["enroll", id, ...input({ email, name, password })]`; the fixture's data and
   * state directories are appended. Resolves with the one decoded DTO. An
   * operation refusal, thrown by the command or written once to its error
   * output, rejects as `SessionDescribeError` (`.error.reason`, `.error.effect`);
   * a disposal fault (`ProviderAdminError`) and any other failure are rethrown.
   */
  const account = async (args: string[], dependencies: AccountCommandDependencies = {}): Promise<Record<string, unknown>> => {
    const lines: string[] = [], errors: string[] = [];
    await runAccountCommand([...args, "--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory],
      { write: line => { lines.push(line); }, reportError: line => { errors.push(line); } }, undefined, dependencies);
    if (errors.length > 0) {
      if (errors.length !== 1 || lines.length !== 0) throw new Error("Expected one sanitized CLI refusal.");
      throw new SessionDescribeError((JSON.parse(errors[0]!) as { error: PublicOperationError }).error);
    }
    if (lines.length !== 1) throw new Error("Expected one sanitized CLI result.");
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  const configure = (origin = ORIGIN, kind: "generate" | "preserve" = "generate", source = PROVIDER_ENTRY) => {
    // The checkout deliberately permits group writes. Trust a private entry; transitive code
    // remains the actual pinned fixture module (the loader is not a dependency-tree sandbox).
    const entry = join(root, `provider-${++sequence}.mjs`);
    writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(source)};`, { mode: 0o600 });
    return run(["configure", ...input({ module: entry, origin, signingSecret: { kind } })]);
  };
  /**
   * `auth mode set better-auth` offline, through the real `runAuthCommand`: it
   * loads the configured production provider under the lock, checks that
   * account mode is ready, selects it and disposes. Configure first; while a
   * controller holds the lock there is no offline selection.
   */
  const enableAccounts = async () => {
    const lines: string[] = [];
    await runAuthCommand(["mode", "set", "better-auth"], paths, { write: line => lines.push(line) });
    if (lines.length !== 1) throw new Error("Expected one sanitized CLI result.");
    return JSON.parse(lines[0]!) as Record<string, unknown>;
  };
  // The first human comes from the account.create writer under the controller lock, as the
  // offline operator would create it; provider administration has no account writer (D3-1a).
  // Also the holder of the legacy membership helpers outside a running controller (legacy-memberships.ts).
  const offline = async <T>(write: (store: SqliteStateStore) => T | Promise<T>) => {
    const lock = acquireControllerLock(paths.controllerLockPath), store = new SqliteStateStore(paths.databasePath);
    try { return await write(store); } finally { await store.closeAfterDrain(); lock.release(); }
  };
  const create = () => offline(store => seedHuman(store));
  /** account.disable's writer, as the trusted operator runs it. */
  const disable = (id: string) => offline(store => disableSeededAccount(store, id));
  return { root, paths, input, run, account, configure, enableAccounts, offline, create, disable, remove: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A controller owner on the fixture's directories, composed as production
 * composes it: one provider administration, operation retention, the
 * operations runtime with that administration's session authority and
 * `accountProviderPort()`, and the private socket that mounts both the
 * operations routes and the provider administration's own commands.
 *
 * `mode` is the active (boot) mode, `better-auth` by default. It is selected
 * offline before this owner exists, through the real `auth mode set` with the
 * production loader, so the injected test loader below still loads lazily, at
 * most once, on the first provider request. `open` and `token` are for
 * negative controls: account operations answer `accounts_not_enabled` there.
 */
export async function onlineCliFixture(options: { faults?: ProofFaultInjection; mode?: "open" | "token" | "better-auth"; onInvalidation?: () => void;
  factors?: ProviderFactorOptions; sessionPolicy?: typeof SESSION_POLICY;
  beforeProviderTransaction?: () => void;
  beforeLoad?: () => Promise<void>; afterLoad?: () => Promise<void>; drainTimeoutMs?: number; storeOptions?: ConstructorParameters<typeof SqliteStateStore>[2] } = {}) {
  const mode = options.mode ?? "better-auth";
  const f = cliFixture(); await f.configure(); const principalId = await f.create();
  const token = await f.offline(store => {
    const setup = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
    const issued = setup.generateToken("fixture").token;
    if (mode !== "better-auth") setup.setMode(mode, "fixture");
    return issued;
  });
  if (mode === "better-auth") await f.enableAccounts();
  const lock = acquireControllerLock(f.paths.controllerLockPath), store = new SqliteStateStore(f.paths.databasePath, undefined, options.storeOptions);
  const authentication = new AuthenticationService(store);
  store.requireAdmission();
  let maintenance = false, runtime: AuthenticationProviderRuntime | undefined, loads = 0;
  const lifetimes: Array<ReturnType<typeof setInterval>> = [];
  const administration = createAuthenticationAdministration({ store, dataDirectory: f.paths.dataDirectory, authentication,
    actor: "local-admin", maintenance: () => maintenance, onInvalidation: options.onInvalidation,
    drainTimeoutMs: options.drainTimeoutMs,
    holdLifetime: () => { const timer = setInterval(() => {}, 60_000); lifetimes.push(timer); return () => clearInterval(timer); },
    loadProvider: async input => {
      loads++; await options.beforeLoad?.();
      await readyIssuance(store, options.sessionPolicy);
      const storage = !options.beforeProviderTransaction ? input.storage : { ...input.storage, createProviderConnection: () => {
        const connection = input.storage.createProviderConnection();
        return { ...connection, prepare(sql: string) {
          const statement = connection.prepare(sql);
          return { ...statement, run(parameters: Parameters<typeof statement.run>[0]) {
            if (/^begin(?: immediate)?$/i.test(sql.trim())) input.storage.runControllerOperation(() => options.beforeProviderTransaction?.());
            return statement.run(parameters);
          } };
        } };
      } };
      runtime = await loadAuthenticationProvider({ ...input, storage, ...ISSUANCE, ...options.sessionPolicy, options: { ...input.options, faultInjection: options.faults, factors: options.factors } as typeof input.options });
      await options.afterLoad?.(); return runtime;
    } });
  const logLines: string[] = [], logs = { controller: (event: string) => { logLines.push(event); } };
  // Once per opened store, before the runtime and any listener, as the controller does.
  const retention = await initializeOperationRetention({ store, now: Date.now, logs, excludedRoots: [f.paths.knowledgeAttachmentDirectory] });
  if (!retention) throw new Error(`Operation retention is unavailable: ${JSON.stringify(logLines)}`);
  // Set once, when the socket listens. The listener check may run before then, so it reads this holder,
  // never a binding that is not yet initialized.
  const socket: { current?: AdminSocketServer } = {};
  const operations = buildOperationsRuntime({ store, activeMode: authentication.mode(), now: Date.now, logs, retention,
    eligibility: administration, provider: administration.operationSessionAuthority(), accountProvider: administration.accountProviderPort(),
    requestBudget: administration.requestBudget,
    projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
    listeners: { unix: () => socket.current?.server.listening === true } });
  // The runner copied the fingerprint key; nothing outside it keeps the key's bytes.
  retention.fingerprintKey.fill(0);
  const admin = await listenAdminSocket(f.paths.adminSocketPath, body => administration.execute(body), operations);
  socket.current = admin;
  const run = <T>(operation: () => T) => store.admission.run(operation);
  const close = async () => { maintenance = true; await admin.close(); await administration.dispose(); await store.closeAfterDrain(); lock.release(); f.remove(); };
  const remove = () => { for (const timer of lifetimes) clearInterval(timer); f.remove(); };
  return { ...f, remove, principalId, store, authentication, administration, operations, admin, lock, token, runCore: run,
    create: () => run(() => seedHuman(store)), disable: (id: string) => run(() => disableSeededAccount(store, id)),
    runtime: () => { if (!runtime) throw new Error("Provider has not loaded."); return runtime; },
    loads: () => loads, maintenance: () => { maintenance = true; }, close };
}

export type OnlineCliFixture = Awaited<ReturnType<typeof onlineCliFixture>>;
