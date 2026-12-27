// test-tier: heavy (child processes)
import { resumeFixtureSecurity } from "../../infrastructure/sqlite/fixtures/protected-security";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteStateStore } from "@/server/sqlite-store";
import { findControllerRestoreRequest } from "@/server/restore-requests";
import { AuthenticationService } from "@/server/modules/authentication";
import { BackupOperations, backupPolicySchema, finishBackupHandoff, recoverBackupHandoff, type BackupOwner } from "./index";
import { createAdminAccount } from "./fixtures/backup-accounts";
import { addRegistration, holdsInstallationToken } from "../../../../tests/support/stored-state";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

async function fixture(owner: BackupOwner) {
  const root = mkdtempSync(join(tmpdir(), ".s4a-handoff-crash-")), database = join(root, "state.sqlite3"), attachments = join(root, "attachments"); roots.push(root);
  const policy = backupPolicySchema.parse({ directory: join(root, "copies"), uiActions: ["create", "restore"] });
  const source = new SqliteStateStore(database), auth = new AuthenticationService(source), oldToken = auth.generateToken("fixture").token;
  createAdminAccount(source, "alice");
  addRegistration(source, { name: "Before", repositoryPath: root, port: 4440, executable: "node", args: [] });
  const operations = new BackupOperations(policy, { databasePath: database, attachmentDirectory: attachments, applicationVersion: "fixture", source, estimateBytes: () => source.backupEstimateBytes(), permitted: () => true, maintenance: () => false });
  const { backupId } = operations.create({ kind: "operator" }, "before"); await operations.drain(); await operations.close();
  const token = auth.rotateToken("fixture").token;
  addRegistration(source, { name: "After", repositoryPath: join(root, "later"), port: 4441, executable: "node", args: [] }); source.close();
  // Only the live installation has this file: the attachments and the database must come from the same side.
  mkdirSync(attachments, { recursive: true, mode: 0o700 }); writeFileSync(join(attachments, "live-only"), "live", { mode: 0o600 });
  const input = { owner, mode: owner.kind === "installation" ? "token" : "better-auth", backupId };
  return { root, database, attachments, policy, token, oldToken, input };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function kill(f: Fixture, point: string, recover = false) {
  const child = fork(fileURLToPath(new URL("./fixtures/handoff-crash-worker.ts", import.meta.url)), [f.root, point, JSON.stringify({ ...f.input, recover })], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = ""; child.stderr?.on("data", data => { stderr += data.toString(); });
  const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 15_000);
  try {
    const [message] = await Promise.race([once(child, "message", { signal: abort.signal }), once(child, "exit").then(() => { throw new Error(`Crash fixture missed boundary: ${stderr}`); })]);
    expect(message).toEqual({ point });
    const exit = once(child, "exit"); child.kill("SIGKILL"); expect((await exit)[1]).toBe("SIGKILL");
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) { const exit = once(child, "exit"); child.kill("SIGKILL"); await exit; }
  }
}

/** The next start gives exactly one of: the live data untouched and an ended request, or the copied data. */
async function nextStart(f: Fixture, outcome: "interrupted" | "failed" | "completed") {
  const handoff = recoverBackupHandoff(f.database, f.attachments, f.policy), completed = outcome === "completed";
  expect(handoff !== null).toBe(completed);
  if (completed) {
    expect(() => new SqliteStateStore(f.database)).toThrow(/security_fence/);
    await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: f.attachments });
  }
  const names = completed ? ["Before"] : ["After", "Before"], opened = new SqliteStateStore(f.database);
  try {
    if (handoff) finishBackupHandoff(f.database, handoff, opened);
    expect(opened.listProjects().map(project => project.name).sort()).toEqual(names);
    expect(existsSync(join(f.attachments, "live-only"))).toBe(!completed);
    if (completed) { expect(holdsInstallationToken(opened, f.token)).toBe(false); expect(opened.getAuthenticationPolicy().mode).toBe("token"); }
    else expect(holdsInstallationToken(opened, f.token)).toBe(true);
    expect(holdsInstallationToken(opened, f.oldToken)).toBe(false);
    addRegistration(opened, { name: "Later", repositoryPath: join(f.root, "post"), port: 4442, executable: "node", args: [] });
  } finally { opened.close(); }
  const state = completed ? "verified" : outcome;
  expect(findControllerRestoreRequest(f.database, () => true)?.state).toBe(state);
  const path = join(`${f.database}.backup-operations`, "handoff.json");
  if (existsSync(path)) expect(JSON.parse(readFileSync(path, "utf8")).payload.state).toBe(state);
  // Never a second time: the work done since the restore stays.
  expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull();
  const check = new SqliteStateStore(f.database); try { expect(check.listProjects().map(project => project.name).sort()).toEqual([...names, "Later"].sort()); } finally { check.close(); }
}

const ALICE: BackupOwner = { kind: "account", accountId: "alice" };
describe("SIGKILL during a restore", { timeout: 40_000 }, () => {
  it.each(["request-linked", "before-requested", "requested", "before-maintenance", "maintenance", "before-executing"])("at %s leaves the live installation and an interrupted request", async point => {
    const f = await fixture(ALICE); await kill(f, point); await nextStart(f, "interrupted");
  });
  it.each(["executing", "published", "restore-intent", "old-database-moved", "database-swapped", "attachments-swapped", "before-restore-verified", "restore-verified", "before-receipt", "receipt"])("at %s completes exactly one restore", async point => {
    const f = await fixture(ALICE); await kill(f, point); await nextStart(f, "completed");
  });
  it.each([["installation", "maintenance", "interrupted"], ["installation", "database-swapped", "completed"], ["operator", "maintenance", "interrupted"], ["operator", "database-swapped", "completed"]] as const)("of the %s at %s ends as %s", async (kind, point, outcome) => {
    const f = await fixture({ kind }); await kill(f, point); await nextStart(f, outcome);
  });
  it.each(["before-failed", "failed", "request-failed"])("at %s, while the start ends a restore whose copy has gone, leaves the live installation and a failed request", async point => {
    const f = await fixture(ALICE); await kill(f, "executing"); rmSync(join(f.policy.directory!, f.input.backupId), { recursive: true });
    await kill(f, point, true); await nextStart(f, "failed");
  });
  it("at published completes the restore from its staged copy although the copy has gone", async () => {
    const f = await fixture(ALICE); await kill(f, "published"); rmSync(join(f.policy.directory!, f.input.backupId), { recursive: true }); await nextStart(f, "completed");
  });
  it("again during the recovery itself completes the same restore", async () => {
    const f = await fixture(ALICE); await kill(f, "executing"); await kill(f, "old-database-moved", true); await kill(f, "before-restore-verified", true); await nextStart(f, "completed");
  });
});
