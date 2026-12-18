import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAuthCommand, type AuthCommandDependencies } from "@/cli/auth-management";
import { createAuthenticationAdministration } from "@/server/bootstrap/authentication-administration";
import { acquireControllerLock } from "@/server/controller-lock";
import { listenAdminSocket } from "@/server/admin-socket";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { AuthenticationService, loadAuthenticationProvider, type AuthenticationProviderRuntime, type ProviderFactorOptions } from "@/server/modules/authentication";
import { resolveAppPaths } from "@/server/paths";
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
  const run = async (args: string[], dependencies: AuthCommandDependencies = {}) => {
    const lines: string[] = [];
    await runAuthCommand(["provider", ...args], paths, { ...dependencies, write: line => lines.push(line) });
    if (lines.length !== 1) throw new Error("Expected one sanitized CLI result.");
    return JSON.parse(lines[0]) as Record<string, unknown>;
  };
  const configure = (origin = ORIGIN, kind: "generate" | "preserve" = "generate", source = PROVIDER_ENTRY) => {
    // The checkout deliberately permits group writes. Trust a private entry; transitive code
    // remains the actual pinned fixture module (the loader is not a dependency-tree sandbox).
    const entry = join(root, `provider-${++sequence}.mjs`);
    writeFileSync(entry, `export { authenticationProvider } from ${JSON.stringify(source)};`, { mode: 0o600 });
    return run(["configure", ...input({ module: entry, origin, signingSecret: { kind } })]);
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
  return { root, paths, input, run, configure, offline, create, disable, remove: () => rmSync(root, { recursive: true, force: true }) };
}

export async function onlineCliFixture(options: { faults?: ProofFaultInjection; mode?: "open" | "token"; onInvalidation?: () => void;
  factors?: ProviderFactorOptions; sessionPolicy?: typeof SESSION_POLICY;
  beforeProviderTransaction?: () => void;
  beforeLoad?: () => Promise<void>; afterLoad?: () => Promise<void>; drainTimeoutMs?: number; storeOptions?: ConstructorParameters<typeof SqliteStateStore>[2] } = {}) {
  const f = cliFixture(); await f.configure(); const principalId = await f.create();
  const lock = acquireControllerLock(f.paths.controllerLockPath), store = new SqliteStateStore(f.paths.databasePath, undefined, options.storeOptions);
  const setup = new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline");
  const token = setup.generateToken("fixture").token; setup.setMode(options.mode ?? "open", "fixture");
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
  const admin = await listenAdminSocket(f.paths.adminSocketPath, body => administration.execute(body));
  const run = <T>(operation: () => T) => store.admission.run(operation);
  const close = async () => { maintenance = true; await admin.close(); await administration.dispose(); await store.closeAfterDrain(); lock.release(); f.remove(); };
  const remove = () => { for (const timer of lifetimes) clearInterval(timer); f.remove(); };
  return { ...f, remove, principalId, store, authentication, administration, admin, lock, token, runCore: run,
    create: () => run(() => seedHuman(store)), disable: (id: string) => run(() => disableSeededAccount(store, id)),
    runtime: () => { if (!runtime) throw new Error("Provider has not loaded."); return runtime; },
    loads: () => loads, maintenance: () => { maintenance = true; }, close };
}
