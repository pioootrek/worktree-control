// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { acquireControllerLock } from "@/server/controller-lock";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/sqlite-store";
import { LinuxWorkerRecoveryHost } from "@/server/infrastructure/git";
import { linuxRecoveryIdentity } from "@/server/infrastructure/git/remote-worker-recovery";
import { WorkerRecoveryService, type WorkerReceipt } from "@/server/modules/remote-verification";
import { resolveAppPaths } from "@/server/paths";
import { loadRemoteVerificationConfig, readRemoteWorkerToken, remoteVerificationConfigSchema } from "./remote-verification";
import { SessionDescribeError } from "./session-describe";
import { runWorkerRecoveryCommand } from "./worker-recovery-commands";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function directory() { const root = mkdtempSync(join(tmpdir(), "wtc-remote-cli-")); roots.push(root); return root; }

it("validates worker-local pinned setup and preparation bounds while leaving older mappings disabled", () => {
  const mapping = { projectId: "project", localProjectId: "local", sourceCachePath: "/fixture/cache", sourceRemote: "origin", presetIds: ["node:test"] };
  const config = { version: 1, worker: { workerId: "worker", origin: "https://worker.invalid", tokenFile: "/fixture/token", workspaceRoot: "/fixture/attempts", mappings: [mapping] } };
  expect(remoteVerificationConfigSchema.parse(config).worker!.mappings[0].dependencySetup).toBeUndefined();
  const policy = { kind: "pnpm", nodeExecutable: "/tools/node", nodeVersion: "24.15.0", pnpmEntryPoint: "/tools/pnpm.cjs", pnpmVersion: "11.5.2", scripts: "trusted-repository" };
  const parse = (extra: object) => remoteVerificationConfigSchema.safeParse({ ...config, worker: { ...config.worker, mappings: [{ ...mapping, ...extra }] } }).success;
  expect(parse({ dependencySetup: policy, preparationTimeoutMs: 600_000 })).toBe(true);
  for (const override of [{ scripts: undefined }, { scripts: "automatic" }, { nodeExecutable: "node" }, { pnpmEntryPoint: "https://example.invalid/pnpm" }, { pnpmVersion: "latest" }, { pnpmVersion: "10.0.0" }, { nodeVersion: ">=24" }, { command: "pnpm install" }]) {
    expect(parse({ dependencySetup: { ...policy, ...override } })).toBe(false);
  }
  for (const preparationTimeoutMs of [0, 999, 1_800_001]) expect(parse({ preparationTimeoutMs })).toBe(false);
});

it("requires production TLS or an explicit numeric loopback fixture and rejects unknown configuration", () => {
  expect(remoteVerificationConfigSchema.safeParse({ version: 1, listener: { host: "0.0.0.0", port: 443, allowLoopbackHttpFixture: true } }).success).toBe(false);
  expect(remoteVerificationConfigSchema.safeParse({ version: 1, listener: { host: "127.0.0.1", port: 18000 } }).success).toBe(false);
  expect(remoteVerificationConfigSchema.safeParse({ version: 1, listener: { host: "127.0.0.1", port: 18000, allowLoopbackHttpFixture: true } }).success).toBe(true);
  expect(remoteVerificationConfigSchema.safeParse({ version: 2, listener: { host: "127.0.0.1", port: 18000, allowLoopbackHttpFixture: true } }).success).toBe(false);
  expect(loadRemoteVerificationConfig(undefined)).toBeNull();
});

it("names no store row in a mapping, takes an optional token file and refuses a non-boolean exposure field", () => {
  const mapping = { projectId: "p".repeat(160), localProjectId: "local", sourceCachePath: "/fixture/cache", sourceRemote: "origin", presetIds: ["node:test"] };
  const worker = { workerId: "worker", origin: "https://worker.invalid", workspaceRoot: "/fixture/attempts", mappings: [mapping] };
  expect(remoteVerificationConfigSchema.parse({ version: 1, worker }).worker).toMatchObject({ mappings: [{ projectId: "p".repeat(160) }] });
  expect(remoteVerificationConfigSchema.parse({ version: 1, worker }).worker).not.toHaveProperty("tokenFile");
  expect(remoteVerificationConfigSchema.safeParse({ version: 1, worker: { ...worker, mappings: [{ ...mapping, projectId: "a project" }] } }).success).toBe(false);
  for (const extra of [{ tokenFile: "relative/token" }, { tokenFile: "" }, { tokenFile: null }, { token: "inline-secret-value" }]) {
    expect(remoteVerificationConfigSchema.safeParse({ version: 1, worker: { ...worker, ...extra } }).success, JSON.stringify(extra)).toBe(false);
  }
  const listener = { host: "10.0.0.2", port: 18000, keyFile: "/fixture/key", certFile: "/fixture/cert" };
  expect(remoteVerificationConfigSchema.parse({ version: 1, listener }).listener!.acknowledgeOpenModeExposure).toBe(false);
  expect(remoteVerificationConfigSchema.parse({ version: 1, listener: { ...listener, acknowledgeOpenModeExposure: true } }).listener!.acknowledgeOpenModeExposure).toBe(true);
  for (const acknowledgeOpenModeExposure of ["true", 1, null]) {
    expect(remoteVerificationConfigSchema.safeParse({ version: 1, listener: { ...listener, acknowledgeOpenModeExposure } }).success).toBe(false);
  }
});

it("reads the worker credential only from an owner-only regular file, as opaque visible ASCII, and names neither path nor content", () => {
  const root = directory(), file = join(root, "worker-credential");
  const store = (content: string, mode = 0o600) => { rmSync(file, { force: true }); writeFileSync(file, content, { mode }); chmodSync(file, mode); };
  const refusal = (path = file) => { try { readRemoteWorkerToken(path); } catch (error) { return (error as Error).message; } return "accepted"; };
  for (const token of [`wsi_${"a".repeat(64)}`, `wts_${randomUUID()}_${"b".repeat(64)}`, "x".repeat(16), "~!".repeat(1024)]) {
    store(`${token}\n`); expect(readRemoteWorkerToken(file)).toBe(token);
  }
  for (const content of ["", "x".repeat(15), "x".repeat(2049), "x".repeat(5000), "with a space inside it", "two-lines-of-it\nsecond-line-of-it", "\u0142".repeat(20)]) {
    store(content); expect(refusal(), JSON.stringify(content.slice(0, 20))).toBe("Invalid worker token file.");
  }
  for (const mode of [0o644, 0o640, 0o604]) { store("valid-credential-value", mode); expect(refusal()).toBe("Worker token must be in an owner-only regular file."); }
  store("valid-credential-value");
  symlinkSync(file, join(root, "link"));
  expect(refusal(join(root, "link"))).toBe("Worker token file could not be opened as a regular file.");
  expect(refusal(join(root, "missing"))).toBe("Worker token file could not be opened as a regular file.");
  expect(refusal(root)).toBe("Worker token must be in an owner-only regular file.");
});

/** A worker that started one attempt in an earlier boot of this very machine: only the boot of the journal is simulated. */
function stoppedWorker() {
  const root = directory(), paths = resolveAppPaths(join(root, "data"), join(root, "state")), workspaces = join(root, "attempts"), cache = join(root, "cache");
  const lines: string[] = [], store = new SqliteStateStore(paths.databasePath);
  try {
    for (const path of [workspaces, cache]) mkdirSync(path, { mode: 0o700 });
    const earlier = new LinuxWorkerRecoveryHost(paths.databasePath, () => ({ host: linuxRecoveryIdentity().host, boot: "11111111-1111-4111-8111-111111111111" }));
    const receipt = (attemptId: string): WorkerReceipt => ({ assignment: { attemptId, requestId: `request-${attemptId}`, projectId: "project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) },
      localRunId: `run-${attemptId}`, reports: [], acknowledgedSequence: 0, cancellationRequested: false });
    for (const [attemptId, host] of [["rebooted", earlier], ["this-boot", new LinuxWorkerRecoveryHost(paths.databasePath)]] as const) {
      const accepted = receipt(attemptId); store.remoteConnection.accept(accepted);
      new WorkerRecoveryService(store.remoteConnection, host).recordStart(accepted, workspaces, cache);
    }
    store.remoteConnection.accept(receipt("legacy"));
  } finally { store.close(); }
  const directories = ["--data-dir", paths.dataDirectory, "--state-dir", paths.stateDirectory];
  const run = (...args: string[]) => runWorkerRecoveryCommand([...args, ...directories], { write(line) { lines.push(line); }, reportError() {} });
  /** The public error of a refused command, which prints nothing and names no file. */
  const refusal = async (...args: string[]) => {
    const printed = lines.length, error = await run(...args).then(() => null, (caught: unknown) => caught);
    expect(error).toBeInstanceOf(SessionDescribeError); expect(lines).toHaveLength(printed); expect(JSON.stringify((error as SessionDescribeError).error)).not.toContain(root);
    const { category, reason, effect } = (error as SessionDescribeError).error; return [category, reason, effect];
  };
  return { paths, lines, run, refusal };
}

describe.skipIf(process.platform !== "linux")("the recovery commands of a stopped worker", () => {
  it("inspects without a change and reconciles with the lock alone, whatever credential the environment holds", async () => {
    const f = stoppedWorker(), before = readFileSync(f.paths.databasePath);
    for (const name of ["WORKTREE_CONTROL_TOKEN", "WORKTREE_CONTROL_OWNER_TOKEN"]) vi.stubEnv(name, "FAKE_INVALID_CREDENTIAL");
    await f.run("inspect"); await f.run("inspect", "--attempt-id", "legacy");
    const [all, one] = f.lines.map(line => JSON.parse(line) as { attempts: Array<Record<string, unknown>> });
    expect(all!.attempts.map(({ attemptId, blocked, recoverable, code }) => [attemptId, blocked, recoverable, code])).toEqual([
      ["rebooted", true, true, "recovery_ready_after_reboot"], ["this-boot", true, false, "recovery_same_boot_unconfirmed"], ["legacy", true, false, "recovery_provenance_missing"]]);
    expect(one!.attempts).toEqual([all!.attempts[2]]);
    expect(readFileSync(f.paths.databasePath)).toEqual(before);
    expect(await f.refusal("reconcile", "--attempt-id", "this-boot", "--operation-id", "operation")).toEqual(["conflict", "recovery_same_boot_unconfirmed", "not_started"]);
    await f.run("reconcile", "--attempt-id", "rebooted", "--operation-id", "operation"); await f.run("reconcile", "--attempt-id", "rebooted", "--operation-id", "operation");
    expect(JSON.parse(f.lines[2]!)).toMatchObject({ attemptId: "rebooted", operationId: "operation", principalId: "operator", authenticationMethod: "local_lock" });
    expect(f.lines[3]).toBe(f.lines[2]);
    expect(await f.refusal("reconcile", "--attempt-id", "rebooted", "--operation-id", "another")).toEqual(["conflict", "recovery_operation_conflict", "not_started"]);
    const key = readFileSync(`${f.paths.databasePath}.worker-recovery-key`);
    for (const hidden of ["FAKE_INVALID_CREDENTIAL", "signature", linuxRecoveryIdentity().host, key.toString("hex"), key.toString("base64")]) expect(f.lines.join("\n")).not.toContain(hidden);
    expect(existsSync(f.paths.controllerLockPath)).toBe(false);
  });

  it("refuses both while a controller holds the lock, before the database is opened", async () => {
    const f = stoppedWorker(), before = readFileSync(f.paths.databasePath), lock = acquireControllerLock(f.paths.controllerLockPath);
    try {
      expect(await f.refusal("inspect")).toEqual(["conflict", "worker_recovery_offline_required", null]);
      expect(await f.refusal("reconcile", "--attempt-id", "rebooted", "--operation-id", "operation")).toEqual(["conflict", "worker_recovery_offline_required", "not_started"]);
      expect(lock.held()).toBe(true);
    } finally { lock.release(); }
    expect(readFileSync(f.paths.databasePath)).toEqual(before);
  });
});
