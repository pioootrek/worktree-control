import { describe, expect, it } from "vitest";
import type { UserBackupOperationId } from "./user-backup-operations";
import { decodeUserBackupResult, userExportReasons } from "./user-backup-results";

const scheduleId = "11111111-1111-4111-8111-111111111111", executionId = "22222222-2222-4222-8222-222222222222", at = "2026-12-24T10:00:00.000Z";
const SECRET = "/srv/exports/FAKE_DEV_ONLY_VALUE_987654321.json";
const result = { executionId, scheduleId, projectId: "project-a", version: 1, dueAt: at, finishedAt: at, state: "succeeded", reason: null, available: true };
const schedule = {
  projectId: "project-a", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 3600, retainCount: 5, retainDays: 30, scheduleId, version: 1,
  owner: { kind: "account", accountId: "alice" }, own: true, nextAt: at, suspended: null, reason: null, retention: "idle", lastResult: result,
};
const overview = {
  policy: { enabled: true, minIntervalSeconds: 3600, maxSchedules: 4, maxBytes: 1024 ** 2, timeoutSeconds: 30, queueLimit: 2, retainCount: 10, retainDays: 30 },
  projects: [{ projectId: "project-a", name: "Project A" }], targets: ["local"], schedules: [schedule], remainingSchedules: 3, busy: false,
};
const recoverable = { executionId, state: "interrupted", recoveryState: null, dueAt: at, finishedAt: null };
const artifact = { executionId, scheduleId, projectId: "project-a", scope: "knowledge-discussions", version: 1, dueAt: at, data: { project: { id: "project-a", name: "Project A" }, threads: [], replies: [] } };
const thread = { id: "t", title: "Topic", body: "Text", revision: 1, createdAt: at, updatedAt: at };
const refuses = (id: UserBackupOperationId, raw: unknown) => {
  let message = ""; try { decodeUserBackupResult(id, raw); } catch (error) { message = (error as Error).message; }
  expect(message, `${id} ${JSON.stringify(raw)}`).toBe("malformed_result");
};

describe("export schedule results", () => {
  it("releases schedules with their owner, never a credential or a target path", () => {
    expect(decodeUserBackupResult("user_backup.overview", overview)).toEqual(overview);
    for (const owner of [{ kind: "installation" }, { kind: "operator" }]) expect(decodeUserBackupResult("user_backup.overview", { ...overview, schedules: [{ ...schedule, owner }] }).schedules[0]!.owner).toEqual(owner);
    for (const extra of [{ actor: {} }, { credentialId: "c" }, { restoreGeneration: "g" }, { destination: SECRET }, { owner: { kind: "account" } }, { owner: { kind: "installation", accountId: "a" } }, { owner: { kind: "worker" } }]) {
      refuses("user_backup.overview", { ...overview, schedules: [{ ...schedule, ...extra }] });
    }
    refuses("user_backup.overview", { ...overview, targets: [{ id: "local", directory: SECRET }] });
    refuses("user_backup.overview", { ...overview, targets: [SECRET] });
    refuses("user_backup.overview", { ...overview, policy: { ...overview.policy, targets: [] } });
  });

  it("releases an overview of every schedule the ledger can hold", () => {
    const longest = { ...schedule, projectId: "p".repeat(160), targetId: "t".repeat(64), owner: { kind: "account", accountId: "a".repeat(160) }, lastResult: { ...result, projectId: "p".repeat(160) } };
    const full = { ...overview, projects: Array.from({ length: 256 }, () => ({ projectId: "p".repeat(160), name: "n".repeat(160) })), schedules: Array.from({ length: 256 }, () => longest) };
    expect(decodeUserBackupResult("user_backup.overview", full).schedules).toHaveLength(256);
    refuses("user_backup.overview", { ...full, schedules: [...full.schedules, longest] });
  });

  it("keeps the reasons of results from an earlier release", () => {
    expect(userExportReasons).toEqual(expect.arrayContaining(["disabled", "forbidden"]));
    for (const reason of userExportReasons) expect(decodeUserBackupResult("user_backup.status", { results: [{ ...result, state: "denied", reason, available: false }], nextCursor: null }).results[0]!.reason).toBe(reason);
    refuses("user_backup.status", { results: [{ ...result, reason: "ENOENT" }], nextCursor: null });
    refuses("user_backup.status", { results: [{ ...result, owner: { kind: "operator" } }], nextCursor: null });
    refuses("user_backup.status", { results: Array.from({ length: 101 }, () => result), nextCursor: null });
  });

  it("releases content from the artifact alone, up to the size of an export", () => {
    const large = { ...artifact, data: { ...artifact.data, threads: [{ ...thread, body: "x".repeat(3 * 1024 ** 2) }], replies: [{ id: "r", threadId: "t", body: "Reply", revision: 1, createdAt: at, updatedAt: at }] } };
    expect(decodeUserBackupResult("user_backup.artifact", large)).toEqual(large);
    for (const extra of [{ owner: { kind: "operator" } }, { ownerId: "alice" }, { targetId: "local" }, { destination: SECRET }]) refuses("user_backup.artifact", { ...artifact, ...extra });
    refuses("user_backup.artifact", { ...artifact, data: { ...artifact.data, threads: [{ ...thread, authorId: "alice" }] } });
    refuses("user_backup.artifact", { ...artifact, data: { ...artifact.data, memories: [] } });
    refuses("user_backup.save", { scheduleId, projectId: "project-a", version: 1, data: artifact.data });
  });

  it("answers a recovery with no owner, project, path or content", () => {
    const answers = {
      "user_export.recovery_list": (extra: object) => ({ items: [{ ...recoverable, bytes: 10, ...extra }], nextCursor: null }),
      "user_export.recovery_preview": (extra: object) => ({ ...recoverable, bytes: 10, staging: false, eligible: true, confirmation: "a".repeat(64), ...extra }),
      "user_export.recovery_cleanup": (extra: object) => ({ executionId, bytes: 10, ...extra }),
    };
    for (const [id, answer] of Object.entries(answers) as [keyof typeof answers, (extra: object) => object][]) {
      expect(decodeUserBackupResult(id, answer({}))).toEqual(answer({}));
      for (const extra of [{ owner: { kind: "operator" } }, { ownerId: "alice" }, { projectId: "project-a" }, { scheduleId }, { targetId: "local" }, { destination: SECRET }, { path: SECRET }, { data: {} }, { error: SECRET }]) refuses(id, answer(extra));
    }
    expect(decodeUserBackupResult("user_export.recovery_list", { items: [{ ...recoverable, bytes: null }], nextCursor: null }).items[0]!.bytes).toBeNull();
    refuses("user_export.recovery_preview", answers["user_export.recovery_preview"]({ state: "running" }));
  });
});
