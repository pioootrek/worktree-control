// test-tier: heavy (durable SQLite restores)
import { resumeFixtureSecurity } from "../../infrastructure/sqlite/fixtures/protected-security";
import { existsSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/sqlite-store";
import { requestControllerRestore } from "@/server/restore-requests";
import { AuthenticationService } from "@/server/modules/authentication";
import { IdentityService } from "@/server/modules/identity";
import { BackupOperations } from "./backup-operations";
import { backupPolicySchema } from "./policy";
import { RestoreOperations, recoverBackupHandoff, finishBackupHandoff, assertBackupHandoffCompleted } from "./restore-operations";
import { writeRecord } from "./records";
import { scopedAgent } from "./fixtures/backup-accounts";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(restartFailure?: string) {
  const root = mkdtempSync(join(tmpdir(), ".s4a-restore-")), database = join(root, "state.sqlite3"), attachments = join(root, "attachments");
  const store = new SqliteStateStore(database), authentication = new AuthenticationService(store);
  const oldToken = authentication.generateToken("fixture").token;
  const identity = new IdentityService(store, undefined, undefined, undefined, authentication);
  const actor = authentication.authenticateInstallation(oldToken)!;
  // A live agent account and its token, issued by the installation actor before the copy (owner sessions are retired,
  // D3-1a): the restore must not let a credential captured in the copy authenticate again.
  const agent = scopedAgent(store, identity, actor, { label: "captured in the copy" });
  store.addProject({ name: "Before", repositoryPath: root, port: 4400, executable: "node", args: [] });
  const policy = backupPolicySchema.parse({ directory: join(root, "copies"), uiActions: ["create", "restore"] });
  let maintenance = false;
  const backups = new BackupOperations(policy, { databasePath: database, attachmentDirectory: attachments, applicationVersion: "fixture", source: store, estimateBytes: () => store.backupEstimateBytes(), authorize: actor => authentication.isCurrentInstallationActor(actor), maintenance: () => maintenance });
  const backup = backups.create(actor, "copy"); await backups.drain();
  const newToken = authentication.rotateToken("fixture").token;
  const current = authentication.authenticateInstallation(newToken)!;
  store.addProject({ name: "After", repositoryPath: join(root, "second"), port: 4401, executable: "node", args: [] });
  const failure = vi.fn();
  let work: (() => void) | null = null;
  const restores = new RestoreOperations(backups, database, attachments, { authentication: () => store.getAuthenticationPolicy(), executionMode: () => authentication.mode(), enterMaintenance: () => { maintenance = true; }, restart: async execute => { if (restartFailure) throw new Error(restartFailure); work = execute; }, failure });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => store.close(), () => backups.close());
  const input = { action: "restore", backupId: backup.backupId, idempotencyKey: "restore-one", confirmation: "replace-entire-installation" };
  return { root, database, attachments, store, policy, backups, restores, current, input, authentication, oldToken, newToken, agent, failure, execute: () => { if (!work) throw new Error("No handoff"); work(); } };
}
describe("operator restore orchestration", () => {
  it("does not turn an older S3b receipt into a new handoff after admission closes", async () => {
    const f = await fixture();
    requestControllerRestore(f.database, `installation:${f.current.credentialId}`, { backupId: f.input.backupId, idempotencyKey: f.input.idempotencyKey, confirmation: f.input.confirmation }, { authorize: () => {}, resolveBackup: id => f.backups.catalog.path(id) });
    await f.backups.close();
    await expect(f.restores.admit(f.current, f.input)).rejects.toThrow("backup_busy");
    await expect(f.restores.preview(f.current, f.input.backupId)).rejects.toThrow("backup_busy");
    expect(f.restores.status(f.current, f.input.backupId, f.input.idempotencyKey).state).toBe("requested");
    expect(existsSync(join(`${f.database}.backup-operations`, "handoff.json"))).toBe(false);
    expect(f.store.listProjects()).toHaveLength(2);
  });
  it("coalesces simultaneous admission, bounds previews and reauthorizes after validation", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const verify = f.backups.catalog.verifyAsync.bind(f.backups.catalog);
    const validation = vi.spyOn(f.backups.catalog, "verifyAsync").mockImplementation(async id => { await gate; return verify(id); });
    const first = f.restores.admit(f.current, f.input), duplicate = f.restores.admit(f.current, f.input);
    await expect(f.restores.admit(f.current, { ...f.input, idempotencyKey: "other" })).rejects.toThrow("backup_busy");
    await expect(f.restores.preview(f.current, f.input.backupId)).rejects.toThrow("backup_busy");
    expect(validation).toHaveBeenCalledOnce();
    expect(f.store.listProjects()).toHaveLength(2);
    release();
    expect(await duplicate).toEqual(await first);
  });
  it.each(["preview", "admit"] as const)("refuses revoked access after asynchronous %s validation", async action => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const verify = f.backups.catalog.verifyAsync.bind(f.backups.catalog);
    vi.spyOn(f.backups.catalog, "verifyAsync").mockImplementation(async id => { await gate; return verify(id); });
    const pending = action === "preview" ? f.restores.preview(f.current, f.input.backupId) : f.restores.admit(f.current, f.input);
    const rejection = expect(pending).rejects.toThrow("backup_forbidden");
    f.authentication.rotateToken("fixture"); release(); await rejection;
    expect(existsSync(join(`${f.database}.backup-operations`, "handoff.json"))).toBe(false);
    expect(f.store.listProjects()).toHaveLength(2);
  });
  it("previews entire-installation effects and persists admission before entering maintenance", async () => {
    const f = await fixture();
    expect(await f.restores.preview(f.current, f.input.backupId)).toMatchObject({ scope: "entire-installation", invalidatesScopedCredentials: true, stopsManagedProcessesAndTests: true });
    const accepted = await f.restores.admit(f.current, f.input);
    expect(existsSync(`${f.database}.restore-requests`)).toBe(true);
    expect(f.store.listProjects()).toHaveLength(2);
    expect(await f.restores.admit(f.current, f.input)).toEqual(accepted);
    expect(() => f.backups.create(f.current, "during-maintenance")).toThrow("backup_busy");
    await expect(f.restores.admit(f.current, { ...f.input, idempotencyKey: "overlap" })).rejects.toThrow("backup_busy");
  });
  it("refuses replacement with an open owner then repairs the same request under handoff ownership", async () => {
    const f = await fixture(); const accepted = await f.restores.admit(f.current, f.input);
    f.restores.launch(f.current, f.input);
    expect(() => f.execute()).toThrow(/already running/);
    expect(() => assertBackupHandoffCompleted(f.database)).toThrow("complete restore authentication recovery");
    expect(f.store.listProjects()).toHaveLength(2);
    await f.backups.close(); f.store.close();
    const handoff = recoverBackupHandoff(f.database, f.attachments, f.policy)!;
    expect(handoff.operationId).toBe(accepted.operationId);
    expect(()=>new SqliteStateStore(f.database)).toThrow(/security_fence/);
    await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: f.attachments });
    const restored = new SqliteStateStore(f.database);
    try {
      finishBackupHandoff(f.database, handoff, restored);
      expect(() => assertBackupHandoffCompleted(f.database)).not.toThrow();
      const auth = new AuthenticationService(restored), identity = new IdentityService(restored, undefined, undefined, undefined, auth);
      expect(auth.authenticateInstallation(f.oldToken)).toBeNull();
      expect(auth.authenticateInstallation(f.newToken)).toBeNull();
      expect(() => identity.authenticateBearer(f.agent.token)).toThrow();
      expect(restored.getPrincipal(f.agent.id)).toMatchObject({ kind: "agent" });
      expect(restored.listProjects().map(p => p.name)).toEqual(["Before"]);
      restored.addProject({ name: "Post-restore", repositoryPath: join(f.root, "post"), port: 4402, executable: "node", args: [] });
    } finally { restored.close(); }
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull();
    const reopened = new SqliteStateStore(f.database);
    try { expect(reopened.listProjects()).toHaveLength(2); }
    finally { reopened.close(); }
  });
  it("accounts for a crash before maintenance/handoff without replacing the old database", async () => {
    const f = await fixture(); const accepted = await f.restores.admit(f.current, f.input);
    await f.backups.close(); f.store.close();
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull();
    const reopened = new SqliteStateStore(f.database);
    try { expect(reopened.listProjects()).toHaveLength(2); }
    finally { reopened.close(); }
    expect(accepted.state).toBe("requested");
  });
  it("rechecks revoked operator authority and never hands off using historical grants", async () => {
    const f = await fixture(); await f.restores.admit(f.current, f.input);
    f.authentication.rotateToken("fixture");
    f.restores.launch(f.current, f.input);
    expect(f.failure).toHaveBeenCalledOnce();
    expect(() => f.execute()).toThrow("No handoff");
    expect(() => f.restores.status(f.current, f.input.backupId, f.input.idempotencyKey)).toThrow("backup_forbidden");
    expect(f.store.listProjects()).toHaveLength(2);
  });
  it("refuses an executing handoff when restart CLI disables restore", async () => {
    const f = await fixture(); await f.restores.admit(f.current, f.input); f.restores.launch(f.current, f.input);
    await f.backups.close(); f.store.close(); f.execute();
    expect(() => recoverBackupHandoff(f.database, f.attachments, { ...f.policy, uiActions: [] })).toThrow("backup_forbidden");
  });
  it("preserves live data and a failed receipt when maintenance cleanup cannot be verified", async () => {
    const f = await fixture("fixture: owned process stop unconfirmed");
    await f.restores.admit(f.current, f.input); f.restores.launch(f.current, f.input);
    await vi.waitFor(() => expect(f.failure).toHaveBeenCalledOnce());
    expect(() => f.execute()).toThrow("No handoff");
    expect(f.restores.status(f.current, f.input.backupId, f.input.idempotencyKey).state).toBe("failed");
    expect(f.store.listProjects()).toHaveLength(2);
  });
});


describe("restore execution mode versus next boot selection", () => {
  it("executes with current token authority, then applies pending open before the new boot", async () => {
    const f = await fixture();
    f.authentication.setMode("open", "fixture");
    await f.restores.admit(f.current, f.input); f.restores.launch(f.current, f.input);
    const path = join(`${f.database}.backup-operations`, "handoff.json");
    expect(JSON.parse(readFileSync(path, "utf8")).payload).toMatchObject({ format: 2, executionMode: "token", authentication: { mode: "open" } });
    await f.backups.close(); f.store.close(); f.execute();
    const handoff = recoverBackupHandoff(f.database, f.attachments, f.policy)!;
    expect(()=>new SqliteStateStore(f.database)).toThrow(/security_fence/);
    await resumeFixtureSecurity(f.database, "open", { attachmentDirectory: f.attachments });
    const restored = new SqliteStateStore(f.database);
    try {
      finishBackupHandoff(f.database, handoff, restored);
      const next = new AuthenticationService(restored);
      expect(next.assertStartupPolicy()).toMatchObject({ activeMode: "open", configuredMode: "open", restartRequired: false });
      expect(next.anonymousInstallation()).not.toBeNull();
      expect(next.authenticateInstallation(f.newToken)).toBeNull();
      expect(next.verifyInstallationToken(f.newToken)).toBe(false);
      expect(next.verifyInstallationToken(f.oldToken)).toBe(false);
    } finally { restored.close(); }
  });

  it("reads old executing format-1 handoffs using their captured policy as execution authority", async () => {
    const f = await fixture(); await f.restores.admit(f.current, f.input); f.restores.launch(f.current, f.input);
    await f.backups.close(); f.store.close(); f.execute();
    const path = join(`${f.database}.backup-operations`, "handoff.json");
    const record = JSON.parse(readFileSync(path, "utf8")).payload;
    delete record.executionMode; record.format = 1; writeRecord(path, record);
    const recovered = recoverBackupHandoff(f.database, f.attachments, f.policy)!;
    expect(recovered.format).toBe(1);
    expect(()=>new SqliteStateStore(f.database)).toThrow(/security_fence/);
    await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: f.attachments });
    const restored = new SqliteStateStore(f.database);
    try { finishBackupHandoff(f.database, recovered, restored); expect(new AuthenticationService(restored).mode()).toBe("token"); }
    finally { restored.close(); }
  });

  it.each(["missing", "unknown", "inconsistent", "future", "local-mismatch", "token-mismatch", "missing-policy"])("refuses %s new handoff authority even with a valid record checksum", async invalid => {
    const f = await fixture(); await f.restores.admit(f.current, f.input); f.restores.launch(f.current, f.input);
    const path = join(`${f.database}.backup-operations`, "handoff.json"), record = JSON.parse(readFileSync(path, "utf8")).payload;
    if (invalid === "missing") delete record.executionMode;
    else if (invalid === "future") record.format = 3;
    else if (invalid === "local-mismatch") record.local = true;
    else if (invalid === "token-mismatch") record.actor.actorId = "installation:unknown";
    else if (invalid === "missing-policy") record.authentication = null;
    else record.executionMode = invalid === "unknown" ? "unknown" : "open";
    writeRecord(path, record);
    expect(() => assertBackupHandoffCompleted(f.database)).toThrow();
    expect(() => recoverBackupHandoff(f.database, f.attachments, f.policy)).toThrow();
    expect(f.store.listProjects()).toHaveLength(2);
  });
});
