// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/infrastructure/sqlite";
import { BackupOperations, backupPolicySchema, UserBackupError, UserSchedules, userBackupPolicySchema, type UserBackupErrorCode } from "@/server/modules/backups";
import { changeRole, createAgentAccount, createHumanAccount, disableAccount, tokenModeInstallation } from "@/server/modules/backups/fixtures/backup-accounts";
import { LegacyKnowledgeContentService } from "@/server/modules/knowledge/legacy-content-fixture";
import { OperationError, type StoredPrincipal } from "@/server/modules/operations";
import type { UserScheduleSettings } from "@/shared/contracts/user-backup-operations";
import { decodeUserBackupResult } from "@/shared/contracts/user-backup-results";
import { scheduleOwnerRefusal, userBackupPorts } from "./user-backups";
import { addKnowledgeProject } from "../../../tests/support/stored-state";

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.restoreAllMocks(); vi.doUnmock("@/shared/contracts/operations"); vi.resetModules(); for (const close of cleanup.splice(0).reverse()) await close(); });

const account = (accountId: string) => ({ kind: "account", accountId }) as Extract<StoredPrincipal, { kind: "account" }>;
const INSTALLATION = { kind: "installation" } as const, OPERATOR = { kind: "operator" } as const;

function openStore() {
  const root = mkdtempSync(join(tmpdir(), "user-backups-"));
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }), () => store.close());
  const { actor } = tokenModeInstallation(store), knowledge = new LegacyKnowledgeContentService(store);
  const project = addKnowledgeProject(store, "Fixture project", actor);
  createHumanAccount(store, "alice"); changeRole(store, "alice", project.id, "maintainer");
  return {
    root, store, project, knowledge, actor,
    archive: () => knowledge.archiveProject(project.id, store.getKnowledgeProject(project.id)!.revision, { idempotencyKey: "archive" }, actor),
  };
}

describe("the owner of a schedule", () => {
  it("may export with both permissions, on the grants of the moment it is asked", () => {
    const { store, project } = openStore(), refusal = scheduleOwnerRefusal(store, () => "better-auth");
    expect(refusal(account("alice"), project.id)).toBeNull();
    changeRole(store, "alice", project.id, "maintainer", false);
    expect(refusal(account("alice"), project.id)).toBe("permission_lost");
    changeRole(store, "alice", project.id, "maintainer");
    expect(refusal(account("alice"), project.id)).toBeNull();
  });

  it("holds nothing on another project, with a smaller role or without an active account", () => {
    const f = openStore(), refusal = scheduleOwnerRefusal(f.store, () => "better-auth");
    const other = addKnowledgeProject(f.store, "Other project", f.actor);
    expect(refusal(account("alice"), other.id)).toBe("permission_lost");
    createHumanAccount(f.store, "bob");
    for (const role of ["reader", "operator"] as const) { changeRole(f.store, "bob", f.project.id, role); expect(refusal(account("bob"), f.project.id)).toBe("permission_lost"); }
    const agent = createAgentAccount(f.store);
    expect(refusal(account(agent), f.project.id)).toBe("permission_lost");
    expect(refusal(account(randomUUID()), f.project.id)).toBe("owner_unavailable");
    disableAccount(f.store, "alice");
    expect(refusal(account("alice"), f.project.id)).toBe("owner_unavailable");
  });

  it("is refused after losing attachments:read alone", async () => {
    // No role has knowledge:export without attachments:read, so the role table itself loses it here.
    const { store, project } = openStore();
    vi.resetModules();
    vi.doMock("@/shared/contracts/operations", async load => {
      const contract = await load<typeof import("@/shared/contracts/operations")>(), { maintainer } = contract.roleDefinitions;
      return { ...contract, roleDefinitions: { ...contract.roleDefinitions, maintainer: { ...maintainer, permissions: maintainer.permissions.filter(value => value !== "attachments:read") } } };
    });
    const changed = await import("./user-backups");
    expect(changed.scheduleOwnerRefusal(store, () => "better-auth")(account("alice"), project.id)).toBe("permission_lost");
    expect(scheduleOwnerRefusal(store, () => "better-auth")(account("alice"), project.id)).toBeNull();
  });

  it("falls back to no installation authority: the mode decides who is admitted", () => {
    const { store, project } = openStore();
    for (const [mode, installation] of [["open", null], ["token", null], ["better-auth", "owner_unavailable"]] as const) {
      const refusal = scheduleOwnerRefusal(store, () => mode);
      expect(refusal(INSTALLATION, project.id), mode).toBe(installation);
      expect(refusal(OPERATOR, project.id), mode).toBeNull();
      expect(refusal(account(randomUUID()), project.id), mode).toBe("owner_unavailable");
    }
    // Asked on every call, never kept.
    let mode = "token"; const refusal = scheduleOwnerRefusal(store, () => mode);
    expect(refusal(INSTALLATION, project.id)).toBeNull(); mode = "better-auth"; expect(refusal(INSTALLATION, project.id)).toBe("owner_unavailable");
  });

  it("exports no archived or unknown project, whatever its authority", () => {
    const f = openStore(), refusal = scheduleOwnerRefusal(f.store, () => "token");
    expect(refusal(INSTALLATION, "missing")).toBe("project_unavailable");
    f.archive();
    for (const owner of [account("alice"), INSTALLATION, OPERATOR]) expect(refusal(owner, f.project.id)).toBe("project_unavailable");
  });
});

function fixture() {
  const f = openStore(); let now = Date.now(), maintenance = false;
  f.knowledge.createThread(f.project.id, { title: "Private topic", body: "Private content" }, { idempotencyKey: "thread" }, f.actor);
  const backups = new BackupOperations(backupPolicySchema.parse({}), { databasePath: join(f.root, "state.sqlite3"), attachmentDirectory: join(f.root, "attachments"), applicationVersion: "test", source: f.store, estimateBytes: () => 1, permitted: () => true, maintenance: () => maintenance, clock: () => now });
  const policy = userBackupPolicySchema.parse({ enabled: true, scopes: ["knowledge-discussions"], projects: [f.project.id, "unknown-project"], targets: [{ id: "local", directory: join(f.root, "exports") }], minIntervalSeconds: 60, maxSchedules: 2 });
  const schedules = new UserSchedules(policy, backups, { refusal: scheduleOwnerRefusal(f.store, () => "better-auth"), exportDiscussions: (id, budget) => f.store.exportUserDiscussions(id, budget), clock: () => now });
  cleanup.push(() => backups.close(), () => schedules.close());
  const ports = userBackupPorts(f.store, schedules), alice = account("alice");
  const settings: UserScheduleSettings = { projectId: f.project.id, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 };
  return {
    ...f, backups, schedules, ports, alice, settings, maintain: () => { maintenance = true; },
    save: (patch: Partial<UserScheduleSettings> = {}) => ports.save({ ...settings, ...patch }, alice, () => {}),
    async run() { now += 60_000; schedules.tick(); await backups.drain(); return schedules.executions()[0]!; },
  };
}
/** The whole error, as an adapter could read it: only a category and a fixed code. */
function refused(action: () => unknown): { category: string; reason: string } {
  try { action(); } catch (error) {
    expect(error).toBeInstanceOf(OperationError);
    const { category, reason, message, cause } = error as OperationError;
    expect(`${reason} ${message}`).not.toMatch(/\/|exports|EACCES|ENOENT|alice/); expect(cause).toBeUndefined();
    return { category, reason };
  }
  throw new Error("Nothing was refused.");
}

describe("the ports of the export operations", () => {
  it("answers every domain error and every raw failure with a fixed code", () => {
    const { ports, schedules } = fixture();
    const codes: Record<UserBackupErrorCode, [string, string]> = {
      missing: ["not_found", "user_export_not_found"], owner: ["conflict", "schedule_owner_not_permitted"], policy: ["conflict", "user_backup_policy"], limit: ["conflict", "user_backup_limit"],
      changed: ["conflict", "user_backup_changed"], busy: ["busy", "user_backups_busy"], failed: ["unavailable", "user_backups_failed"],
    };
    const list = vi.spyOn(schedules.recovery, "list");
    for (const [code, [category, reason]] of Object.entries(codes)) {
      list.mockImplementationOnce(() => { throw new UserBackupError(code as UserBackupErrorCode); });
      expect(refused(() => ports.recoverable()), code).toEqual({ category, reason });
    }
    for (const failure of [Object.assign(new Error("EACCES: permission denied, open '/srv/exports/alice.json'"), { code: "EACCES", path: "/srv/exports/alice.json" }), "alice", undefined]) {
      list.mockImplementationOnce(() => { throw failure; });
      expect(refused(() => ports.recoverable())).toEqual({ category: "unavailable", reason: "user_backups_failed" });
    }
  });

  it("maps the refusals of a save, and commits only an accepted one", () => {
    const f = fixture(), commit = vi.fn(), save = (patch: object) => refused(() => f.ports.save({ ...f.settings, ...patch }, f.alice, commit)).reason;
    const { scheduleId } = f.save();
    expect(save({ intervalSeconds: 59 })).toBe("user_backup_policy");
    expect(save({ scheduleId: randomUUID(), expectedVersion: 1 })).toBe("user_export_not_found");
    expect(save({ scheduleId, expectedVersion: 2 })).toBe("user_backup_changed");
    f.save(); expect(save({})).toBe("user_backup_limit");
    changeRole(f.store, "alice", f.project.id, "maintainer", false);
    expect(save({ scheduleId, expectedVersion: 1 })).toBe("schedule_owner_not_permitted");
    expect(commit).not.toHaveBeenCalled();
    f.ports.save({ ...f.settings, enabled: false, scheduleId, expectedVersion: 1 }, f.alice, commit);
    expect(commit).toHaveBeenCalledOnce();
    f.maintain(); expect(save({ scheduleId, expectedVersion: 2 })).toBe("user_backups_busy");
  });

  it("hides the path of a failed write", () => {
    const f = fixture(); f.save();
    chmodSync(f.backups.recordDirectory, 0o500);
    try { expect(refused(() => f.save())).toEqual({ category: "unavailable", reason: "user_backups_failed" }); }
    finally { chmodSync(f.backups.recordDirectory, 0o700); }
    expect(refused(() => f.save()).reason).toBe("user_backups_busy");
    expect(f.ports.overview(f.alice)).toMatchObject({ busy: true });
  });

  it("answers an overview, results and an artifact that their contracts accept", async () => {
    const f = fixture(), saved = f.save(), execution = await f.run();
    expect(saved).toEqual({ scheduleId: expect.any(String), projectId: f.project.id, version: 1, owner: f.alice });
    const overview = f.ports.overview(f.alice);
    expect(overview).toMatchObject({ projects: [{ projectId: f.project.id, name: "Fixture project" }], targets: ["local"], remainingSchedules: 1, busy: false,
      schedules: [{ scheduleId: saved.scheduleId, owner: f.alice, lastResult: { executionId: execution.executionId, available: true, state: "succeeded" } }] });
    expect(JSON.stringify(overview)).not.toContain(f.root);
    decodeUserBackupResult("user_backup.overview", { ...overview, schedules: overview.schedules.map(schedule => ({ ...schedule, own: true })) });
    const results = f.ports.results();
    expect(results.map(row => row.owner)).toEqual([f.alice]);
    decodeUserBackupResult("user_backup.status", { results: results.map(row => row.result), nextCursor: null });
    const artifact = decodeUserBackupResult("user_backup.artifact", f.ports.artifact(execution.executionId));
    expect(artifact.data).toMatchObject({ project: { id: f.project.id }, threads: [{ title: "Private topic", body: "Private content" }] });
    expect(f.ports.resolveSchedule(saved.scheduleId)).toEqual({ projectId: f.project.id, owner: f.alice, version: 1 });
    expect(f.ports.resolveExecution(execution.executionId)).toEqual({ projectId: f.project.id, owner: f.alice });
    expect(f.ports.resolveSchedule(randomUUID())).toBeNull(); expect(f.ports.resolveExecution(randomUUID())).toBeNull();
    f.archive(); expect(f.ports.overview(f.alice)).toMatchObject({ projects: [] });
  });

  it("tells a recovery nothing about the owner, the project, the path or the content", async () => {
    const f = fixture(); f.save(); const { executionId, destination } = await f.run();
    const answers: unknown[] = [f.ports.recoverable()];
    decodeUserBackupResult("user_export.recovery_list", { items: answers[0], nextCursor: null });
    const preview = decodeUserBackupResult("user_export.recovery_preview", f.ports.recoveryPreview(executionId)); answers.push(preview);
    expect(refused(() => f.ports.recoveryPreview(randomUUID())).reason).toBe("user_export_not_found");
    const commit = vi.fn();
    expect(refused(() => f.ports.recoveryCleanup({ executionId, confirmation: "0".repeat(64) }, commit)).reason).toBe("user_backup_changed");
    const original = join(f.root, "original.json"); renameSync(destination, original); writeFileSync(destination, "damaged", { mode: 0o600 });
    expect(refused(() => f.ports.recoveryPreview(executionId)).reason).toMatch(/^user_backup(s_failed|_changed)$/);
    expect(refused(() => f.ports.artifact(executionId)).reason).toBe("user_backups_failed");
    expect(refused(() => f.ports.recoveryCleanup({ executionId, confirmation: preview.confirmation }, commit)).reason).toMatch(/^user_backup(s_failed|_changed)$/);
    expect(commit).not.toHaveBeenCalled();
    renameSync(original, destination);
    answers.push(f.ports.recoveryCleanup({ executionId, confirmation: preview.confirmation }, commit));
    expect(commit).toHaveBeenCalledOnce();
    expect(refused(() => f.ports.artifact(executionId)).reason).toBe("user_export_not_found");
    for (const text of [f.root, f.project.id, "alice", "Private", "local", "Fixture project"]) expect(JSON.stringify(answers)).not.toContain(text);
    // Maintenance stops the change alone: what there is to recover stays readable.
    f.maintain(); expect(refused(() => f.ports.recoveryCleanup({ executionId, confirmation: preview.confirmation }, commit)).reason).toBe("user_backups_busy");
    expect(() => f.ports.recoverable()).not.toThrow();
  });
});
