// test-tier: heavy (durable SQLite stores)
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { acquireControllerLock } from "@/server/controller-lock";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/sqlite-store";
import { IdentityService } from "@/server/modules/identity";
import { LinuxWorkerRecoveryHost } from "@/server/infrastructure/git";
import { openRemoteRecoveryInspection } from "@/server/infrastructure/sqlite/remote-connection-inspection";
import { tokenModeIdentity } from "@/server/infrastructure/sqlite/fixtures/token-mode-identity";
import { WorkerRecoveryService, type WorkerReceipt } from "@/server/modules/remote-verification";
import { RECOVERY_STATE_MACHINE_ACTOR, recoveryStateMachinePort } from "@/server/modules/remote-verification/fixtures/recovery-authority";
import { resolveAppPaths } from "@/server/paths";
import { authenticateOfflineActor } from "./offline-actor";
import { loadRemoteVerificationConfig, readRemoteWorkerToken, remoteVerificationConfigSchema, runRemoteVerificationCommand } from "./remote-verification";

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
/**
 * Token-mode credentials of a fresh installation (D3-1a): the installation
 * token, a worker whose token the installation issued, and a seeded agent
 * token. Owner sessions are retired.
 */
function currentCredentials(store: SqliteStateStore) {
  const fixture = tokenModeIdentity(store);
  const agent = seedAgentToken(store, "remote-caller", fixture.identity);
  const worker = fixture.identity.createWorker(fixture.installation);
  const workerToken = fixture.identity.issueWorkerToken({ principalId: worker.id, label: "fixture" }, fixture.installation).token;
  return { installation: fixture.installationToken, agent: agent.token, worker: workerToken };
}
/** A receipt accepted without a recovery journal, as an older worker left it. */
const legacyReceipt = (): WorkerReceipt => ({ assignment: { attemptId: "legacy-attempt", requestId: "request", projectId: "project", workerId: "worker", presetId: "node:test", commitSha: "a".repeat(40) },
  localRunId: "missing-run", reports: [], acknowledgedSequence: 0, cancellationRequested: false });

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

it("refuses offline inspect to every current credential without creating evidence, updating credentials or changing SQLite bytes", async () => {
  // Owner-only recovery has no current authority until D3-12: the CLI refuses
  // inspection and reconciliation to installation, agent and worker alike.
  const root = directory(), paths = resolveAppPaths(root);
  const store = new SqliteStateStore(paths.databasePath), credentials = currentCredentials(store);
  store.remoteConnection.accept(legacyReceipt());
  store.close();
  const before = readFileSync(paths.databasePath), lines: string[] = [];
  for (const token of [credentials.installation, credentials.agent, credentials.worker]) {
    stubCredential(token);
    await expect(runRemoteVerificationCommand(["inspect"], paths, line => lines.push(line))).rejects.toThrow();
    await expect(runRemoteVerificationCommand(["inspect", "--attempt-id", "legacy-attempt"], paths, line => lines.push(line))).rejects.toThrow();
  }
  expect(lines).toEqual([]);
  expect(readFileSync(paths.databasePath)).toEqual(before);
  expect(existsSync(`${paths.databasePath}.worker-recovery-key`)).toBe(false);
  for (const token of [credentials.installation, credentials.agent, credentials.worker]) {
    stubCredential(token);
    await expect(runRemoteVerificationCommand(["reconcile", "--attempt-id", "legacy-attempt", "--operation-id", "operation"], paths, line => lines.push(line))).rejects.toThrow();
  }
  expect(lines).toEqual([]);
  expect(existsSync(`${paths.databasePath}.worker-recovery-key`)).toBe(false);
  // The read-only inspection itself, below the refused CLI boundary, through
  // the test-only state-machine port: it still reports the missing provenance
  // and changes no byte.
  const inspected = readFileSync(paths.databasePath);
  const lock = acquireControllerLock(paths.controllerLockPath);
  try {
    const inspection = openRemoteRecoveryInspection(paths.databasePath);
    try {
      const recovery = new WorkerRecoveryService(inspection.connection, new LinuxWorkerRecoveryHost(paths.databasePath), recoveryStateMachinePort());
      expect(recovery.inspectAll(RECOVERY_STATE_MACHINE_ACTOR)).toEqual([expect.objectContaining({ attemptId: "legacy-attempt", blocked: true, recoverable: false, code: "recovery_provenance_missing" })]);
      expect(() => new WorkerRecoveryService(inspection.connection, new LinuxWorkerRecoveryHost(paths.databasePath), inspection.identity).inspectAll(RECOVERY_STATE_MACHINE_ACTOR)).toThrow();
    } finally { inspection.close(); }
  } finally { lock.release(); }
  expect(readFileSync(paths.databasePath)).toEqual(inspected);
  expect(existsSync(`${paths.databasePath}.worker-recovery-key`)).toBe(false);
});

it("refuses offline inspect to every agent token as an invalid credential, exactly as a wrong token, without output or change", async () => {
  // No agent can authorize inspection, so the inspection-only lookup hides agent tokens before verification: a
  // valid account token and a valid synthetic token get the refusal of a wrong or unknown token, never the later
  // authority refusal that would tell a valid agent token from a wrong one.
  const root = directory(), paths = resolveAppPaths(root);
  const store = new SqliteStateStore(paths.databasePath), credentials = currentCredentials(store);
  // An agent holding a token exactly as account.token_issue stores it: the `wts_` wire format, the plain SHA-256
  // of the whole token, the same store writer, active and unexpired. Inspection has no installation authority, so
  // without the filter this plain verifier would match.
  const accountAgent = randomUUID(), tokenId = randomUUID(), accountToken = `wts_${tokenId}_${randomBytes(32).toString("hex")}`;
  store.savePrincipal({ id: accountAgent, kind: "agent", status: "active" }, "fixture");
  store.accountAdministration().issueToken({
    accountId: accountAgent, tokenId, label: "account", verifierHash: createHash("sha256").update(accountToken, "utf8").digest("hex"),
    expiresAt: "2999-01-01T00:00:00.000Z", at: new Date().toISOString(), author: { principalId: "installation", authenticationMethod: "installation_token" },
  });
  store.remoteConnection.accept(legacyReceipt());
  const stored = (reader: SqliteStateStore) => ({ account: reader.listPrincipalCredentials(accountAgent), synthetic: reader.listPrincipalCredentials("remote-caller") });
  const credentialsBefore = stored(store);
  store.close();
  expect(credentialsBefore.account).toEqual([expect.objectContaining({ id: tokenId, kind: "agent_token", status: "active", lastUsedAt: null })]);
  expect(credentialsBefore.synthetic).toEqual([expect.objectContaining({ kind: "agent_token", status: "active", lastUsedAt: null })]);
  const wrongSecret = `wts_${tokenId}_${randomBytes(32).toString("hex")}`, unknown = `wts_${randomUUID()}_${randomBytes(32).toString("hex")}`;
  const before = readFileSync(paths.databasePath), lines: string[] = [];
  const refusal = async (token: string, args: string[]) => {
    stubCredential(token);
    const error = await runRemoteVerificationCommand(args, paths, line => lines.push(line)).then(() => null, (caught: unknown) => caught);
    return error instanceof Error ? { name: error.name, code: (error as { code?: unknown }).code, message: error.message } : error;
  };
  for (const form of [["inspect"], ["inspect", "--attempt-id", "legacy-attempt"]]) {
    const wrong = await refusal(unknown, form);
    expect(wrong).toMatchObject({ name: "IdentityError", code: "invalid_credential" });
    for (const token of [accountToken, credentials.agent, wrongSecret]) expect(await refusal(token, form)).toEqual(wrong);
  }
  expect(lines).toEqual([]);
  expect(readFileSync(paths.databasePath)).toEqual(before);
  expect(existsSync(`${paths.databasePath}.worker-recovery-key`)).toBe(false);
  // Below the CLI boundary: the inspection identity refuses both agent tokens at authentication, while a worker
  // token, another credential kind, still authenticates and is refused only by the owner-only recovery check.
  const lock = acquireControllerLock(paths.controllerLockPath);
  try {
    const inspection = openRemoteRecoveryInspection(paths.databasePath);
    try {
      for (const token of [accountToken, credentials.agent]) {
        expect(() => inspection.identity.authenticateBearer(token)).toThrowError(expect.objectContaining({ code: "invalid_credential" }));
      }
      const worker = inspection.identity.authenticateBearer(credentials.worker);
      expect(worker).toMatchObject({ principalKind: "worker", authenticationMethod: "worker_token" });
      expect(() => new WorkerRecoveryService(inspection.connection, new LinuxWorkerRecoveryHost(paths.databasePath), inspection.identity).inspectAll(worker)).toThrow("owner_session_required");
    } finally { inspection.close(); }
  } finally { lock.release(); }
  expect(readFileSync(paths.databasePath)).toEqual(before);
  expect(existsSync(`${paths.databasePath}.worker-recovery-key`)).toBe(false);
  const reopened = new SqliteStateStore(paths.databasePath);
  try { expect(stored(reopened)).toEqual(credentialsBefore); }
  finally { reopened.close(); }
});

it("rejects inspect and reconcile while the controller singleton lock is live", async () => {
  const root = directory(), paths = resolveAppPaths(root);
  const store = new SqliteStateStore(paths.databasePath), { installationToken } = tokenModeIdentity(store);
  store.close(); stubCredential(installationToken);
  const lock = acquireControllerLock(paths.controllerLockPath);
  try {
    await expect(runRemoteVerificationCommand(["inspect"], paths)).rejects.toThrow();
    await expect(runRemoteVerificationCommand(["reconcile", "--attempt-id", "attempt", "--operation-id", "operation"], paths)).rejects.toThrow();
  } finally { lock.release(); }
});

it("rejects agent, worker, install-wide and retired owner-session credentials at the CLI boundary", async () => {
  const root = directory(), paths = resolveAppPaths(root), store = new SqliteStateStore(paths.databasePath);
  const credentials = currentCredentials(store);
  store.remoteConnection.accept(legacyReceipt());
  store.close();
  // A bearer in the retired owner-session format; no such row can exist at the current schema.
  const ownerSessionFormat = `wts_${randomUUID()}_${"0".repeat(64)}`;
  const tokens = [credentials.agent, credentials.worker, credentials.installation, ownerSessionFormat];
  for (const token of tokens) {
    vi.stubEnv("WORKTREE_CONTROL_OWNER_TOKEN", token);
    await expect(runRemoteVerificationCommand(["inspect"], paths)).rejects.toThrow();
    await expect(runRemoteVerificationCommand(["reconcile", "--attempt-id", "legacy-attempt", "--operation-id", "operation"], paths)).rejects.toThrow();
  }
  stubCredential("");
  await expect(runRemoteVerificationCommand(["inspect"], paths)).rejects.toThrow();
  await expect(runRemoteVerificationCommand(["reconcile", "--attempt-id", "attempt", "--operation-id", "operation", "--yes"], paths)).rejects.toThrow("invalid_recovery_arguments");
});
