import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { resolveAppPaths, type AppPaths } from "../paths";
import { directAdmission, type DatabaseAdmission } from "../database-admission";
import { AuthenticationService, type AuthenticationMode } from "../modules/authentication";
import { SqliteStateStore } from "../infrastructure/sqlite/sqlite-state-store";
import type { CoordinationRow } from "../infrastructure/sqlite/coordination-session-queries";
import { activateCoordinationSessions } from "./coordination-activation";

/*
 * D1c-1 startup activation on the real owned store of an isolated synthetic
 * installation: what the controller's start and handoff reopen do with the
 * mode `AuthenticationService.mode()` reports. Restarts are a close and a new
 * owner of the same database, as a service restart is. A stored mode choice
 * stays pending until such a restart; a mode change deletes durably, so A→B→A
 * and a legacy activation revive nothing. The refusal and its place in the
 * startup order (before every service, schedule, job and listener, inside the
 * try that closes the store and releases the lock) close the file.
 */
const ACTOR = "local-cli";
const T0 = Date.parse("2026-12-19T12:00:00.000Z");
const roots: string[] = [];
const open: SqliteStateStore[] = [];
afterEach(() => {
  for (const store of open.splice(0).reverse()) { try { store.close(); } catch { /* already closed */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function installation(): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "coordination-activation-"));
  roots.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}
/** One owner lifetime as the controller starts it: the store, its boot-mode authentication, then activation. */
async function start(paths: AppPaths) {
  const store = new SqliteStateStore(paths.databasePath);
  open.push(store);
  const authentication = new AuthenticationService(store);
  await activateCoordinationSessions(store, authentication.mode());
  return { store, authentication };
}
function stop(store: SqliteStateStore): void {
  open.splice(open.indexOf(store), 1);
  store.close();
}
/** A fresh unix operator session bound to the store's current installation and policy generation. */
function create(store: SqliteStateStore, mode: string, now = T0): CoordinationRow {
  const { installationId, policyGeneration } = store.coordinationSessions().policy();
  const row: CoordinationRow = {
    id: randomUUID(), generation: 1, verifier: "a".repeat(64), installationId, mode, policyGeneration,
    listener: "unix", actorKind: "operator", accountId: null, path: "operator_unix", credentialId: null, credentialGeneration: null,
    createdAt: now, firstUsedAt: null, lastActivityAt: null, expiresAt: now + 120_000, closedAt: null, retainUntil: null,
  };
  store.coordinationSessions().create(row, now);
  return row;
}
const read = (store: SqliteStateStore, row: CoordinationRow) => store.coordinationSessions().read(row.id);

/** A fresh token-mode installation whose installation token exists (as its first start issues it), started again. */
async function tokenInstallation() {
  const paths = installation();
  const first = await start(paths);
  first.authentication.generateToken(ACTOR);
  stop(first.store);
  return { paths, ...await start(paths) };
}

describe("coordination activation at controller start", () => {
  it("keeps sessions of the same mode, installation and policy generation across a restart", async () => {
    const { paths, store, authentication } = await tokenInstallation();
    expect(authentication.mode()).toBe("token");
    const row = create(store, "token");
    stop(store);
    const restarted = await start(paths);
    expect(restarted.authentication.mode()).toBe("token");
    expect(read(restarted.store, row)).toEqual(row);
    // A second activation in the same lifetime (or a handoff reopen in the same mode) deletes nothing either.
    await activateCoordinationSessions(restarted.store, restarted.authentication.mode());
    expect(read(restarted.store, row)).toEqual(row);
  });

  it("leaves a pending mode choice without effect until the next start activates it", async () => {
    const { paths, store, authentication } = await tokenInstallation();
    const row = create(store, "token");
    const status = authentication.setMode("open", ACTOR);
    expect(status).toMatchObject({ mode: "token", activeMode: "token", configuredMode: "open", restartRequired: true });
    expect(authentication.mode()).toBe("token");
    expect(read(store, row)).toEqual(row);
    await activateCoordinationSessions(store, authentication.mode());
    expect(read(store, row)).toEqual(row);
    stop(store);
    const restarted = await start(paths);
    expect(restarted.authentication.mode()).toBe("open");
    expect(read(restarted.store, row)).toBeNull();
  });

  it("revives nothing after the active mode changes A→B→A", async () => {
    const { paths, store, authentication } = await tokenInstallation();
    const tokenRow = create(store, "token");
    authentication.setMode("open", ACTOR);
    stop(store);
    const asOpen = await start(paths);
    expect(asOpen.authentication.mode()).toBe("open");
    expect(read(asOpen.store, tokenRow)).toBeNull();
    const openRow = create(asOpen.store, "open");
    asOpen.authentication.setMode("token", ACTOR);
    stop(asOpen.store);
    const asToken = await start(paths);
    expect(asToken.authentication.mode()).toBe("token");
    expect(read(asToken.store, tokenRow)).toBeNull();
    expect(read(asToken.store, openRow)).toBeNull();
    expect(asToken.store.coordinationSessions().counts(T0)).toEqual({ mcp: 0, other: 0 });
  });

  it("deletes every session on a legacy activation, and a later activation revives none", async () => {
    // The product reaches an activated legacy mode only from a database stored in legacy mode, which no
    // current command selects; the activation is called with that mode directly on the real store.
    const { store, authentication } = await tokenInstallation();
    const row = create(store, "token");
    await activateCoordinationSessions(store, "legacy");
    expect(read(store, row)).toBeNull();
    await activateCoordinationSessions(store, authentication.mode());
    expect(read(store, row)).toBeNull();
    expect(store.coordinationSessions().counts(T0)).toEqual({ mcp: 0, other: 0 });
  });

  it("rejects with the store's refusal and deletes nothing when the activation is refused", async () => {
    const { store } = await tokenInstallation();
    const row = create(store, "token");
    await expect(activateCoordinationSessions(store, "unknown" as AuthenticationMode)).rejects.toThrow(TypeError);
    expect(read(store, row)).toEqual(row);
  });

  it("runs the activation once inside one admission and passes a refusal through unchanged, without a retry", async () => {
    const refusal = new Error("activation refused");
    const calls: string[] = [];
    let admitted = false;
    const admission: DatabaseAdmission = {
      ...directAdmission,
      run: <T>(operation: () => T | Promise<T>): Promise<T> => {
        calls.push("admitted");
        admitted = true;
        return Promise.resolve().then(operation).finally(() => { admitted = false; calls.push("released"); });
      },
    };
    const store = {
      admission,
      coordinationSessions: () => ({
        activate: (mode: AuthenticationMode) => {
          calls.push(`activate ${mode} ${admitted ? "inside" : "outside"}`);
          throw refusal;
        },
      }),
    };
    await expect(activateCoordinationSessions(store, "open")).rejects.toBe(refusal);
    expect(calls).toEqual(["admitted", "activate open inside", "released"]);
  });
});

describe("activation in the controller's startup order (src/cli/index.ts)", () => {
  const source = readFileSync(fileURLToPath(new URL("../../cli/index.ts", import.meta.url)), "utf8");
  const call = "await activateCoordinationSessions(store, authentication.mode());";
  const at = source.indexOf(call);
  const first = (text: string) => {
    const index = source.indexOf(text);
    expect(index, text).toBeGreaterThan(-1);
    return index;
  };

  it("activates exactly once, on every start and handoff reopen, after the first-run token and the startup policy", () => {
    expect(at).toBeGreaterThan(-1);
    expect(source.indexOf("activateCoordinationSessions(", source.indexOf("activateCoordinationSessions(", at) + 1)).toBe(-1);
    // Not conditional on a retained lock: the handoff reopen (`main(controllerLock)`) runs the same line.
    const line = source.slice(source.lastIndexOf("\n", at) + 1, at);
    expect(line.trim()).toBe("");
    expect(first("store = openControllerStore(paths.databasePath, controllerLock);")).toBeLessThan(at);
    expect(first("finishBackupHandoff(paths.databasePath, handoff, store);")).toBeLessThan(at);
    expect(first("authentication = new AuthenticationService(store);")).toBeLessThan(at);
    expect(first("bootstrapInstallationToken(authentication,")).toBeLessThan(at);
    expect(first("authentication.assertStartupPolicy();")).toBeLessThan(at);
    expect(first("await main(controllerLock);")).toBeGreaterThan(at);
  });

  it("precedes every service, schedule, job, operations runtime and listener", () => {
    for (const later of [
      "new FileLogWriter(", "new BackupOperations(", "new ProcessManager(", "openRunDirectoryRoot(", "new TestJobManager(",
      "createControllerAuthentication(", "new UserSchedules(", "createRemoteVerificationRuntime(", "createGodotWebRuntime(",
      "new ControlService(", "initializeOperationRetention(", "createMcpControllerServer(", "buildOperationsRuntime(",
      "createControllerServer(", "await listen(", "listenAdminSocket(",
    ]) expect(first(later), later).toBeGreaterThan(at);
  });

  it("fails startup inside the try that closes the store and releases the lock", () => {
    const opening = source.lastIndexOf("  try {\n", at);
    expect(source.slice(opening, at)).toContain("authentication = new AuthenticationService(store);");
    const handler = source.indexOf("} catch (error) {", at);
    expect(source.slice(at, handler)).not.toContain("try {");
    const body = source.slice(handler, source.indexOf("\n  }\n", handler));
    expect(body).toContain("store.close();");
    expect(body).toContain("controllerLock.release();");
    expect(body).toContain("throw error;");
  });
});
