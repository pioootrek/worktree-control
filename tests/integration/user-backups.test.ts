import { afterEach, describe, expect, it } from "vitest";
import { randomUUID, createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { userScheduleMutationKey, type UserExportResult, type UserSchedule, type UserScheduleOverview } from "../../src/shared/contracts/user-backups";
import type { BackupOperation, RestoreOperation } from "../../src/shared/contracts/backups";
import { startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";
import { writeLegacyKnowledgeGrants } from "../support/legacy-knowledge-grants";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
/** Exact unauthenticated S4u answer: 403 with the safe code only, never schedule data (handleUserBackupHttp null actor). */
async function expectUserBackupsForbidden(f: ControllerFixture, token: string): Promise<void> {
  const result = await f.requestResult("/api/user-backups", { headers: { Authorization: `Bearer ${token}` } });
  expect(result.status).toBe(403);
  expect(result.body).toEqual({ code: "forbidden", error: "forbidden" });
}
describe("S4u in built controller", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });
  it("defaults off and installation credentials cannot become a schedule owner", async () => {
    fixture = await startControllerFixture(0, [], { agents: 1 });
    const f = fixture, [principalId] = f.agentPrincipalIds;
    expect((await f.requestResult("/api/user-backups", { headers: { Authorization: `Bearer ${f.installationToken}` } })).status).toBe(403);
    const admin = <T>(body: unknown) => f.request<T>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${f.installationToken}` }, body: JSON.stringify(body) });
    const owner = await admin<{ token: string }>({ action: "issue-agent-token", principalId, label: "default-off owner" });
    const overview = await f.request<UserScheduleOverview>("/api/user-backups", { headers: { Authorization: `Bearer ${owner.token}` } });
    expect(overview.policy.enabled).toBe(false); expect(overview.targets).toEqual([]);
  });
  it("exports through the shared executor across restart and revalidates after actual SQLite rollback", async () => {
    // The schedule owner is a synthetic agent seeded before the start, so every backup below contains it.
    fixture = await startControllerFixture(0, [], { userBackups: true, backups: true, agents: 1 });
    const f = fixture, projectId = f.userBackupProjectId!, principal = { id: f.agentPrincipalIds[0]! };
    const admin = <T>(body: unknown) => f.request<T>("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${f.installationToken}` }, body: JSON.stringify(body) });
    const issued = await admin<{ token: string }>({ action: "issue-agent-token", principalId: principal.id, label: "schedule owner" });
    // The grant administration was removed (D3-1b): the legacy grant the Knowledge and S4u consumers read is written
    // offline by the current installation actor through the store writer, on the stopped fixture only.
    const grant = { principalId: principal.id, projectId, permissions: ["knowledge:read", "knowledge:write", "knowledge:export"] as const };
    const readProject = (token: string) => f.requestResult<{ code?: string }>("/api/knowledge", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify({ operation: "project", input: { projectId } }) });
    const forbidden = { status: 403, ok: false, body: { code: "knowledge_forbidden", error: "Knowledge access denied." } };
    // The restored grant row as the fenced resume leaves it: still stored, revoked.
    const quarantinedGrant = { principalId: principal.id, projectId, permissions: ["knowledge:export", "knowledge:read", "knowledge:write"], revokedAt: expect.any(String) };
    // Negative control: the issued token alone reads nothing; positive control after the offline grant.
    expect(await readProject(issued.token)).toEqual(forbidden);
    await f.stop(); await f.writeLegacyKnowledgeGrants([grant]); await f.restart();
    expect(await readProject(issued.token)).toMatchObject({ status: 200, body: { id: projectId, writable: true } });
    const api = <T>(input?: unknown, token = issued.token) => f.request<T>("/api/user-backups", { headers: { Authorization: `Bearer ${token}` }, ...(input ? { method: "POST", body: JSON.stringify(input) } : {}) });
    await f.request("/api/knowledge", { method: "POST", headers: { Authorization: `Bearer ${issued.token}` }, body: JSON.stringify({ operation: "create_thread", input: { projectId, title: "Exported discussion", body: "S4u content", idempotencyKey: "content" } }) });
    const copy = await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: "before-schedule" }) });
    await waitFor(async () => (await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "status", idempotencyKey: "before-schedule" }) })).state === "succeeded" ? true : null, 10000, () => "Service backup did not finish.");
    const generation = (await api<UserScheduleOverview>()).mutationGeneration, id = randomUUID();
    const input = { action: "save", id, version: 0, idempotencyKey: userScheduleMutationKey(generation, id, 0, randomUUID()), configuration: { projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 } };
    const saved = await api<UserSchedule>(input); expect(saved.ownerId).toBe(principal.id);
    expect((await api<UserSchedule>(input)).id).toBe(saved.id);
    // Consume the first key's version and compact its receipt before real restores.
    for (let version = 1; version <= 4; version++) await api<UserSchedule>({ ...input, version, idempotencyKey: userScheduleMutationKey(generation, id, version, randomUUID()) });
    // Controlled fixture deadline setup while the single controller is stopped.
    const databasePath = (await f.cli(["config", "path"])).trim();
    await f.stop();
    const path = `${databasePath}.backup-operations/user-schedules.json`;
    const ledger = JSON.parse(await readFile(path, "utf8")); ledger.payload.schedules[0].nextAt = Date.now() - 86400_000;
    ledger.sha256 = createHash("sha256").update(JSON.stringify(canonical(ledger.payload))).digest("hex"); await writeFile(path, JSON.stringify(ledger), { mode: 0o600 });
    await f.restart();
    const run = await waitFor(async () => { const data = await api<UserScheduleOverview>(); return data.artifacts[0]?.state === "succeeded" ? data.artifacts[0] : null; }, 10000, () => "User export did not finish.");
    expect((await api<UserScheduleOverview>()).artifacts).toHaveLength(1);
    expect(JSON.stringify(await api({ action: "artifact", executionId: run.executionId }))).toContain("S4u content");
    const restore = { action: "restore", backupId: copy.backupId, idempotencyKey: "rollback-before-schedule", confirmation: "replace-entire-installation" };
    const preRestoreInstallationToken = f.installationToken;
    const accepted = await f.request<RestoreOperation>("/api/backups", { method: "POST", body: JSON.stringify(restore) });
    // The restore fences the controller; only the protected offline ceremony resumes it.
    await f.recoverRestore();
    const handoff = JSON.parse(await readFile(join(f.paths.data, "state.sqlite3.backup-operations", "handoff.json"), "utf8")).payload as RestoreOperation;
    expect(handoff).toMatchObject({ operationId: accepted.operationId, state: "verified" });
    // The fenced resume revoked every credential and grant: identity rejects the old token as a credential (401).
    expect((await f.requestResult("/api/identity", { headers: { Authorization: `Bearer ${issued.token}` } })).status).toBe(401);
    // The S4u route answers every request without an authenticated actor with one uniform safe 403.
    await expectUserBackupsForbidden(f, issued.token);
    // The restored installation verifier is quarantined too; only the token generated after the ceremony works.
    expect(f.installationToken).not.toBe(preRestoreInstallationToken);
    // /api/identity reads only the bearer; the current installation token is the positive control.
    expect((await f.requestResult("/api/identity", { headers: { Authorization: `Bearer ${f.installationToken}` } })).status).toBe(200);
    expect((await f.requestResult("/api/identity", { headers: { Authorization: `Bearer ${preRestoreInstallationToken}` } })).status).toBe(401);
    // Regrant and reissue are explicit protected acts after a resume. The retired HTTP grant stays refused; the
    // restored agent is still active and gets a token, but reads nothing until the current installation grants it again.
    expect((await f.requestResult("/api/identity/admin", { method: "POST", headers: { Authorization: `Bearer ${f.installationToken}` }, body: JSON.stringify({ action: "grant-knowledge", ...grant }) })).status).toBe(400);
    const fresh = await admin<{ token: string }>({ action: "issue-agent-token", principalId: principal.id, label: "post-restore" });
    expect(await readProject(fresh.token)).toEqual(forbidden);
    // Offline, on the stopped fixture: the quarantine revoked the restored grant, and the pre-restore installation
    // token cannot author a new one; only the current installation actor does.
    await f.stop();
    expect(await f.legacyKnowledgeGrants(principal.id)).toEqual([quarantinedGrant]);
    expect(() => writeLegacyKnowledgeGrants(f.paths, preRestoreInstallationToken, [grant])).toThrow("Only the current installation token");
    expect(await f.legacyKnowledgeGrants(principal.id)).toEqual([quarantinedGrant]);
    await f.writeLegacyKnowledgeGrants([grant]);
    await f.restart();
    expect(await readProject(fresh.token)).toMatchObject({ status: 200, body: { id: projectId, writable: true } });
    const after = await api<UserScheduleOverview>(undefined, fresh.token);
    expect(after.schedules[0]).toMatchObject({ id: saved.id, version: 5, reason: "forbidden" });
    expect(after.mutationGeneration).toBe(generation);
    const expired = await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${fresh.token}` }, body: JSON.stringify(input) });
    expect(expired.status).toBe(410); expect(expired.body).toMatchObject({ code: "expired" });
    expect(after.artifacts).toHaveLength(1); expect(after.artifacts[0].executionId).toBe(run.executionId);
    const updated = await api<UserSchedule>({ ...input, version: 5, idempotencyKey: userScheduleMutationKey(generation, id, 5, randomUUID()) }, fresh.token);
    expect(updated.version).toBe(6); expect(updated.reason).toBeNull();
    const invalid = await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${fresh.token}` }, body: JSON.stringify({ ...input, ownerId: "foreign" }) });
    expect(invalid.status).toBe(400);
    const result: UserExportResult = (await api<UserScheduleOverview>(undefined, fresh.token)).artifacts[0]; expect(result.executionId).toBe(run.executionId);
    await f.stop();
    await f.cli(["backup", "restore", join(dirname(dirname(databasePath)), "backups", copy.backupId), "--idempotency-key", "offline-rollback"]);
    // The offline restore fences the controller at startup; the protected ceremony resumes it.
    const postServiceInstallationToken = f.installationToken;
    await expect(f.restart()).rejects.toThrow(/security_fence_recovery_required/);
    // Exactly the fail-closed exit of the fenced startup, not a crash or a signal.
    expect(f.processState()).toMatchObject({ code: 1, signal: null });
    await f.recoverRestore();
    // Offline restore resurrected the old database credential, but the fenced resume revoked it again.
    expect((await f.requestResult("/api/identity", { headers: { Authorization: `Bearer ${issued.token}` } })).status).toBe(401);
    // The post-service-restore token is absent from the rolled-back database; identity proves it, S4u stays uniform.
    expect((await f.requestResult("/api/identity", { headers: { Authorization: `Bearer ${fresh.token}` } })).status).toBe(401);
    await expectUserBackupsForbidden(f, issued.token);
    await expectUserBackupsForbidden(f, fresh.token);
    expect((await f.requestResult("/api/identity", { headers: { Authorization: `Bearer ${f.installationToken}` } })).status).toBe(200);
    for (const stale of [preRestoreInstallationToken, postServiceInstallationToken]) {
      expect((await f.requestResult("/api/identity", { headers: { Authorization: `Bearer ${stale}` } })).status).toBe(401);
    }
    await f.stop();
    expect(await f.legacyKnowledgeGrants(principal.id)).toEqual([quarantinedGrant]);
    for (const stale of [preRestoreInstallationToken, postServiceInstallationToken]) {
      expect(() => writeLegacyKnowledgeGrants(f.paths, stale, [grant])).toThrow("Only the current installation token");
    }
    await f.writeLegacyKnowledgeGrants([grant]);
    await f.restart();
    const postOffline = await admin<{ token: string }>({ action: "issue-agent-token", principalId: principal.id, label: "post-offline-restore" });
    const offlineOverview = await api<UserScheduleOverview>(undefined, postOffline.token);
    expect(offlineOverview.schedules[0]).toMatchObject({ id: saved.id, version: 6, reason: "forbidden" });
    expect(offlineOverview.mutationGeneration).toBe(generation);
    const expiredOffline = await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${postOffline.token}` }, body: JSON.stringify(input) });
    expect(expiredOffline.status).toBe(410); expect(expiredOffline.body).toMatchObject({ code: "expired" });
    expect(offlineOverview.artifacts[0].executionId).toBe(run.executionId);
    expect((await api<UserSchedule>({ ...input, version: 6, idempotencyKey: userScheduleMutationKey(generation, id, 6, randomUUID()) }, postOffline.token)).version).toBe(7);
  });
});
