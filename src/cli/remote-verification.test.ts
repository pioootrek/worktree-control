// test-tier: heavy (durable SQLite stores)
import { randomBytes, randomUUID } from "node:crypto";
import { acquireControllerLock } from "@/server/controller-lock";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/sqlite-store";
import { IdentityService } from "@/server/modules/identity";
import { LinuxWorkerRecoveryHost } from "@/server/infrastructure/git";
import { linuxRecoveryIdentity } from "@/server/infrastructure/git/remote-worker-recovery";
import { tokenModeIdentity } from "@/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { WorkerRecoveryService, type WorkerReceipt } from "@/server/modules/remote-verification";
import { resolveAppPaths } from "@/server/paths";
import { authenticateOfflineActor } from "./offline-actor";
import { loadRemoteVerificationConfig, readRemoteWorkerToken, remoteVerificationConfigSchema, runRemoteVerificationCommand } from "./remote-verification";
import { SessionDescribeError } from "./session-describe";
import { runWorkerRecoveryCommand } from "./worker-recovery-commands";

const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function directory() { const root = mkdtempSync(join(tmpdir(), "wtc-remote-cli-")); roots.push(root); return root; }
/** Offers exactly one CLI credential: the retired owner variable stays empty. */
function stubCredential(token: string) { vi.stubEnv("WORKTREE_CONTROL_OWNER_TOKEN", ""); vi.stubEnv("WORKTREE_CONTROL_TOKEN", token); }
/**
 * Test setup only: an active agent and its token written through the store's
 * principal and credential writers, as an earlier release left them. No
 * identity command or service method issues agent tokens any more (D3-1c):
 * `account.token_issue` does, in better-auth. The stored verifier is the one
 * the given token-mode identity service expects for an agent token (the
 * synthetic agent verifier, OPEN-19), so the token is one the controller's
 * real token mode accepts; the test never picks the verifier itself.
 */
function seedAgentToken(store: SqliteStateStore, principalId: string, identity: Pick<IdentityService, "syntheticAgentTokenVerifier">): { id: string; token: string } {
  store.savePrincipal({ id: principalId, kind: "agent", status: "active" }, "fixture");
  const id = randomUUID(), token = `wts_${id}_${randomBytes(32).toString("hex")}`;
  store.saveCredential({ id, principalId, kind: "agent_token", label: "fixture", tokenPrefix: `wts_${id}`,
    verifierHash: identity.syntheticAgentTokenVerifier(token), status: "active", expiresAt: null,
    createdAt: new Date().toISOString(), revokedAt: null, lastUsedAt: null }, "fixture");
  return { id, token };
}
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

it("provisions a worker-only revocable token into a private file with the installation token and never returns the secret", async () => {
  const root = directory(), paths = resolveAppPaths(root), tokenFile = join(root, "worker-token");
  const store = new SqliteStateStore(paths.databasePath);
  // Token mode lets the installation token provision workers; the caller granted
  // remote submission is an agent, since owners are historical (D3-1a).
  const { installationToken } = tokenModeIdentity(store);
  store.savePrincipal({ id: "remote-caller", kind: "agent", status: "active" }, "fixture");
  const local = store.addProject({ name: "Fixture", repositoryPath: root, port: 3199, executable: "", args: [], launchPreset: "none" });
  store.close();
  stubCredential(installationToken);
  const file = join(root, "provision.json");
  writeFileSync(file, JSON.stringify({ project: { id: "project", name: "Fixture", sourceRemote: "origin" }, worker: { id: "worker", name: "Fixture" }, localProjectId: local.id, presetIds: ["node:test"], callerPrincipalIds: ["remote-caller"], workerTokenFile: tokenFile }));
  const lines: string[] = [];
  await runRemoteVerificationCommand(["provision", "--file", file], paths, line => lines.push(line));
  const token = readRemoteWorkerToken(tokenFile);
  expect(lines.join("\n")).not.toContain(token);
  expect(lines.join("\n")).not.toContain(installationToken);
  expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
  const provisioned = JSON.parse(lines[0]) as { credentialId: string; workerPrincipalId: string };
  const reopened = new SqliteStateStore(paths.databasePath);
  const currentIdentity = new IdentityService(reopened);
  expect(currentIdentity.authenticateBearer(token)).toMatchObject({ principalId: provisioned.workerPrincipalId, authenticationMethod: "worker_token" });
  expect(reopened.getRemoteWorkerProjectGrant("worker", "project")?.presetIds).toEqual(["node:test"]);
  expect(reopened.getRemotePrincipalProjectGrant("remote-caller", "project")).toMatchObject({ permissions: ["submit", "read"], revokedAt: null });
  reopened.close();
  await runRemoteVerificationCommand(["revoke-token", "--credential-id", provisioned.credentialId], paths, () => undefined);
  const revoked = new SqliteStateStore(paths.databasePath);
  try { expect(() => new IdentityService(revoked).authenticateBearer(token)).toThrow(); }
  finally { revoked.close(); }
  expect(readFileSync(file, "utf8")).not.toContain(token);
  chmodSync(tokenFile, 0o644); expect(() => readRemoteWorkerToken(tokenFile)).toThrow("owner-only");
  chmodSync(tokenFile, 0o600); symlinkSync(tokenFile, join(root, "token-link")); expect(() => readRemoteWorkerToken(join(root, "token-link"))).toThrow();
});

it("revokes only a known worker token: an agent token, an unknown or a non-worker credential is refused and left untouched (D3-1c)", async () => {
  const root = directory(), paths = resolveAppPaths(root);
  const store = new SqliteStateStore(paths.databasePath);
  const fixture = tokenModeIdentity(store);
  const agent = seedAgentToken(store, "agent-holder", fixture.identity);
  const worker = fixture.identity.createWorker(fixture.installation);
  const workerToken = fixture.identity.issueWorkerToken({ principalId: worker.id, label: "fixture" }, fixture.installation);
  store.close();
  const stored = () => {
    const reader = new SqliteStateStore(paths.databasePath);
    try { return { agent: reader.listPrincipalCredentials("agent-holder"), worker: reader.listPrincipalCredentials(worker.id) }; }
    finally { reader.close(); }
  };
  const before = stored();
  expect(before.agent).toEqual([expect.objectContaining({ id: agent.id, kind: "agent_token", status: "active" })]);
  stubCredential(fixture.installationToken);
  const lines: string[] = [];
  for (const credentialId of [agent.id, randomUUID()]) {
    await expect(runRemoteVerificationCommand(["revoke-token", "--credential-id", credentialId], paths, line => lines.push(line))).rejects.toThrow("tokenu workera");
  }
  expect(lines).toEqual([]);
  expect(stored()).toEqual(before);
  expect(before.agent[0]!.lastUsedAt).toBeNull();
  // An agent credential cannot revoke even a worker token: it holds no installation authority. The CLI accepts the
  // token under the persisted token mode (it records the use) and refuses only for the missing installation
  // authority, not as an invalid credential; the worker token stays exactly as it was.
  stubCredential(agent.token);
  await expect(runRemoteVerificationCommand(["revoke-token", "--credential-id", workerToken.credential.id], paths, line => lines.push(line)))
    .rejects.toThrowError(expect.objectContaining({ code: "owner_authentication_required" }));
  expect(lines).toEqual([]);
  expect(stored().worker).toEqual(before.worker);
  expect(stored().agent).toEqual([{ ...before.agent[0]!, lastUsedAt: expect.any(String) }]);
  // The agent token still authenticates offline under the persisted token mode: nothing was revoked or rewritten.
  const reopened = new SqliteStateStore(paths.databasePath);
  try { expect(authenticateOfflineActor(reopened, agent.token).actor).toMatchObject({ principalId: "agent-holder", authenticationMethod: "agent_token" }); }
  finally { reopened.close(); }
  // Positive control: the installation token revokes the worker token.
  stubCredential(fixture.installationToken);
  await runRemoteVerificationCommand(["revoke-token", "--credential-id", workerToken.credential.id], paths, line => lines.push(line));
  expect(lines).toEqual([JSON.stringify({ revoked: true })]);
  expect(stored().worker).toEqual([expect.objectContaining({ id: workerToken.credential.id, kind: "worker_token", status: "revoked" })]);
  // Authenticating the agent above recorded its use; it is otherwise as before, and still active.
  expect(stored().agent).toEqual([{ ...before.agent[0]!, lastUsedAt: expect.any(String) }]);
});

it("revokes the new worker token, and only it, when the provisioned token file cannot be created", async () => {
  const root = directory(), paths = resolveAppPaths(root), tokenFile = join(root, "worker-token");
  const store = new SqliteStateStore(paths.databasePath);
  const { installationToken, identity } = tokenModeIdentity(store);
  const agent = seedAgentToken(store, "remote-caller", identity);
  const local = store.addProject({ name: "Fixture", repositoryPath: root, port: 3199, executable: "", args: [], launchPreset: "none" });
  store.close();
  // An existing file: the exclusive create fails after the token was issued.
  writeFileSync(tokenFile, "operator content\n", { mode: 0o600 });
  stubCredential(installationToken);
  const file = join(root, "provision.json"), lines: string[] = [];
  writeFileSync(file, JSON.stringify({ project: { id: "project", name: "Fixture", sourceRemote: "origin" }, worker: { id: "worker", name: "Fixture" }, localProjectId: local.id, presetIds: ["node:test"], callerPrincipalIds: ["remote-caller"], workerTokenFile: tokenFile }));
  await expect(runRemoteVerificationCommand(["provision", "--file", file], paths, line => lines.push(line))).rejects.toThrow("new credential revoked");
  expect(lines).toEqual([]);
  expect(readFileSync(tokenFile, "utf8")).toBe("operator content\n");
  const reopened = new SqliteStateStore(paths.databasePath);
  try {
    const workerPrincipalId = reopened.getRemoteWorker("worker")!.principalId;
    expect(reopened.listPrincipalCredentials(workerPrincipalId)).toEqual([expect.objectContaining({ kind: "worker_token", status: "revoked" })]);
    expect(reopened.listPrincipalCredentials("remote-caller")).toEqual([expect.objectContaining({ id: agent.id, kind: "agent_token", status: "active", revokedAt: null })]);
  } finally { reopened.close(); }
});

it("refuses recovery verbs here: they are a command of their own, with the lock as authority", async () => {
  const paths = resolveAppPaths(directory());
  for (const args of [["inspect"], ["reconcile", "--attempt-id", "attempt", "--operation-id", "operation"], ["unknown"]]) await expect(runRemoteVerificationCommand(args, paths)).rejects.toThrow("Usage: remote-verification");
  expect(existsSync(paths.databasePath)).toBe(false);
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
