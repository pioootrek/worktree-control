import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scheduleOwnerRefusal } from "@/server/bootstrap/user-backups";
import { AuthenticationService } from "@/server/modules/authentication";
import { BackupOperations, backupPolicySchema, RestoreOperations, UserSchedules, userBackupPolicySchema } from "@/server/modules/backups";
import type { ProofFaultInjection } from "../src/index";
import { cleanupStrictRoots, closeStrictProof, pauseProvisioning, sleep, strictProof } from "./strict-fixture";
import { seedHuman, seedKnowledgeProject, seedProjectRole } from "./account-seeds";

afterEach(cleanupStrictRoots);
describe("strict scheduled export and restore callbacks", () => {
  it.each([false, true])("admits automatic schedule ticks after the provider and decides the stored owner again (revoked=%s)", async revoked => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults);
    // The schedule's owner: a human account with the project's maintainer role. No credential of it exists here.
    const { project, accountId } = await f.run(() => {
      const project = seedKnowledgeProject(f.store, "schedule fixture"), accountId = seedHuman(f.store);
      seedProjectRole(f.store, accountId, project.id, "maintainer");
      return { project, accountId };
    });
    let now = Date.now();
    const backups = new BackupOperations(backupPolicySchema.parse({ directory: join(f.root, "copies") }), { source: f.store, databasePath: f.path, attachmentDirectory: join(f.root, "attachments"), applicationVersion: "test", estimateBytes: () => f.store.backupEstimateBytes(), permitted: () => true, maintenance: () => false, admission: f.store.admission });
    const exported = vi.fn((id: string, bytes: number) => f.store.exportUserDiscussions(id, bytes));
    const schedules = await f.run(() => new UserSchedules(userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: [project.id], targets: [{ id: "local", directory: join(f.root, "exports") }], minIntervalSeconds: 60 }), backups,
      { refusal: scheduleOwnerRefusal(f.store, () => "better-auth"), exportDiscussions: exported, clock: () => now }));
    await f.run(() => schedules.saveSchedule({ projectId: project.id, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 },
      { owner: { kind: "account", accountId } }, () => undefined));
    now += 60_000;
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revocation = revoked ? f.run(() => { seedProjectRole(f.store, accountId, project.id, "maintainer", false); }) : Promise.resolve();
      schedules.start(); // Real timer entry supplies its own detached admission.
      await sleep(20); expect(exported).not.toHaveBeenCalled();
      hold.resume(); await hold.pending; await revocation;
      const ledgerPath = join(backups.recordDirectory, "user-schedules.json");
      await vi.waitFor(() => {
        const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")).payload;
        expect(ledger.executions[0]?.state).toBe(revoked ? "denied" : "succeeded");
      });
      const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")).payload;
      expect(ledger.executions).toHaveLength(1); expect(exported).toHaveBeenCalledTimes(revoked ? 0 : 1);
      expect(existsSync(ledger.executions[0].destination)).toBe(!revoked);
      expect(ledger.schedules[0].suspended).toBe(revoked ? "permission_lost" : null);
    } finally { hold.resume(); await hold.pending; schedules.close(); await backups.close(); await closeStrictProof(f); }
  });

  it.each(["revoked", "cleanup_unconfirmed"] as const)("reauthorizes a response-completion restore launch and preserves ownership on %s", async mode => {
    const faults: ProofFaultInjection = {}, f = await strictProof(faults);
    const authentication = await f.run(() => new AuthenticationService(f.store));
    await f.run(() => authentication.generateToken("fixture"));
    const owner = { kind: "installation" } as const;
    // The decision reads the store, so it runs only inside core admission.
    let withdrawn = false;
    const permitted = vi.fn(() => { f.store.getAuthenticationPolicy(); return !withdrawn; });
    const backups = new BackupOperations(backupPolicySchema.parse({ directory: join(f.root, "copies"), uiActions: ["create", "restore"] }), { source: f.store, databasePath: f.path, attachmentDirectory: join(f.root, "attachments"), applicationVersion: "test", estimateBytes: () => f.store.backupEstimateBytes(), permitted, maintenance: () => false, admission: f.store.admission });
    const copy = await f.run(() => backups.create(owner, "fixture-copy")); await backups.drain();
    const refused = vi.fn(), failure = vi.fn(), restart = vi.fn(async (execute: () => void) => { void execute; throw new Error("cleanup_unconfirmed"); });
    const restores = new RestoreOperations(backups, f.path, join(f.root, "attachments"), { authentication: () => f.store.getAuthenticationPolicy(), executionMode: () => authentication.mode(), enterMaintenance: () => undefined, restart, refused, failure });
    // Arrange the durable acceptance as the operation would.
    const accepted = await restores.accept({ owner, backupId: copy.backupId, key: "restore-fixture" }, async () => undefined);
    permitted.mockClear();
    const hold = pauseProvisioning(f, faults, "rollback");
    try {
      await hold.paused;
      const revoke = mode === "revoked" ? f.run(() => { withdrawn = true; }) : Promise.resolve();
      restores.launch(); // Actual response-completion entry, outside any core scope.
      await sleep(20); expect(permitted).not.toHaveBeenCalled(); expect(restart).not.toHaveBeenCalled(); expect(refused).not.toHaveBeenCalled(); expect(failure).not.toHaveBeenCalled();
      hold.resume(); await hold.pending; await revoke;
      // A refused launch stopped nothing; only a failed shutdown is a failure of the controller.
      await vi.waitFor(() => expect(mode === "revoked" ? refused : failure).toHaveBeenCalledOnce());
      expect(mode === "revoked" ? failure : refused).not.toHaveBeenCalled();
      if (mode === "revoked") expect(refused).toHaveBeenCalledWith(accepted.operationId, "backup_forbidden");
      expect(restart).toHaveBeenCalledTimes(mode === "revoked" ? 0 : 1);
      expect(existsSync(`${f.path}.owner.lock`)).toBe(true);
      const handoff = JSON.parse(readFileSync(join(backups.recordDirectory, "handoff.json"), "utf8")).payload;
      expect(handoff.state).toBe("failed");
      expect(await f.run(() => f.store.listProjects())).toEqual([]);
    } finally { hold.resume(); await hold.pending; await backups.close(); await closeStrictProof(f); }
  });
});
