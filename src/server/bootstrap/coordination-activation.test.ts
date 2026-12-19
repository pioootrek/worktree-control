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
import { COORDINATION_FIRST_USE_MS, COORDINATION_RECEIPT_MS, type CoordinationRow } from "../infrastructure/sqlite/coordination-session-queries";
import { activateCoordinationSessions } from "./coordination-activation";

/*
 * D1c-1 startup activation on the real owned store of an isolated synthetic
 * installation: what the controller's start and handoff reopen do with the
 * mode `AuthenticationService.mode()` reports. Restarts are a close and a new
 * owner of the same database, as a service restart is. A stored mode choice
 * stays pending until such a restart; a mode change deletes durably, so A→B→A
 * and a legacy activation revive nothing. Activation also deletes what has
 * expired at the clock it samples once inside its admission, so a clock set
 * back after a start revives nothing either. Every start here passes a manual
 * clock. The refusal and its place in the startup order (before every
 * service, schedule, job and listener, inside the try that closes the store
 * and releases the lock) close the file.
 */
const ACTOR = "local-cli";
const T0 = Date.parse("2026-12-19T12:00:00.000Z");
/** The manual clock of every activation unless a test sets another. */
const clock = () => T0;
const conflict = (code: string) => expect.objectContaining({ name: "CoordinationSessionConflict", code });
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
/** One owner lifetime as the controller starts it: the store, its boot-mode authentication, then activation at `now`. */
async function start(paths: AppPaths, now: () => number = clock) {
  const store = new SqliteStateStore(paths.databasePath);
  open.push(store);
  const authentication = new AuthenticationService(store);
  await activateCoordinationSessions(store, authentication.mode(), now);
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
    await activateCoordinationSessions(restarted.store, restarted.authentication.mode(), clock);
    expect(read(restarted.store, row)).toEqual(row);
  });

  it("leaves a pending mode choice without effect until the next start activates it", async () => {
    const { paths, store, authentication } = await tokenInstallation();
    const row = create(store, "token");
    const status = authentication.setMode("open", ACTOR);
    expect(status).toMatchObject({ mode: "token", activeMode: "token", configuredMode: "open", restartRequired: true });
    expect(authentication.mode()).toBe("token");
    expect(read(store, row)).toEqual(row);
    await activateCoordinationSessions(store, authentication.mode(), clock);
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
    await activateCoordinationSessions(store, "legacy", clock);
    expect(read(store, row)).toBeNull();
    await activateCoordinationSessions(store, authentication.mode(), clock);
    expect(read(store, row)).toBeNull();
    expect(store.coordinationSessions().counts(T0)).toEqual({ mcp: 0, other: 0 });
  });

  it("rejects with the store's refusal and deletes nothing when the activation is refused", async () => {
    const { store } = await tokenInstallation();
    const row = create(store, "token");
    await expect(activateCoordinationSessions(store, "unknown" as AuthenticationMode, clock)).rejects.toThrow(TypeError);
    expect(read(store, row)).toEqual(row);
    // A clock answer that is no time is refused the same way, before any deletion, even of an expired row.
    for (const bad of [Number.NaN, -1, 1.5, Number.MAX_SAFE_INTEGER]) {
      await expect(activateCoordinationSessions(store, "token", () => bad), String(bad)).rejects.toThrow(TypeError);
      expect(read(store, row)).toEqual(row);
    }
    const failure = new Error("clock unavailable");
    await expect(activateCoordinationSessions(store, "token", () => { throw failure; })).rejects.toBe(failure);
    expect(read(store, row)).toEqual(row);
  });

  it("deletes sessions expired and receipts elapsed at the start's clock, keeps the rest, and a clock set back revives none", async () => {
    const { paths, store } = await tokenInstallation();
    const sessions = () => store.coordinationSessions();
    const expiring = create(store, "token");
    const kept = create(store, "token", T0 + 1000);
    const receipt = sessions().close(create(store, "token"), T0 + 10);
    const retained = sessions().close(create(store, "token", T0 + 2000), T0 + 2000);
    stop(store);
    // The first instant both deadlines have passed: the expired row and the elapsed receipt go, the rest stay.
    const at = Math.max(expiring.expiresAt, receipt.retainUntil!);
    expect(at).toBe(T0 + 10 + COORDINATION_RECEIPT_MS);
    expect(kept.expiresAt).toBeGreaterThan(at);
    expect(retained.retainUntil!).toBeGreaterThan(at);
    const restarted = await start(paths, () => at);
    expect(read(restarted.store, expiring)).toBeNull();
    expect(read(restarted.store, receipt)).toBeNull();
    expect(read(restarted.store, kept)).toEqual(kept);
    expect(read(restarted.store, retained)).toEqual(retained);
    stop(restarted.store);
    // The clock set back to before every deadline, after the deletion and a restart: nothing deleted returns.
    const rewound = await start(paths, clock);
    const port = rewound.store.coordinationSessions();
    expect(read(rewound.store, expiring)).toBeNull();
    expect(read(rewound.store, receipt)).toBeNull();
    expect(() => port.use(expiring, T0 + 1)).toThrow(conflict("stale_row"));
    expect(() => port.close(receipt, T0 + 11)).toThrow(conflict("stale_row"));
    expect(port.counts(T0 + 2000)).toEqual({ mcp: 0, other: 1 });
    expect(read(rewound.store, retained)).toEqual(retained);
  });

  it("keeps a session one instant before its deadline at the start's clock, and deletes it at the deadline", async () => {
    const { paths, store } = await tokenInstallation();
    const row = create(store, "token");
    const receipt = store.coordinationSessions().close(create(store, "token"), T0);
    expect(receipt.retainUntil).toBe(row.expiresAt);
    stop(store);
    const before = await start(paths, () => row.expiresAt - 1);
    expect(read(before.store, row)).toEqual(row);
    expect(read(before.store, receipt)).toEqual(receipt);
    stop(before.store);
    const atDeadline = await start(paths, () => row.expiresAt);
    expect(read(atDeadline.store, row)).toBeNull();
    expect(read(atDeadline.store, receipt)).toBeNull();
    expect(row.expiresAt).toBe(T0 + COORDINATION_FIRST_USE_MS);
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
        activate: (mode: AuthenticationMode, now: number) => {
          calls.push(`activate ${mode} ${now} ${admitted ? "inside" : "outside"}`);
          throw refusal;
        },
      }),
    };
    const sampled = () => { calls.push(`clock ${admitted ? "inside" : "outside"}`); return T0; };
    await expect(activateCoordinationSessions(store, "open", sampled)).rejects.toBe(refusal);
    expect(calls).toEqual(["admitted", "clock inside", `activate open ${T0} inside`, "released"]);
  });

  it("samples the wall clock once by default", async () => {
    const seen: number[] = [];
    const store = { admission: directAdmission, coordinationSessions: () => ({ activate: (mode: AuthenticationMode, now: number) => { expect(mode).toBe("token"); seen.push(now); } }) };
    const before = Date.now();
    await activateCoordinationSessions(store, "token");
    const after = Date.now();
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeGreaterThanOrEqual(before);
    expect(seen[0]).toBeLessThanOrEqual(after);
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
