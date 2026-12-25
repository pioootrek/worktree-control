import { describe, expect, it } from "vitest";
import { parseUserBackupInput, USER_BACKUP_INVALID_INPUT, userBackupMutationIds, userBackupOperationIds, type UserBackupOperationId } from "./user-backup-operations";

const scheduleId = "11111111-1111-4111-8111-111111111111", executionId = "22222222-2222-4222-8222-222222222222";
const settings = { projectId: "project-a", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 3600, retainCount: 5, retainDays: 30 };
const SECRET = "FAKE_DEV_ONLY_VALUE_987654321";
const refusal = (id: UserBackupOperationId, input: unknown) => { try { parseUserBackupInput(id, input); } catch (error) { return (error as Error).message; } throw new Error(`accepted: ${JSON.stringify(input)}`); };
const valid: Record<UserBackupOperationId, Record<string, unknown>> = {
  "user_backup.overview": {}, "user_backup.save": settings, "user_backup.status": {}, "user_backup.artifact": { executionId },
  "user_export.recovery_list": {}, "user_export.recovery_preview": { executionId }, "user_export.recovery_cleanup": { executionId, confirmation: "a".repeat(64) },
};

describe("export schedule inputs", () => {
  it("knows seven operations, two of which change something", () => {
    expect(userBackupOperationIds).toEqual(Object.keys(valid));
    expect(userBackupMutationIds).toEqual(["user_backup.save", "user_export.recovery_cleanup"]);
    expect(refusal("user_backup.delete" as UserBackupOperationId, {})).toBe(USER_BACKUP_INVALID_INPUT);
  });

  it("creates without an ID and changes only the version it names", () => {
    expect(parseUserBackupInput("user_backup.save", settings)).toEqual(settings);
    expect(parseUserBackupInput("user_backup.save", { ...settings, scheduleId, expectedVersion: 3 })).toEqual({ ...settings, scheduleId, expectedVersion: 3 });
    for (const target of [{ scheduleId }, { expectedVersion: 1 }, { scheduleId, expectedVersion: 0 }, { scheduleId, expectedVersion: 1.5 }, { scheduleId, expectedVersion: Number.MAX_SAFE_INTEGER }, { scheduleId: "x", expectedVersion: 1 }]) {
      expect(refusal("user_backup.save", { ...settings, ...target })).toBe(USER_BACKUP_INVALID_INPUT);
    }
  });

  it("bounds the settings", () => {
    for (const patch of [{ intervalSeconds: 60 }, { intervalSeconds: 30 * 86_400 }, { retainCount: 1 }, { retainCount: 1000 }, { retainDays: 1 }, { retainDays: 3650 }, { enabled: false }]) {
      expect(parseUserBackupInput("user_backup.save", { ...settings, ...patch })).toMatchObject(patch);
    }
    for (const patch of [{ intervalSeconds: 59 }, { intervalSeconds: 30 * 86_400 + 1 }, { retainCount: 0 }, { retainCount: 1001 }, { retainDays: 0 }, { retainDays: 3651 }, { enabled: "true" },
      { scope: "everything" }, { targetId: "../exports" }, { targetId: "" }, { targetId: "x".repeat(65) }, { projectId: "" }, { projectId: "../project" }, { projectId: "x".repeat(161) }]) {
      expect(refusal("user_backup.save", { ...settings, ...patch })).toBe(USER_BACKUP_INVALID_INPUT);
    }
    for (const field of Object.keys(settings)) expect(refusal("user_backup.save", { ...settings, [field]: undefined })).toBe(USER_BACKUP_INVALID_INPUT);
  });

  it("takes no owner, credential, path or idempotency key in any operation", () => {
    for (const id of userBackupOperationIds) {
      expect(() => parseUserBackupInput(id, valid[id])).not.toThrow();
      for (const extra of [{ owner: { kind: "installation" } }, { ownerId: "alice" }, { accountId: "alice" }, { actor: {} }, { credentialId: "c" }, { token: "t" }, { grantId: "g" }, { path: "/etc/passwd" }, { destination: "/tmp/x" }, { directory: "/tmp" }, { idempotencyKey: "k" }, { version: 1 }]) {
        expect(refusal(id, { ...valid[id], ...extra }), `${id} ${JSON.stringify(extra)}`).toBe(USER_BACKUP_INVALID_INPUT);
      }
    }
  });

  it("bounds a page and defaults to the largest one", () => {
    for (const id of ["user_backup.status", "user_export.recovery_list"] as const) {
      expect(parseUserBackupInput(id, {})).toEqual({ limit: 100 });
      expect(parseUserBackupInput(id, { limit: 1, cursor: executionId })).toEqual({ limit: 1, cursor: executionId });
      for (const input of [{ limit: 0 }, { limit: 101 }, { limit: "10" }, { cursor: "2" }]) expect(refusal(id, input)).toBe(USER_BACKUP_INVALID_INPUT);
    }
    expect(parseUserBackupInput("user_backup.status", { scheduleId })).toEqual({ scheduleId, limit: 100 });
    expect(refusal("user_export.recovery_list", { scheduleId })).toBe(USER_BACKUP_INVALID_INPUT);
  });

  it("cleans one execution, confirmed by the whole hash of its preview", () => {
    for (const confirmation of [undefined, "", "a".repeat(63), "a".repeat(65), "A".repeat(64), `${"a".repeat(64)}\n`]) {
      expect(refusal("user_export.recovery_cleanup", { executionId, confirmation })).toBe(USER_BACKUP_INVALID_INPUT);
    }
    expect(refusal("user_export.recovery_cleanup", { executionId: [executionId], confirmation: "a".repeat(64) })).toBe(USER_BACKUP_INVALID_INPUT);
  });

  it("never repeats its input in an error", () => {
    expect(refusal("user_backup.save", { ...settings, [SECRET]: SECRET })).toBe(USER_BACKUP_INVALID_INPUT);
    expect(refusal("user_backup.save", Object.defineProperty({ ...settings }, "projectId", { enumerable: true, get() { throw new Error(SECRET); } }))).toBe(USER_BACKUP_INVALID_INPUT);
  });
});
