// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runAuthCommand } from "@/cli/auth-management";
import { runUpgradeCommand } from "@/cli/upgrade";
import { RESTORE_CONFIRMATION } from "@/shared/contracts/backup-operations";
import { acquireControllerLock, type ControllerLock } from "../controller-lock";
import { resolveAppPaths, type AppPaths } from "../paths";
import { findControllerRestoreRequest, requestControllerRestore } from "../restore-requests";
import { SqliteStateStore } from "../sqlite-store";
import { runOfflineBackup, type OfflineBackupRequest } from "./offline-backups";
import { addRegistration } from "../../../tests/support/stored-state";

vi.mock("node:fs", async original => { const actual = await original<typeof import("node:fs")>(); return { ...actual, statfsSync: vi.fn(actual.statfsSync), renameSync: vi.fn(actual.renameSync) }; });
const roots: string[] = [];
afterEach(() => { vi.mocked(renameSync).mockReset(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const SECRET = "secret-host-name";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), `backup-offline-${SECRET}-`)); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  addProject(paths, "Kept", 4567);
  return { root, paths, backup: join(root, "backup") };
}
function addProject(paths: AppPaths, name: string, port: number) {
  const store = new SqliteStateStore(paths.databasePath);
  try { addRegistration(store, { name, repositoryPath: join(paths.dataDirectory, name), port, executable: "pnpm", args: ["dev"] }); } finally { store.close(); }
}
function projects(paths: AppPaths) {
  const store = new SqliteStateStore(paths.databasePath);
  try { return store.listProjects().map(project => project.name).sort(); } finally { store.close(); }
}
async function run(paths: AppPaths, request: OfflineBackupRequest, key: string = randomUUID()) {
  const lock = acquireControllerLock(paths.controllerLockPath);
  try { return await runOfflineBackup(request, key, { paths, lock, applicationVersion: "test" }); } finally { lock.release(); }
}
const create = (path: string): OfflineBackupRequest => ({ operation: "backup.create", input: { path } });
const restore = (path: string): OfflineBackupRequest => ({ operation: "backup.restore", input: { path, confirmation: RESTORE_CONFIRMATION } });
/** Answers and errors name no path, principal, key or exception. */
function clean(outcome: unknown, ...hidden: string[]) {
  const text = JSON.stringify(outcome);
  for (const value of [SECRET, tmpdir(), "operator", "offline-cli", ...hidden]) expect(text).not.toContain(value);
}

describe("the backups of a stopped installation", () => {
  it("creates and restores a copy, then needs the resume and the explicit upgrade before any ordinary opening", async () => {
    const { root, paths, backup } = fixture();
    const created = await run(paths, create(backup), "create-key");
    expect(created).toMatchObject({ ok: true, value: { state: "succeeded", error: null } }); clean(created, "create-key");
    const changed = new SqliteStateStore(paths.databasePath); changed.removeProject(changed.listProjects()[0]!.id, "test"); changed.close();
    const restored = await run(paths, restore(backup), "restore-key");
    expect(restored).toMatchObject({ ok: true, value: { state: "verified", backupId: null } }); clean(restored, "restore-key");
    expect(findControllerRestoreRequest(paths.databasePath, ({ actor }) => actor.actorId === "operator" && actor.idempotencyKey === "restore-key")?.state).toBe("verified");
    expect(() => new SqliteStateStore(paths.databasePath)).toThrow(/security_fence_recovery_required/);
    const lines: string[] = [];
    await runAuthCommand(["fence", "inspect"], paths, { write: line => lines.push(line) });
    const status = JSON.parse(lines.pop()!) as { trusted: boolean; preflight: string }; expect(status.trusted).toBe(false);
    await runAuthCommand(["fence", "resume", "--expect", status.preflight, "--mode", "token"], paths, { write: line => lines.push(line) });
    expect(JSON.parse(lines.pop()!)).toMatchObject({ trusted: true, quarantined: true, nextStep: "upgrade inspect" });
    expect(() => new SqliteStateStore(paths.databasePath)).toThrowError(expect.objectContaining({ code: "upgrade_required" }));
    await runUpgradeCommand(["upgrade", "inspect"], paths, line => lines.push(line), { applicationVersion: "test" });
    const inspection = JSON.parse(lines.pop()!) as { state: string; planHash: string }; expect(inspection.state).toBe("upgrade_needed");
    await runUpgradeCommand(["upgrade", "apply", "--expect", inspection.planHash, "--backup-dir", join(root, "maintenance")], paths, line => lines.push(line), { applicationVersion: "test" });
    expect(JSON.parse(lines.pop()!)).toMatchObject({ state: "current", planHash: inspection.planHash });
    expect(projects(paths)).toEqual(["Kept"]);
  });
  it("restores over a live database that cannot be read, which no create accepts", async () => {
    const { paths, backup, root } = fixture(); expect(await run(paths, create(backup))).toMatchObject({ ok: true });
    writeFileSync(paths.databasePath, `not a database ${SECRET}`, { mode: 0o600 });
    const refused = await run(paths, create(join(root, "second")));
    expect(refused).toMatchObject({ ok: false, error: { category: "unavailable", reason: "backup_failed" } }); clean(refused); expect(existsSync(join(root, "second"))).toBe(false);
    expect(await run(paths, restore(backup))).toMatchObject({ ok: true, value: { state: "verified" } });
    expect(readFileSync(paths.databasePath).subarray(0, 15).toString()).toBe("SQLite format 3");
  });
  it("answers a copy that was accepted but not made as a failure, with the limit it met", async () => {
    const { paths, backup, root } = fixture();
    vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(root), bavail: 0 });
    const full = await run(paths, create(backup)); expect(full).toMatchObject({ ok: false, error: { category: "conflict", reason: "backup_limit_filesystem_space" } }); clean(full); expect(existsSync(backup)).toBe(false);
    mkdirSync(backup); const occupied = await run(paths, create(backup));
    expect(occupied).toMatchObject({ ok: false, error: { category: "unavailable", reason: "backup_failed" } }); clean(occupied); expect(readdirSync(backup)).toEqual([]);
    expect(await run(paths, create(join(root, "second")))).toMatchObject({ ok: true, value: { state: "succeeded" } });
  });
  it.each(["running", "succeeded"])("names no file when its record directory can no longer be written once the copy is %s", async state => {
    const { paths, backup } = fixture(), records = `${paths.databasePath}.backup-operations`, { renameSync: rename } = await vi.importActual<typeof import("node:fs")>("node:fs");
    vi.mocked(renameSync).mockImplementation((from, to) => {
      rename(from, to);
      if (String(to).startsWith(`${records}/`) && JSON.parse(readFileSync(to, "utf8")).payload.operations?.[0]?.state === state) chmodSync(records, 0o500);
    });
    try {
      const outcome = await run(paths, create(backup), "create-key");
      expect(outcome).toMatchObject({ ok: false, error: { category: "unavailable", reason: "backup_failed" } }); clean(outcome, "create-key", "EACCES");
    } finally { chmodSync(records, 0o700); }
    expect(existsSync(`${paths.databasePath}.owner.lock`)).toBe(false); expect(projects(paths)).toEqual(["Kept"]);
  });
  it.each(["create", "restore", "rebind"] as const)("refuses to %s without the held lock, and writes nothing", async operation => {
    const { paths, backup, root } = fixture(); expect(await run(paths, create(backup))).toMatchObject({ ok: true });
    const before = readFileSync(paths.databasePath), target = join(root, "second"), state = readdirSync(paths.dataDirectory).sort();
    const released = acquireControllerLock(paths.controllerLockPath); released.release();
    const never: ControllerLock = { held: () => false, release() {} };
    for (const lock of [released, never]) {
      const outcome = await runOfflineBackup(operation === "create" ? create(target) : operation === "restore" ? restore(backup) : { operation: "backup.remote_rebind", input: { from: "a".repeat(64), targetConfigPath: join(root, "none.json"), generation: 1 } }, "k", { paths, lock, applicationVersion: "test" });
      expect(outcome.ok).toBe(false); clean(outcome);
      // Refused before the configuration of the new repository is even read.
      expect(JSON.stringify(outcome)).not.toContain("remote_configuration_invalid");
    }
    expect(readFileSync(paths.databasePath)).toEqual(before); expect(existsSync(target)).toBe(false); expect(readdirSync(paths.dataDirectory).sort()).toEqual(state);
  });
  it.each(["missing", "truncated", "swapped database", "changed manifest"])("refuses a %s copy and keeps the live database", async damage => {
    const { paths, backup } = fixture(); expect(await run(paths, create(backup))).toMatchObject({ ok: true }); addProject(paths, "Later", 4568);
    if (damage === "missing") rmSync(backup, { recursive: true });
    if (damage === "truncated") { const file = join(backup, "state.sqlite3"); writeFileSync(file, readFileSync(file).subarray(0, 4096)); }
    if (damage === "swapped database") writeFileSync(join(backup, "state.sqlite3"), readFileSync(paths.databasePath));
    if (damage === "changed manifest") { const file = join(backup, "manifest.json"), manifest = JSON.parse(readFileSync(file, "utf8")); manifest.database.schemaVersion -= 1; writeFileSync(file, JSON.stringify(manifest)); }
    const outcome = await run(paths, restore(backup)); expect(outcome).toMatchObject({ ok: false, error: { category: "conflict", reason: "backup_invalid" } }); clean(outcome);
    expect(projects(paths)).toEqual(["Kept", "Later"]);
  });
  it("does not blame the copy when the host has no room to check it", async () => {
    const { paths, backup, root } = fixture(); expect(await run(paths, create(backup))).toMatchObject({ ok: true });
    vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(root), bavail: 0 });
    const outcome = await run(paths, restore(backup)); expect(outcome).toMatchObject({ ok: false, error: { category: "unavailable", reason: "backup_failed" } }); clean(outcome);
    expect(await run(paths, restore(backup))).toMatchObject({ ok: true, value: { state: "verified" } });
  });
  it("needs the path of a copy: the catalogue is an option of the running controller", async () => {
    const { paths } = fixture();
    expect(await run(paths, { operation: "backup.create", input: {} })).toMatchObject({ ok: false, error: { reason: "backup_destination_not_configured" } });
    expect(await run(paths, { operation: "backup.restore", input: { backupId: `backup-${randomUUID()}`, confirmation: RESTORE_CONFIRMATION } })).toMatchObject({ ok: false, error: { reason: "backup_destination_not_configured" } });
  });
  it("answers a repeated restore with its finished request and does not restore twice", async () => {
    const { paths, backup } = fixture(); expect(await run(paths, create(backup))).toMatchObject({ ok: true });
    const first = await run(paths, restore(backup), "same"), before = readFileSync(paths.databasePath);
    expect(await run(paths, restore(backup), "same")).toEqual(first); expect(readFileSync(paths.databasePath)).toEqual(before);
  });
  it("never answers a restore of another copy with the finished one of the same key", async () => {
    const { paths, backup, root } = fixture(), second = join(root, "second"); expect(await run(paths, create(backup))).toMatchObject({ ok: true });
    addProject(paths, "Later", 4568); expect(await run(paths, create(second))).toMatchObject({ ok: true });
    expect(await run(paths, restore(backup), "same")).toMatchObject({ ok: true }); const before = readFileSync(paths.databasePath);
    const outcome = await run(paths, restore(second), "same");
    expect(outcome).toMatchObject({ ok: false, error: { category: "conflict", reason: "backup_request_conflict" } }); clean(outcome);
    expect(readFileSync(paths.databasePath)).toEqual(before);
  });
  it("finishes under the same key a restore an earlier release recorded for its UID", async () => {
    const { paths, backup } = fixture(); expect(await run(paths, create(backup))).toMatchObject({ ok: true }); addProject(paths, "Later", 4568);
    const former = `local-uid:${process.getuid!()}`;
    const { operationId } = await requestControllerRestore(paths.databasePath, former, { backupId: "offline-cli", idempotencyKey: "same", confirmation: RESTORE_CONFIRMATION }, { authorize() {}, resolveBackup: () => backup });
    const outcome = await run(paths, restore(backup), "same"); expect(outcome).toMatchObject({ ok: true, value: { operationId, state: "verified" } }); clean(outcome, former);
  });
  it("refuses the configuration of another repository that is not one, without its content or path", async () => {
    const { paths, root } = fixture(), targetConfigPath = join(root, "restic.json");
    const rebind = (): OfflineBackupRequest => ({ operation: "backup.remote_rebind", input: { from: "a".repeat(64), targetConfigPath, generation: 1 } });
    for (const content of [null, "{", JSON.stringify({ repository: `rest:https://${SECRET}` })]) {
      if (content !== null) writeFileSync(targetConfigPath, content, { mode: 0o600 });
      const outcome = await run(paths, rebind()); expect(outcome).toMatchObject({ ok: false, error: { category: "invalid_request", reason: "remote_configuration_invalid" } }); clean(outcome);
    }
  });
});
