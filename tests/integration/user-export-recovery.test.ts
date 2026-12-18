import { createHash, randomUUID } from "node:crypto";
import { readFile, writeFile, stat, unlink } from "node:fs/promises";
import { afterEach, expect, it } from "vitest";
import { userScheduleMutationKey, type UserSchedule, type UserScheduleOverview } from "../../src/shared/contracts/user-backups";
import { startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
/**
 * Boot headroom of the export deadline set while the controller is stopped. In token mode the restarted controller
 * authorizes the owner actor stored in the ledger only after the owner presented its token to that process (OPEN-19);
 * an overdue start is denied (tests/integration/user-backups.test.ts). Restarts of this fixture took 1 to 2 s in the
 * integration runs; 6 s leaves margin under load. The export budget, 10 s, is counted from the deadline.
 */
const BOOT_HEADROOM_MS = 6_000;
const EXPORT_BUDGET_MS = 10_000;
let fixture: ControllerFixture | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
it("built CLI reclaims an expired publication through the active private admin channel and preserves replay after restart", async () => {
  // The schedule owner's historical token is written before the start, in the seeding pass, by the current
  // installation actor (the token administration was removed in D3-1c).
  fixture = await startControllerFixture(0, [], { userBackups: true, agents: 1, agentTokenLabels: ["cleanup fixture"] });
  const f = fixture, projectId = f.userBackupProjectId!, [principalId] = f.agentPrincipalIds, { token } = f.agentTokens[0]!;
  // The grant administration was removed (D3-1b): the schedule owner's legacy grant is written offline by the
  // current installation actor through the store writer, while the fixture controller is stopped.
  await f.stop();
  await f.writeLegacyKnowledgeGrants([{ principalId, projectId, permissions: ["knowledge:read", "knowledge:write", "knowledge:export"] }]);
  await f.restart();
  const api = <T>(input?: unknown) => f.request<T>("/api/user-backups", { headers: { Authorization: `Bearer ${token}` }, ...(input ? { method: "POST", body: JSON.stringify(input) } : {}) });
  const id = randomUUID(), overview = await api<UserScheduleOverview>();
  const command = { action: "save", id, version: 0, idempotencyKey: userScheduleMutationKey(overview.mutationGeneration, id, 0, randomUUID()), configuration: { projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 } };
  await api<UserSchedule>(command);
  const databasePath = (await f.cli(["config", "path"])).trim(), path = `${databasePath}.backup-operations/user-schedules.json`;
  const rewrite = async (mutate: (payload: { schedules: Array<{ nextAt: number }>; executions: Array<{ executionId: string; state: string; reason: string | null; finishedAt: string | null; destination: string; deadline: number; hash: string | null; bytes: number }> }) => void) => {
    const envelope = JSON.parse(await readFile(path, "utf8")); mutate(envelope.payload);
    envelope.sha256 = createHash("sha256").update(JSON.stringify(canonical(envelope.payload))).digest("hex"); await writeFile(path, JSON.stringify(envelope), { mode: 0o600 });
  };
  await f.stop();
  const dueAt = Date.now() + BOOT_HEADROOM_MS;
  await rewrite(payload => { payload.schedules[0]!.nextAt = dueAt; }); await f.restart();
  // The owner's first request to the restarted controller comes before the deadline, and its stored actor passes.
  const before = await api<UserScheduleOverview>(), answeredAt = Date.now();
  if (answeredAt >= dueAt) throw new Error(`The owner first authenticated ${answeredAt - dueAt} ms after the export deadline: the ${BOOT_HEADROOM_MS} ms boot headroom was exhausted.`);
  expect(before.artifacts).toEqual([]);
  expect(before.schedules[0]).toMatchObject({ id, nextAt: new Date(dueAt).toISOString(), reason: null });
  let last = "no execution";
  const exported = await waitFor(async () => {
    const data = await api<UserScheduleOverview>(), latest = data.artifacts[0];
    last = latest ? `${latest.state} (${latest.reason ?? "no reason"})` : "no execution";
    if (!latest || latest.state === "queued" || latest.state === "running") return null;
    if (latest.state === "succeeded") return latest;
    throw new Error(`Fixture export ended ${last}; schedule reason ${data.schedules[0]?.reason ?? "none"}.`);
  }, dueAt - Date.now() + EXPORT_BUDGET_MS, () => `Fixture export did not finish; last observed ${last}.`);
  await f.stop();
  // Model a historical publication without an inode stamp and downtime beyond its deadline.
  await rewrite(payload => { const execution = payload.executions[0]!; execution.state = "running"; execution.reason = null; execution.finishedAt = null; execution.deadline = Date.now() - 600_000; execution.hash = null; execution.bytes = 0; });
  await unlink(`${databasePath}.backup-operations/user-export-recovery.json`);
  await expect(f.cli(["backup", "user-cleanup", "list"])).rejects.toThrow(); // No offline owner fallback.
  await f.restart();
  const candidates = JSON.parse(await f.cli(["backup", "user-cleanup", "list"])) as Array<{ executionId: string; requiresPreview: boolean }>;
  expect(candidates.filter(value => value.requiresPreview).map(value => value.executionId)).toEqual([exported.executionId]);
  const view = JSON.parse(await f.cli(["backup", "user-cleanup", "preview", exported.executionId])) as { confirmation: string };
  const envelope = JSON.parse(await readFile(path, "utf8")), execution = envelope.payload.executions[0];
  for (const credential of [token, f.installationToken]) expect((await f.requestResult("/api/user-backups", { method: "POST", headers: { Authorization: `Bearer ${credential}` }, body: JSON.stringify({ action: "cleanup", executionId: exported.executionId, confirmation: view.confirmation }) })).ok).toBe(false);
  await expect(f.cli(["backup", "user-cleanup", "cleanup", exported.executionId, "0".repeat(64)])).rejects.toThrow("changed");
  const args = ["backup", "user-cleanup", "cleanup", exported.executionId, view.confirmation];
  const done = JSON.parse(await f.cli(args)); expect(done).toMatchObject({ state: "completed", executionState: "interrupted" });
  await expect(stat(execution.destination)).rejects.toMatchObject({ code: "ENOENT" });
  expect(JSON.parse(await f.cli(args))).toEqual(done); await f.restart(); expect(JSON.parse(await f.cli(args))).toEqual(done);
  const after = JSON.parse(await readFile(path, "utf8")); expect(after.payload.executions[0]).toEqual(execution); expect(after.payload.mutations).toEqual(envelope.payload.mutations);
});
