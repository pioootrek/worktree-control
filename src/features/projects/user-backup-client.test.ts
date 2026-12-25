import { afterEach, describe, expect, it, vi } from "vitest";

import { USER_BACKUP_OVERVIEW_BYTES, USER_EXPORT_ARTIFACT_BYTES } from "@/shared/contracts/user-backup-results";
import { isUserBackupMutationId, ProjectReadError, userBackupOperation, type ProjectReadCredential } from "./project-reads-client";

// The export schedules (D3-10) on `/api/operations/<id>`: keys, single sending and the checked answer. Every text is synthetic.
const installation: ProjectReadCredential = { kind: "installation", token: `wsi_${"0123abcd-".repeat(4)}_${"a".repeat(64)}` };
const AT = "2026-12-24T10:00:00.000Z";
const SCHEDULE = "5c4ed01e-0000-4000-8000-000000000001", OTHER = "5c4ed01e-0000-4000-8000-000000000002";
const EXECUTION = "e8ec0000-0000-4000-8000-000000000001", ANOTHER = "e8ec0000-0000-4000-8000-000000000002";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });
function stub(answer: () => Response) {
  const fetch = vi.fn((_path: string, _init: RequestInit) => Promise.resolve(answer()));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
const failureOf = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (cause: unknown) => cause);
  expect(error).toBeInstanceOf(ProjectReadError);
  return error as ProjectReadError;
};
afterEach(() => vi.unstubAllGlobals());

const settings = { projectId: "web", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 86_400, retainCount: 10, retainDays: 30 };
const change = { ...settings, scheduleId: SCHEDULE, expectedVersion: 3 };
const result = (id = EXECUTION, scheduleId = SCHEDULE) => ({ executionId: id, scheduleId, projectId: "web", version: 1, dueAt: AT, finishedAt: AT, state: "succeeded", reason: null, available: true });
const artifact = (body = "FAKE_BODY") => ({
  executionId: EXECUTION, scheduleId: SCHEDULE, projectId: "web", scope: "knowledge-discussions", version: 1, dueAt: AT,
  data: { project: { id: "web", name: "Web" }, threads: [{ id: "t1", title: "Title", body, revision: 1, createdAt: AT, updatedAt: AT }], replies: [] },
});

describe("userBackupOperation", () => {
  it("knows its two writes", () => {
    for (const operation of ["user_backup.save", "user_export.recovery_cleanup"]) expect(isUserBackupMutationId(operation)).toBe(true);
    for (const operation of ["user_backup.overview", "user_export.recovery_preview", "__proto__", null]) expect(isUserBackupMutationId(operation)).toBe(false);
  });

  it("sends a save once with its key and gives back the checked receipt", async () => {
    const fetch = stub(() => json(200, { scheduleId: SCHEDULE, projectId: "web", version: 4 }));
    expect(await userBackupOperation(installation, "user_backup.save", change, { idempotencyKey: "k1" })).toEqual({ scheduleId: SCHEDULE, projectId: "web", version: 4 });
    expect(fetch).toHaveBeenCalledTimes(1);
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/operations/user_backup.save");
    expect(new Headers(init.headers).get("idempotency-key")).toBe("k1");
    expect(JSON.parse(String(init.body))).toEqual(change);
  });

  it("refuses what the contract does not take without a request", async () => {
    const fetch = stub(() => json(200, {}));
    const reasonOf = async (...call: Parameters<typeof userBackupOperation>) => (await failureOf(userBackupOperation(...call))).reason;
    expect(await reasonOf(installation, "user_backup.save", { ...settings, scheduleId: SCHEDULE })).toBe("invalid_input");
    expect(await reasonOf(installation, "user_backup.save", { ...settings, idempotencyKey: "k1" })).toBe("invalid_input");
    expect(await reasonOf(installation, "user_backup.overview", {}, { idempotencyKey: "k1" })).toBe("invalid_idempotency_key");
    expect(await reasonOf(installation, "user_backup.delete" as never, {})).toBe("unknown_operation");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports a sent write whose receipt cannot be trusted as an unknown effect, and never repeats it", async () => {
    const receipt = { scheduleId: SCHEDULE, projectId: "web", version: 4 };
    const confirmation = "a".repeat(64);
    for (const [operation, input, answer] of [
      ["user_backup.save", change, { ...receipt, version: 5 }],
      ["user_backup.save", change, { ...receipt, scheduleId: OTHER }],
      ["user_backup.save", change, { ...receipt, projectId: "other" }],
      ["user_backup.save", settings, { ...receipt, version: 2 }],
      ["user_export.recovery_cleanup", { executionId: EXECUTION, confirmation }, { executionId: ANOTHER, bytes: 1 }],
    ] as const) {
      const fetch = stub(() => json(200, answer));
      expect(await failureOf(userBackupOperation(installation, operation, input, { idempotencyKey: "k1" }))).toMatchObject({ reason: "mismatched_response", effect: "unknown" });
      expect(fetch).toHaveBeenCalledTimes(1);
    }
  });

  it("refuses results of another schedule, of another execution and beyond the limit", async () => {
    const reasonOf = async (operation: "user_backup.status" | "user_backup.artifact" | "user_export.recovery_list", input: object, answer: unknown) => {
      stub(() => json(200, answer));
      return (await failureOf(userBackupOperation(installation, operation, input))).reason;
    };
    expect(await reasonOf("user_backup.status", { scheduleId: SCHEDULE }, { results: [result(EXECUTION, OTHER)], nextCursor: null })).toBe("mismatched_response");
    expect(await reasonOf("user_backup.status", { limit: 1 }, { results: [result(), result(ANOTHER)], nextCursor: null })).toBe("mismatched_response");
    const file = { executionId: EXECUTION, state: "succeeded", recoveryState: null, dueAt: AT, finishedAt: AT, bytes: 1 };
    expect(await reasonOf("user_export.recovery_list", { limit: 1 }, { items: [file, { ...file, executionId: ANOTHER }], nextCursor: null })).toBe("mismatched_response");
    expect(await reasonOf("user_backup.artifact", { executionId: ANOTHER }, artifact())).toBe("mismatched_response");
    expect(await reasonOf("user_backup.artifact", { executionId: EXECUTION }, { ...artifact(), projectId: "other" })).toBe("mismatched_response");
    stub(() => json(200, { results: [result(), result(ANOTHER, OTHER)], nextCursor: null }));
    expect((await userBackupOperation(installation, "user_backup.status", {})).results).toHaveLength(2);
  });

  it("takes an export of the largest size, and no overview as long", async () => {
    const body = "x".repeat(USER_EXPORT_ARTIFACT_BYTES - 1_024);
    stub(() => json(200, artifact(body)));
    expect((await userBackupOperation(installation, "user_backup.artifact", { executionId: EXECUTION })).data.threads[0]!.body).toHaveLength(body.length);
    stub(() => json(200, { policy: "x".repeat(USER_BACKUP_OVERVIEW_BYTES) }));
    expect((await failureOf(userBackupOperation(installation, "user_backup.overview", {}))).status).toBe(200);
  });

  it("never puts content into an error", async () => {
    stub(() => json(200, { ...artifact("FAKE_LEAK"), path: "/FAKE_LEAK" }));
    const failure = await failureOf(userBackupOperation(installation, "user_backup.artifact", { executionId: EXECUTION }));
    expect(failure.reason).toBe("malformed_response");
    expect(JSON.stringify(failure) + failure.message).not.toContain("FAKE_");
  });
});
