import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerOperationEligibility } from "@/server/bootstrap/authentication-provider-lifetime";
import { AuthenticationRequestBudget } from "@/server/bootstrap/authentication-request-budget";
import { backupOwnerPermitted, backupPorts } from "@/server/bootstrap/backups";
import { createControllerRestoreFailure, createControllerShutdown } from "@/server/bootstrap/controller-shutdown";
import { buildOperationsRuntime } from "@/server/bootstrap/operations-runtime";
import { ControlService } from "@/server/control-service";
import { acquireControllerLock } from "@/server/controller-lock";
import { createControllerServer } from "@/server/http-server";
import { AuthenticationService } from "@/server/modules/authentication";
import { BackupOperations, backupPolicySchema, RestoreOperations } from "@/server/modules/backups";
import { ProcessManager } from "@/server/process-manager";
import { executeControllerRestoreRequest } from "@/server/restore-requests";
import type { ProofFaultInjection } from "../src/index";
import { request } from "./server-request";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, strictProof } from "./strict-fixture";

// Keep the mounted operation, its ports and the owning RestoreOperations. Replace only physical
// database replacement/restart, after asserting the real owner has fully closed.
vi.mock("@/server/restore-requests", async importOriginal => ({
  ...await importOriginal<typeof import("@/server/restore-requests")>(), executeControllerRestoreRequest: vi.fn(),
}));
afterEach(() => { vi.mocked(executeControllerRestoreRequest).mockReset(); cleanupStrictRoots(); });

describe("installed restore HTTP completion to owning launch", () => {
  it.each(["finish-close", "close-finish", "already-disconnected", "pending-open", "rotated", "revoked", "cleanup-unconfirmed", "listener-unconfirmed", "execution-failed"] as const)("hands off at most once, with the authority of the launch after contention: %s", async mode => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults);
    const authentication = await f.run(() => new AuthenticationService(f.store));
    const credential = await f.run(() => authentication.generateToken("fixture"));
    const owner = { kind: "installation" } as const, activeMode = authentication.mode();
    let withdrawn = false;
    const stillPermitted = backupOwnerPermitted(f.store, () => activeMode);
    if (mode === "pending-open") await f.run(() => authentication.setMode("open", "fixture"));
    const backups = new BackupOperations(backupPolicySchema.parse({ directory: join(f.root, "copies"), uiActions: ["create", "restore"] }), {
      source: f.store, databasePath: f.path, attachmentDirectory: join(f.root, "attachments"), applicationVersion: "test",
      estimateBytes: () => f.store.backupEstimateBytes(), permitted: candidate => stillPermitted(candidate) && !withdrawn, maintenance: () => false, admission: f.store.admission,
    });
    const copy = await f.run(() => backups.create(owner, "http-copy")); await backups.drain();
    const service = new ControlService(f.store, { list: async () => [] } as never, new ProcessManager());
    const lockPath = join(f.root, "controller.lock"), controllerLock = acquireControllerLock(lockPath);
    const refused = vi.fn(), restarted = vi.fn(), exit = vi.fn(), report = vi.fn(), retainOwnership = vi.fn();
    const failed = vi.fn(createControllerRestoreFailure({ shutdown: handoff => shutdown(handoff), controllerLock, report, exit, retainOwnership }));
    let maintenance = false;
    const restart = vi.fn(async (execute: () => void) => {
      await shutdown(true);
      execute();
      restarted(); // No second controller or service is actually launched.
    });
    const restores = new RestoreOperations(backups, f.path, join(f.root, "attachments"), {
      authentication: () => f.store.getAuthenticationPolicy(), executionMode: () => activeMode, enterMaintenance: () => { maintenance = true; service.closeAdmission(); }, restart, refused, failure: failed,
    });
    const operations = buildOperationsRuntime({ store: f.store, activeMode, now: Date.now, logs: { controller: vi.fn() }, provider: null, requestBudget: new AuthenticationRequestBudget(16, 4),
      eligibility: createControllerOperationEligibility({ maintenance: () => maintenance, stopping: () => false, configurationRestartRequired: () => false, runtime: () => undefined }),
      projectReads: { placement: { statusSummary: () => ({ phase: "stopped", worktreePath: null, startedAt: null }) }, git: { listTrees: async () => [], worktreeDirty: async () => false } },
      listeners: { api: () => true }, backups: { ports: backupPorts(backups, restores), launchRestore: () => restores.launch() } });
    const controller = createControllerServer({ identity: f.identity, authentication, admission: f.store.admission, operations,
      maintenance: () => maintenance, webRoot: f.root, host: "127.0.0.1", port: 0, accessToken: "fixture" });
    const shutdown = createControllerShutdown({ service, stopping: () => undefined, userSchedules: undefined, backups,
      remoteVerification: null, mcp: null, controller, adminSocket: { close: async () => undefined }, removeServiceAccess: () => undefined, controllerLock });
    if (mode === "cleanup-unconfirmed") vi.spyOn(service, "shutdown").mockRejectedValueOnce(new Error("cleanup_unconfirmed"));
    if (mode === "listener-unconfirmed") vi.spyOn(controller, "close").mockRejectedValueOnce(new Error("listener_unconfirmed"));
    vi.mocked(executeControllerRestoreRequest).mockImplementation(() => {
      expect(existsSync(lockPath)).toBe(true); expect(existsSync(`${f.path}.owner.lock`)).toBe(false);
      if (mode === "execution-failed") throw new Error("execution_failed");
      return { operationId: copy.operationId, backupId: copy.backupId!, state: "verified", createdAt: copy.createdAt };
    });
    const launch = vi.spyOn(restores, "launch");
    const input = { backupId: copy.backupId, confirmation: "replace-entire-installation" };
    const call = request(controller.server, "/api/operations/backup.restore", credential.token, JSON.stringify(input), { autoFinish: false, destroyed: mode === "already-disconnected" });
    let secondHold: ReturnType<typeof pauseProvisioning> | null = null;
    try {
      if (mode === "already-disconnected") {
        // Nobody waits for this answer: the caller's last decision refuses, so nothing is accepted or started.
        await controller.close();
        expect(call.ended).toBe(false); expect(restart).not.toHaveBeenCalled(); expect(failed).not.toHaveBeenCalled(); expect(maintenance).toBe(false);
        expect(existsSync(join(backups.recordDirectory, "handoff.json"))).toBe(false);
        expect(existsSync(`${f.path}.restore-requests`)).toBe(false);
        return;
      }
      expect(await call.completed).toMatchObject({ status: 200, body: { state: "requested", backupId: copy.backupId } });
      expect(launch).not.toHaveBeenCalled();
      secondHold = pauseProvisioning(f, faults, "rollback"); await secondHold.paused;
      // The request belongs to the installation, not to the token that carried it: a new token withdraws nothing.
      const change = mode === "revoked" ? f.run(() => { withdrawn = true; }) : mode === "rotated" ? f.run(() => { authentication.rotateToken("fixture"); }) : Promise.resolve();
      if (mode === "close-finish") { call.disconnect(); call.finish(); }
      else { call.finish(); call.disconnect(); }
      await vi.waitFor(() => expect(launch).toHaveBeenCalledOnce());
      expect(restart).not.toHaveBeenCalled(); expect(executeControllerRestoreRequest).not.toHaveBeenCalled();
      secondHold.resume(); await secondHold.pending; await change;
      const cleanupUnconfirmed = mode === "cleanup-unconfirmed" || mode === "listener-unconfirmed";
      const failure = cleanupUnconfirmed || mode === "execution-failed";
      await vi.waitFor(() => expect(mode === "revoked" ? refused : failure ? failed : restarted).toHaveBeenCalledOnce());
      if (failure) await failed.mock.results[0].value;
      expect(restart).toHaveBeenCalledTimes(mode === "revoked" ? 0 : 1);
      expect(executeControllerRestoreRequest).toHaveBeenCalledTimes(mode === "revoked" || cleanupUnconfirmed ? 0 : 1);
      expect(restarted).toHaveBeenCalledTimes(failure || mode === "revoked" ? 0 : 1);
      expect(refused.mock.calls).toEqual(mode === "revoked" ? [[expect.any(String), "backup_forbidden"]] : []);
      expect(maintenance).toBe(mode !== "revoked");
      expect(exit).toHaveBeenCalledTimes(failure && !cleanupUnconfirmed ? 1 : 0);
      expect(retainOwnership).toHaveBeenCalledTimes(cleanupUnconfirmed ? 1 : 0);
      if (failure && !cleanupUnconfirmed) expect(exit).toHaveBeenCalledWith(1);
      if (cleanupUnconfirmed) expect(report).toHaveBeenLastCalledWith(expect.stringContaining("ownership retained"));
      expect(existsSync(lockPath)).toBe(!failure || cleanupUnconfirmed);
      // A refused launch stopped nothing: the controller still owns its database.
      expect(existsSync(`${f.path}.owner.lock`)).toBe(cleanupUnconfirmed || mode === "revoked");
      const handoff = JSON.parse(readFileSync(join(backups.recordDirectory, "handoff.json"), "utf8")).payload;
      expect(handoff.state).toBe(mode === "revoked" || cleanupUnconfirmed ? "failed" : "executing");
      expect(handoff).toMatchObject({ format: 3, principal: owner });
      if (mode === "pending-open") expect(handoff).toMatchObject({ executionMode: "token", authentication: { mode: "open" } });
      // The answer reports durable acceptance; it does not claim that restore/restart succeeded.
    } finally {
      secondHold?.resume(); await secondHold?.pending;
      await controller.close(); await backups.close(); await service.shutdown(); controllerLock.release(); await closeStrictProof(f);
    }
  });
});
