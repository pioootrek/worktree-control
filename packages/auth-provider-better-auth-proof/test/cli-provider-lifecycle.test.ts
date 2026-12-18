import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionDescribeError } from "@/cli/session-describe";
import { createControllerShutdown } from "@/server/bootstrap/controller-shutdown";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { OperationError, type AccountProviderHooks } from "@/server/modules/operations";
import { accountId, type PublicOperationError } from "@/shared/contracts/operations";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { Client, HUMAN_EMAIL, HUMAN_PASSWORD, count, readCommitted } from "./fixture";
import { onlineCliFixture, type OnlineCliFixture } from "./cli-provider-fixture";
import { gate } from "./strict-fixture";
import type { ProofFaultInjection } from "../src/index";
import type { OwnedSqliteDatabase } from "@/server/infrastructure/sqlite";

afterEach(() => vi.restoreAllMocks());
const enrollment = { email: HUMAN_EMAIL, name: "Human", password: HUMAN_PASSWORD };
const recovered = (path: string) => readCommitted(path, db => db.prepare("SELECT event_type FROM controller_audit_events").all())
  .filter(row => (row as { event_type: string }).event_type === "authentication.provider.password_recovered");
/** The public error of an operation refusal; anything else (a success, another failure) fails the test. */
const refusal = (pending: Promise<unknown>): Promise<PublicOperationError> => pending.then(
  () => { throw new Error("Expected an operation refusal."); },
  (error: unknown) => { if (!(error instanceof SessionDescribeError)) throw error; return error.error; });
function shutdownFor(f: OnlineCliFixture, closeDatabase = () => f.store.closeAfterDrain()) {
  return createControllerShutdown({ service: { closeAdmission: f.maintenance, shutdown: closeDatabase }, stopping() {},
    userSchedules: undefined, backups: { close() {} }, remoteVerification: null, mcp: null,
    controller: { close() {} }, adminSocket: f.admin, authenticationProvider: f.administration,
    removeServiceAccess() {}, controllerLock: f.lock });
}
function assertOwned(f: OnlineCliFixture) {
  expect(existsSync(f.paths.controllerLockPath)).toBe(true); expect(existsSync(`${f.paths.databasePath}.owner.lock`)).toBe(true);
  expect(() => new SqliteStateStore(f.paths.databasePath)).toThrow();
}
/** The port's own refusal after shutdown: well-formed hooks, which it must never call. */
async function assertPortRefused(f: OnlineCliFixture) {
  const commit = vi.fn(), recheck = vi.fn();
  const hooks: AccountProviderHooks = { author: { principalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_socket" }, revision: "0".repeat(32), commit, recheck };
  const port = f.administration.accountProviderPort();
  for (const call of [() => port.recover({ accountId: accountId(f.principalId), newPassword: "fixture-refused-after-shutdown", factors: "preserve" }, hooks),
    () => port.enroll({ accountId: accountId(f.principalId), email: "late@fixture.invalid", name: "Late", password: "fixture-refused-after-shutdown" }, hooks)]) {
    const error = await call().then(() => undefined, (thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(OperationError); expect(error).toMatchObject({ category: "unavailable", reason: "provider_unavailable" });
  }
  expect(commit).not.toHaveBeenCalled(); expect(recheck).not.toHaveBeenCalled();
}

describe("actual CLI/admin lifetime and ownership", () => {
  it.each([false, true])("joins accepted real recovery before shutdown and retains owners when disposal fails=%s", async fail => {
    const faults: ProofFaultInjection = {}, f = await onlineCliFixture({ faults });
    const entered = gate(), resume = gate();
    let closing: Promise<void> | undefined;
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      const c = new Client(f.runtime(), "198.19.2.1"); await c.signIn();
      faults.beforeRecoveryCommit = async () => { entered.open(); await resume.opened; };
      if (fail) faults.afterDispose = async () => { throw new Error("sentinel-disposal"); };
      const closeDatabase = vi.fn(() => f.store.closeAfterDrain()), dispose = vi.spyOn(f.administration, "dispose");
      const shutdown = shutdownFor(f, closeDatabase);
      const effect = refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: "fixture-shutdown-new-password" })]));
      // Past both decision points: shutdown can no longer stop the change, only join it.
      await entered.opened; closing = shutdown(); const outcome = closing.catch(error => error);
      expect(shutdown()).toBe(closing);
      await vi.waitFor(() => expect(f.admin.server.listening).toBe(false));
      expect(dispose).not.toHaveBeenCalled(); expect(closeDatabase).not.toHaveBeenCalled(); assertOwned(f);
      resume.open();
      // The recovery committed; the answer, released only to an eligible controller, says so and nothing more.
      expect(await effect).toMatchObject({ reason: "release_not_eligible", effect: "committed" });
      expect(count(f.paths.databasePath, "authentication_ba_session")).toBe(0); expect(recovered(f.paths.databasePath)).toHaveLength(1);
      if (fail) {
        expect(await outcome).toBeInstanceOf(AggregateError); expect(dispose).toHaveBeenCalledOnce(); expect(closeDatabase).not.toHaveBeenCalled(); assertOwned(f);
        await expect(shutdown()).rejects.toThrow("did not complete cleanly");
        await expect(f.administration.execute({ command: "auth-provider", action: "status" })).rejects.toMatchObject({ code: "maintenance" });
        await assertPortRefused(f);
      } else {
        expect(await outcome).toBeUndefined(); expect(dispose).toHaveBeenCalledOnce(); expect(closeDatabase).toHaveBeenCalledOnce();
        expect(existsSync(f.paths.controllerLockPath)).toBe(false); expect(existsSync(`${f.paths.databasePath}.owner.lock`)).toBe(false);
      }
    } finally {
      resume.open(); await closing?.catch(() => {}); await f.admin.close();
      // Injected dispose fault happens AFTER actual Kysely destroy; finite fixture owns cleanup.
      await f.store.closeAfterDrain(); f.lock.release(); f.remove();
    }
  });

  it("drains accepted initialization after the real client disconnects, then refuses its effect without a write", async () => {
    const entered = gate(), resume = gate(), f = await onlineCliFixture({ beforeLoad: async () => { entered.open(); await resume.opened; } });
    let closing: Promise<void> | undefined;
    try {
      const body = JSON.stringify({ accountId: f.principalId, ...enrollment });
      const req = httpRequest({ socketPath: f.paths.adminSocketPath, path: "/api/operations/account.enroll", method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } });
      req.on("error", () => {});
      req.end(body);
      await entered.opened; req.destroy();
      const closeDatabase = vi.fn(() => f.store.closeAfterDrain());
      closing = shutdownFor(f, closeDatabase)();
      await vi.waitFor(() => expect(f.admin.server.listening).toBe(false));
      expect(closeDatabase).not.toHaveBeenCalled(); assertOwned(f);
      resume.open(); await closing;
      expect(f.loads()).toBe(1); expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0);
      expect(count(f.paths.databasePath, "authentication_provider_subjects")).toBe(0);
      expect(existsSync(f.paths.controllerLockPath)).toBe(false); expect(existsSync(`${f.paths.databasePath}.owner.lock`)).toBe(false);
    } finally { resume.open(); await closing?.catch(() => {}); await f.admin.close(); await f.store.closeAfterDrain(); f.lock.release(); f.remove(); }
  });

  it("rechecks maintenance inside the actual queued recovery borrow", async () => {
    const faults: ProofFaultInjection = {}, f = await onlineCliFixture({ faults });
    const called = gate(), startBorrow = gate(), holding = gate(), releaseBorrow = gate();
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      const runtime = f.runtime(), original = runtime.recoverLocal.bind(runtime);
      vi.spyOn(runtime, "recoverLocal").mockImplementation(async (input, hooks) => { called.open(); await startBorrow.opened; return original(input, hooks); });
      const write = vi.fn(); faults.beforeRecoveryCommit = async () => { write(); };
      const recovery = refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: "fixture-queued-new-password" })]));
      await called.opened;
      const blocker = f.store.authenticationProviderStorage().borrow(async () => { holding.open(); await releaseBorrow.opened; });
      await holding.opened; startBorrow.open();
      await vi.waitFor(() => expect(f.store.admissionSnapshot().queuedProviders).toBe(1));
      f.maintenance(); releaseBorrow.open(); await blocker;
      // Refused on its borrow before the commit point; the fresh answer is the controller's ineligibility.
      expect(await recovery).toMatchObject({ reason: "release_not_eligible", effect: "not_started" }); expect(write).not.toHaveBeenCalled();
      expect(count(f.paths.databasePath, "authentication_ba_account")).toBe(1); expect(recovered(f.paths.databasePath)).toHaveLength(0);
    } finally { startBorrow.open(); releaseBorrow.open(); await f.close(); }
  });

  it("caches a failed partial load, never resets it on configure, and retains both owners on cleanup uncertainty", async () => {
    const f = await onlineCliFixture();
    try {
      const entry = fileURLToPath(new URL("./loader-fixtures/partial-dispose-throws.mjs", import.meta.url));
      await f.configure("https://controller.test", "preserve", entry);
      expect(await refusal(f.account(["enroll", f.principalId, ...f.input(enrollment)]))).toMatchObject({ reason: "provider_failed", effect: "not_started" });
      expect((await f.run(["status"])).maintenance).toBe("disposal_unconfirmed");
      const current = JSON.parse(readFileSync(join(f.paths.dataDirectory, "authentication-provider.json"), "utf8"));
      await f.run(["configure", ...f.input({ module: current.entry, origin: "https://controller.test", signingSecret: { kind: "preserve" } })]);
      expect(await refusal(f.account(["enroll", f.principalId, ...f.input(enrollment)]))).toMatchObject({ reason: "provider_failed", effect: "not_started" });
      expect(f.loads()).toBe(1); expect(count(f.paths.databasePath, "authentication_ba_user")).toBe(0);
      await expect(shutdownFor(f)()).rejects.toThrow("did not complete cleanly"); assertOwned(f);
      await expect(f.administration.dispose()).rejects.toMatchObject({ cleanupConfirmed: false });
      await assertPortRefused(f);
    } finally { await f.admin.close(); await f.store.closeAfterDrain(); f.lock.release(); f.remove(); }
  });

  it("retains owners after actual execution expiry/drain failure and never reloads the terminal provider", async () => {
    const entered = gate(), resume = gate(), faults: ProofFaultInjection = {};
    const f = await onlineCliFixture({ faults, storeOptions: { borrowTimeoutMs: 1000 }, drainTimeoutMs: 10 });
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      faults.beforeRecoveryCommit = async () => { entered.open(); await resume.opened; };
      const recovery = refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: "fixture-expiring-new-password" })]));
      await entered.opened;
      // The borrow expired past the commit point: an explicit unknown outcome, never a rollback or a success.
      expect(await recovery).toMatchObject({ category: "outcome_unknown", reason: "effect_interrupted", effect: "unknown" });
      expect((await f.run(["status"])).maintenance).toBe("failed");
      expect(await refusal(f.account(["recover", f.principalId, ...f.input({ newPassword: "fixture-expiring-new-password" })])))
        .toMatchObject({ reason: "provider_unavailable", effect: "not_started" });
      await expect(shutdownFor(f)()).rejects.toThrow("did not complete cleanly"); assertOwned(f); expect(f.loads()).toBe(1);
      expect(recovered(f.paths.databasePath)).toHaveLength(0);
    } finally {
      resume.open(); await f.admin.close(); await f.store.closeAfterDrain(); f.lock.release(); f.remove();
    }
  });

  it.each(["listener", "driver-close"] as const)("retains both owners on %s failure after actual account administration", async stage => {
    const f = await onlineCliFixture();
    try {
      await f.account(["enroll", f.principalId, ...f.input(enrollment)]);
      if (stage === "listener") vi.spyOn(f.admin, "close").mockRejectedValueOnce(new Error("sentinel-listener-close"));
      else {
        // Fault at the actual owned driver's close, after the provider has disposed.
        const owned = (f.store as unknown as { ownedDatabase: OwnedSqliteDatabase }).ownedDatabase;
        vi.spyOn(owned.database, "close").mockImplementationOnce(() => { throw new Error("sentinel-driver-close"); });
      }
      const shutdown = shutdownFor(f);
      await expect(shutdown()).rejects.toThrow("did not complete cleanly"); assertOwned(f);
      await expect(shutdown()).rejects.toThrow("did not complete cleanly");
      // After shutdown neither the account port nor the provider administration accepts new work.
      await assertPortRefused(f);
      await expect(f.administration.execute({ command: "auth-provider", action: "status" })).rejects.toMatchObject({ code: "maintenance" });
      expect(recovered(f.paths.databasePath)).toHaveLength(0);
    } finally {
      vi.restoreAllMocks(); await f.admin.close(); await f.administration.dispose(); await f.store.closeAfterDrain(); f.lock.release(); f.remove();
    }
  });
});
