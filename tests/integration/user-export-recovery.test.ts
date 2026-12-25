import { createHash } from "node:crypto";
import { readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { UserBackupOperationId } from "../../src/shared/contracts/user-backup-operations";
import type { UserBackupResult } from "../../src/shared/contracts/user-backup-results";
import { startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)]));
  return value;
}
let fixture: ControllerFixture | undefined;
afterEach(async () => { await fixture?.close(); fixture = undefined; });
it("reclaims an expired publication through the private socket of the running controller, and answers the same cleanup after a restart", async () => {
  fixture = await startControllerFixture(0, [], { userBackups: true, agents: 1, agentTokenLabels: ["cleanup fixture"] });
  const f = fixture, projectId = f.userBackupProjectId!, records = join(f.paths.data, "state.sqlite3.backup-operations"), path = join(records, "user-schedules.json");
  const command = (operation: UserBackupOperationId, input: unknown, key?: string) => f.cliResult(["user-backup", operation, "--input-stdin", ...(key ? ["--idempotency-key", key] : [])], input);
  const cli = async <N extends UserBackupOperationId>(operation: N, input: unknown, key?: string) => {
    const result = await command(operation, input, key);
    expect(result, `${operation}: ${result.stderr}`).toMatchObject({ code: 0 });
    return JSON.parse(result.stdout) as UserBackupResult<N>;
  };
  const rewrite = async (mutate: (payload: { schedules: Array<{ nextAt: number }>; executions: Array<Record<string, unknown>> }) => void) => {
    const envelope = JSON.parse(await readFile(path, "utf8")); mutate(envelope.payload);
    envelope.sha256 = createHash("sha256").update(JSON.stringify(canonical(envelope.payload))).digest("hex"); await writeFile(path, JSON.stringify(envelope), { mode: 0o600 });
  };
  const saved = await f.operation("user_backup.save", { projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 }, { key: "create" });
  expect(saved).toMatchObject({ status: 200, body: { projectId, version: 1 } });
  await f.stop();
  await rewrite(payload => { payload.schedules[0]!.nextAt = Date.now() - 86_400_000; }); await f.restart();
  let last = "no execution";
  const exported = await waitFor(async () => {
    const latest = (await f.operation<UserBackupResult<"user_backup.status">>("user_backup.status", {})).body.results[0];
    last = latest ? `${latest.state} (${latest.reason ?? "no reason"})` : "no execution";
    if (!latest || latest.state === "queued" || latest.state === "running") return null;
    if (latest.state === "succeeded") return latest;
    throw new Error(`Fixture export ended ${last}.`);
  }, 10_000, () => `Fixture export did not finish; last observed ${last}.`);
  await f.stop();
  // Model a historical publication without an inode stamp and downtime beyond its deadline.
  await rewrite(payload => { Object.assign(payload.executions[0]!, { state: "running", reason: null, finishedAt: null, deadline: Date.now() - 600_000, hash: null, bytes: 0 }); });
  await unlink(join(records, "user-export-recovery.json"));
  expect((await command("user_export.recovery_list", {})).code).not.toBe(0); // Nothing recovers files offline.
  await f.restart();
  const { executionId } = exported;
  expect((await cli("user_export.recovery_list", {})).items).toEqual([expect.objectContaining({ executionId, state: "interrupted", recoveryState: null })]);
  const { confirmation } = await cli("user_export.recovery_preview", { executionId });
  const execution = JSON.parse(await readFile(path, "utf8")).payload.executions[0] as { destination: string };
  // An agent's credential recovers nothing; a wrong confirmation keeps the file.
  expect((await f.operation("user_export.recovery_cleanup", { executionId, confirmation }, { token: f.agentTokens[0]!.token, key: "agent" })).ok).toBe(false);
  const refused = await command("user_export.recovery_cleanup", { executionId, confirmation: "0".repeat(64) }, "wrong");
  expect(refused.code).not.toBe(0); expect(`${refused.stdout}${refused.stderr}`).toContain("user_backup_changed"); expect(`${refused.stdout}${refused.stderr}`).not.toContain(f.paths.base);
  await stat(execution.destination);
  const done = await cli("user_export.recovery_cleanup", { executionId, confirmation }, "cleanup");
  expect(done).toEqual({ executionId, bytes: expect.any(Number) });
  await expect(stat(execution.destination)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await cli("user_export.recovery_cleanup", { executionId, confirmation }, "cleanup")).toEqual(done);
  await f.restart();
  for (const key of ["cleanup", "another-key"]) expect(await cli("user_export.recovery_cleanup", { executionId, confirmation }, key)).toEqual(done);
  expect((await cli("user_export.recovery_list", {})).items).toEqual([]);
  expect(JSON.parse(await readFile(path, "utf8")).payload.executions[0]).toEqual(execution);
});
