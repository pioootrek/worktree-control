import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import type { BackupOperation, RestoreOperation } from "../../src/shared/contracts/backups";
import type { UserBackupOperationId } from "../../src/shared/contracts/user-backup-operations";
import type { UserBackupResult, UserExportResultDto } from "../../src/shared/contracts/user-backup-results";
import { startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";

const EXPORT_BUDGET_MS = 10_000;
interface LedgerPayload { format: number; schedules: Array<Record<string, unknown> & { id: string; nextAt: number | null }>; executions: Array<Record<string, unknown> & { executionId: string; destination: string; configuration: Record<string, unknown> }> }

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
const checksum = (payload: unknown) => createHash("sha256").update(JSON.stringify(canonical(payload))).digest("hex");
const readLedger = async (path: string) => (JSON.parse(await readFile(path, "utf8")) as { payload: LedgerPayload }).payload;
/** Controlled offline record edit: only while the single controller is stopped, with the checksum the reader verifies. */
const writeRecord = (path: string, payload: unknown) => writeFile(path, JSON.stringify({ payload, sha256: checksum(payload) }), { mode: 0o600 });

const ledgerPath = (f: ControllerFixture) => join(f.paths.data, "state.sqlite3.backup-operations", "user-schedules.json");
const settings = (projectId: string) => ({ projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 });
async function call<N extends UserBackupOperationId>(f: ControllerFixture, id: N, input: unknown, key?: string): Promise<UserBackupResult<N>> {
  const result = await f.operation<UserBackupResult<N>>(id, input, { key });
  if (result.status !== 200) throw new Error(`${id}: ${result.status} ${JSON.stringify(result.body)}`);
  return result.body;
}
const overviewOf = (f: ControllerFixture) => call(f, "user_backup.overview", {});
/** Makes the first schedule due and restarts, so its run comes from the startup tick alone. */
async function exportAfterRestart(f: ControllerFixture): Promise<UserExportResultDto> {
  await f.stop();
  const ledger = await readLedger(ledgerPath(f)), known = new Set(ledger.executions.map(value => value.executionId));
  ledger.schedules[0]!.nextAt = Date.now() - 86_400_000;
  await writeRecord(ledgerPath(f), ledger);
  await f.restart();
  let last = "no execution";
  return waitFor(async () => {
    const latest = (await call(f, "user_backup.status", {})).results[0];
    if (!latest || known.has(latest.executionId)) return null;
    last = `${latest.state} (${latest.reason ?? "no reason"})`;
    if (latest.state === "queued" || latest.state === "running") return null;
    if (latest.state === "succeeded") return latest;
    throw new Error(`User export ended ${last}.`);
  }, EXPORT_BUDGET_MS, () => `User export did not finish; last observed ${last}.`);
}

describe("export schedules in the built controller", () => {
  let fixture: ControllerFixture | undefined;
  afterEach(async () => { await fixture?.close(); fixture = undefined; });

  it("defaults off, and the retired route answers nothing", async () => {
    fixture = await startControllerFixture(0, []);
    const f = fixture, project = await f.createProject("Unscheduled discussions");
    expect(await overviewOf(f)).toMatchObject({ policy: { enabled: false }, projects: [], targets: [], schedules: [] });
    expect(await f.operation("user_backup.save", settings(project.projectId), { key: "off" })).toMatchObject({ status: 409, body: { error: { reason: "user_backup_policy" } } });
    for (const method of ["GET", "POST"]) expect(await f.requestResult("/api/user-backups", { method, ...(method === "POST" ? { body: "{}" } : {}) })).toMatchObject({ status: 404, body: { code: "not_found" } });
  });

  it("exports an overdue schedule of the installation after a restart, and stops it at every restore of the database", async () => {
    // The agent holds a historical token and grant only to show that a restore revokes them too.
    fixture = await startControllerFixture(0, [], { userBackups: true, backups: true, agents: 1, agentTokenLabels: ["restored credential"] });
    const f = fixture, projectId = f.userBackupProjectId!, agent = f.agentTokens[0]!;
    await f.stop(); await f.writeLegacyKnowledgeGrants([{ principalId: agent.principalId, projectId, permissions: ["knowledge:read"] }]); await f.restart();
    expect(await f.legacyMcpSession(agent.token)).toEqual({ status: 200, message: null });
    expect(await f.operation("knowledge.create_thread", { projectId, title: "Exported discussion", body: "Scheduled content" }, { key: "content" })).toMatchObject({ status: 200 });
    const copy = await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "create", idempotencyKey: "before-schedule" }) });
    await waitFor(async () => (await f.request<BackupOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "status", idempotencyKey: "before-schedule" }) })).state === "succeeded" ? true : null, 10_000, () => "Service backup did not finish.");

    const saved = await call(f, "user_backup.save", settings(projectId), "create");
    expect(await call(f, "user_backup.save", settings(projectId), "create")).toEqual(saved);
    const { scheduleId } = saved;
    for (let expectedVersion = 1; expectedVersion <= 4; expectedVersion++) await call(f, "user_backup.save", { ...settings(projectId), scheduleId, expectedVersion }, `version-${expectedVersion}`);
    const run = await exportAfterRestart(f);
    expect(run).toMatchObject({ scheduleId, projectId, version: 5, available: true });
    expect((await call(f, "user_backup.artifact", { executionId: run.executionId })).data.threads).toEqual([expect.objectContaining({ title: "Exported discussion", body: "Scheduled content" })]);

    /** The ledger is no part of the restored database: versions and results stay, the schedule stops until a save. */
    const revive = async (version: number) => {
      const overview = await overviewOf(f);
      expect(overview.schedules).toEqual([expect.objectContaining({ scheduleId, version, enabled: true, suspended: "restored", nextAt: null, owner: { kind: "installation" }, own: true })]);
      expect(overview.schedules[0]!.lastResult).toMatchObject({ executionId: run.executionId, available: true });
      expect(await f.operation("user_backup.save", { ...settings(projectId), scheduleId, expectedVersion: 1 }, { key: `stale-${version}` })).toMatchObject({ status: 409, body: { error: { reason: "user_backup_changed" } } });
      expect(await call(f, "user_backup.save", { ...settings(projectId), scheduleId, expectedVersion: version }, `revive-${version}`)).toEqual({ scheduleId, projectId, version: version + 1 });
      expect((await overviewOf(f)).schedules[0]).toMatchObject({ version: version + 1, suspended: null, nextAt: expect.any(String) });
    };
    const quarantined = async () => {
      expect(await f.legacyMcpSession(agent.token)).toEqual({ status: 401, message: "A valid MCP bearer token is required." });
      await f.stop();
      expect(await f.legacyKnowledgeGrants(agent.principalId)).toEqual([expect.objectContaining({ projectId, revokedAt: expect.any(String) })]);
      expect((await f.legacyAgentCredentials(agent.principalId)).map(({ id, status }) => ({ id, status }))).toEqual([{ id: agent.credentialId, status: "revoked" }]);
      await f.restart();
    };

    const accepted = await f.request<RestoreOperation>("/api/backups", { method: "POST", body: JSON.stringify({ action: "restore", backupId: copy.backupId, idempotencyKey: "rollback-before-schedule", confirmation: "replace-entire-installation" }) });
    await f.recoverRestore();
    expect((JSON.parse(await readFile(join(dirname(ledgerPath(f)), "handoff.json"), "utf8")) as { payload: RestoreOperation }).payload).toMatchObject({ operationId: accepted.operationId, state: "verified" });
    await revive(5); await quarantined();

    await f.stop();
    await f.cli(["backup", "restore", join(f.paths.base, "backups", copy.backupId), "--idempotency-key", "offline-rollback"]);
    await expect(f.restart()).rejects.toThrow(/security_fence_recovery_required/);
    expect(f.processState()).toMatchObject({ code: 1, signal: null });
    await f.recoverRestore();
    await revive(6); await quarantined();
    expect((await exportAfterRestart(f)).version).toBe(7);
  });

  it("upgrades a ledger of the previous release in place and keeps its copy, its file and its version", async () => {
    fixture = await startControllerFixture(0, [], { userBackups: true });
    const f = fixture, projectId = f.userBackupProjectId!, path = ledgerPath(f);
    const { scheduleId } = await call(f, "user_backup.save", settings(projectId), "create"), run = await exportAfterRestart(f);
    await f.stop();
    // The same schedule, run and file as v0.2.0 recorded them: with the actor of its owner, and no recovery stamp.
    const current = await readLedger(path);
    const legacy = ({ owner, suspended, ...value }: Record<string, unknown>) => {
      void owner; void suspended;
      return { nextAt: null, reason: null, retention: "idle", ...value, ownerId: "installation", actor: { principalId: "installation", principalKind: "installation", credentialId: "retired-credential", authenticationMethod: "installation_token" } };
    };
    const executions: Record<string, unknown>[] = [];
    for (const { binding, ...execution } of current.executions) {
      void binding;
      const { payload } = JSON.parse(await readFile(execution.destination, "utf8")) as { payload: Record<string, unknown> }, { owner, ...rest } = payload;
      void owner;
      const artifact = { ...rest, format: 1, ownerId: "installation" };
      await writeRecord(execution.destination, artifact);
      executions.push({ ...execution, configuration: legacy(execution.configuration), hash: checksum(artifact), bytes: (await stat(execution.destination)).size });
    }
    const old = { format: 2, mutationGeneration: "0".repeat(32), mutations: [], schedules: current.schedules.map(legacy), executions };
    await writeRecord(path, old); await unlink(join(dirname(path), "user-export-recovery.json"));
    await f.restart();
    expect((await overviewOf(f)).schedules).toEqual([expect.objectContaining({ scheduleId, version: 1, enabled: true, suspended: "upgraded", nextAt: null, owner: { kind: "installation" }, own: true, lastResult: expect.objectContaining({ executionId: run.executionId, available: true }) })]);
    expect((await call(f, "user_backup.artifact", { executionId: run.executionId })).data.project.id).toBe(projectId);
    expect(await readLedger(path)).toMatchObject({ format: 3 }); expect(await readFile(path, "utf8")).not.toContain("retired-credential");
    expect(await readLedger(join(dirname(path), `${basename(path, ".json")}.format-2.json`))).toEqual(old);
    expect(await call(f, "user_backup.save", { ...settings(projectId), scheduleId, expectedVersion: 1 }, "revive")).toMatchObject({ version: 2 });
    await f.restart();
    expect((await overviewOf(f)).schedules[0]).toMatchObject({ version: 2, suspended: null });
  });
});
