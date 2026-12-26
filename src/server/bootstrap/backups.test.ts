// test-tier: heavy (durable SQLite stores)
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backupOperationIds, type BackupOperationId } from "@/shared/contracts/backup-operations";
import { decodeBackupResult } from "@/shared/contracts/backup-results";
import { SqliteStateStore } from "../sqlite-store";
import { BackupError, BackupOperations, backupPolicySchema, RestoreOperations, type BackupOwner } from "../modules/backups";
import { changeAdmin, createAdminAccount, createAgentAccount, createHumanAccount, disableAccount } from "../modules/backups/fixtures/backup-accounts";
import { OperationError, publicError, type BackupOperationPorts, type StoredPrincipal } from "../modules/operations";
import { RestoreRequestError } from "../restore-requests";
import type { AccountId } from "@/shared/contracts/operations";
import { backupFailure, backupOwnerPermitted, backupPorts } from "./backups";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const INSTALLATION = { kind: "installation" } as const, OPERATOR = { kind: "operator" } as const, account = (accountId: string) => ({ kind: "account", accountId: accountId as AccountId }) as const, ALICE = account("alice");
const SECRET = "/srv/secret-host/state.sqlite3 rest:https://user:pass@repo SQLITE_CORRUPT";
const reason = (error: unknown) => { const { category, reason: code } = publicError(backupFailure(error)); return `${category}/${code}`; };
const thrown = async (action: () => unknown) => { try { await action(); } catch (error) { return error; } throw new Error("expected a refusal"); };

function fixture(options: { uiActions?: Array<"create" | "restore">; directory?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "backup-ports-secret-")), databasePath = join(root, "state.sqlite3"), attachmentDirectory = join(root, "attachments");
  const store = new SqliteStateStore(databasePath); let maintenance = false;
  const policy = backupPolicySchema.parse({ ...(options.directory === false ? {} : { directory: join(root, "copies") }), uiActions: options.uiActions ?? (options.directory === false ? [] : ["create", "restore"]) });
  const backups = new BackupOperations(policy, { databasePath, attachmentDirectory, applicationVersion: "fixture", source: store, estimateBytes: () => store.backupEstimateBytes(), permitted: () => true, maintenance: () => maintenance });
  const restores = new RestoreOperations(backups, databasePath, attachmentDirectory, { authentication: () => store.getAuthenticationPolicy(), executionMode: () => "better-auth", enterMaintenance: () => { maintenance = true; }, restart: async () => {}, refused: vi.fn(), failure: vi.fn() });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => store.close(), () => backups.close());
  return { root, store, backups, restores, ports: backupPorts(backups, restores) };
}
const identity = (key: string, local = false, owner: StoredPrincipal = ALICE) => ({ owner, key, local });
const confirmation = "replace-entire-installation" as const;

describe("who may still have an accepted copy or restore carried out", () => {
  it("decides on the current mode, account and right, and never on installation authority instead", () => {
    const { store } = fixture(); let mode = "better-auth"; const permitted = backupOwnerPermitted(store, () => mode);
    createAdminAccount(store, "alice"); createAdminAccount(store, "bob"); createHumanAccount(store, "carol"); createAgentAccount(store, "robot");
    const who: Record<string, BackupOwner> = { installation: INSTALLATION, operator: OPERATOR, admin: ALICE, human: account("carol"), agent: account("robot"), unknown: account("nobody"), named: account("installation") };
    const allowed = () => Object.keys(who).filter(name => permitted(who[name]!));
    expect(allowed()).toEqual(["operator", "admin"]);
    // The mode decides who holds full authority. An account is decided on its grants alone (`decideForPrincipal`).
    mode = "token"; expect(allowed()).toEqual(["installation", "operator", "admin"]);
    mode = "open"; expect(allowed()).toEqual(["installation", "operator", "admin"]);
    for (const retired of ["legacy", "", "Token"]) { mode = retired; expect(allowed(), retired).toEqual(["admin"]); }
    mode = "better-auth"; changeAdmin(store, "alice", false); expect(permitted(ALICE)).toBe(false);
    changeAdmin(store, "alice"); expect(permitted(ALICE)).toBe(true); disableAccount(store, "alice"); expect(permitted(ALICE)).toBe(false);
  });
});

describe("the failures of the backups", () => {
  it.each([
    [new BackupError("backup_forbidden"), "forbidden/backup_forbidden"], [new BackupError("backup_busy"), "busy/backup_busy"], [new BackupError("backup_limit"), "conflict/backup_limit"],
    [new BackupError("backup_limit", 409, { reason: "filesystem_space", current: 1, required: 2, maximum: 3 }), "conflict/backup_limit_filesystem_space"],
    [new BackupError("backup_invalid"), "conflict/backup_invalid"], [new BackupError("backup_failed"), "unavailable/backup_failed"], [new BackupError("backup_missing"), "not_found/backup_not_found"], [new BackupError("backup_destination"), "conflict/backup_destination_not_configured"],
    [new RestoreRequestError("conflict", SECRET), "conflict/backup_request_conflict"], [new RestoreRequestError("changed", SECRET), "conflict/backup_changed"], [new RestoreRequestError("invalid", SECRET), "conflict/backup_invalid"], [new RestoreRequestError("limit", SECRET), "conflict/backup_limit_restore_history"],
    [new OperationError("conflict", "remote_configuration_invalid"), "conflict/remote_configuration_invalid"],
    [new Error(SECRET), "unavailable/backup_failed"], [Object.assign(new Error(SECRET), { code: "backup_busy" }), "unavailable/backup_failed"], [SECRET, "unavailable/backup_failed"], [null, "unavailable/backup_failed"],
  ] as const)("answers %s with a fixed code", (error, expected) => {
    expect(reason(error)).toBe(expected); expect(JSON.stringify(publicError(backupFailure(error)))).not.toContain("secret");
  });
  it("leaves the refusals of the database admission to the shared rule", () => {
    const busy = Object.assign(new Error("busy"), { name: "ExclusiveConnectionError", code: "busy" }); expect(backupFailure(busy)).toBe(busy);
  });
  it("lets no path, principal, key, repository or exception through any port", async () => {
    const fail = () => { throw Object.assign(new Error(SECRET), { path: SECRET, cause: new Error(SECRET) }); }, later = async () => fail();
    const ports = backupPorts({ policy: { uiActions: ["create", "restore"] }, overview: fail, create: fail, status: fail, monitorMetadata: fail, remote: { enabled: true, status: fail, reupload: fail, retry: fail } } as unknown as BackupOperations,
      { preview: later, accept: later, status: fail } as unknown as RestoreOperations);
    const calls: Record<keyof BackupOperationPorts, () => unknown> = {
      overview: () => ports.overview(), create: () => ports.create({}, identity("secret-key"), () => {}), preview: () => ports.preview(`backup-${randomUUID()}`, new AbortController().signal),
      restore: () => ports.restore({ backupId: `backup-${randomUUID()}`, confirmation }, identity("secret-key"), async () => {}), status: () => ports.status({ operationId: randomUUID() }), monitor: () => ports.monitor(),
      remoteStatus: () => ports.remoteStatus(), remoteReupload: () => ports.remoteReupload({ backupId: `backup-${randomUUID()}` }, false, () => {}), remoteRetry: () => ports.remoteRetry({ backupId: `backup-${randomUUID()}`, generation: 1 }, false, () => {}),
      remoteRebind: () => ports.remoteRebind({ from: "a".repeat(64), targetConfigPath: "/srv/secret-host/restic.json", generation: 1 }, async () => {}),
    };
    expect(Object.keys(calls).sort()).toEqual(Object.keys(ports).sort());
    for (const [name, call] of Object.entries(calls)) {
      const error = await thrown(call); expect(error, name).toBeInstanceOf(OperationError);
      const { category, reason: code } = publicError(error); expect(`${category}/${code}`, name).toBe(name === "remoteRebind" ? "conflict/backup_offline_required" : "unavailable/backup_failed");
      expect(`${(error as Error).message}${JSON.stringify(error)}${JSON.stringify(publicError(error))}${String((error as Error).cause ?? "")}`, name).not.toMatch(/secret|SQLITE|rest:/);
    }
  });
});

describe("the ports on a running controller", () => {
  it("serve a copy from its acceptance to its restore, in the released results", async () => {
    const { root, backups, ports } = fixture(), commit = vi.fn();
    const decoded = <N extends BackupOperationId>(id: N, value: unknown) => { expect(backupOperationIds).toContain(id); const text = JSON.stringify(value); for (const hidden of [root, "/copies", "alice", "ports-key"]) expect(text, id).not.toContain(hidden); return decodeBackupResult(id, value); };
    const created = decoded("backup.create", ports.create({}, identity("ports-key"), commit)); expect(commit).toHaveBeenCalledOnce(); expect(created.state).toBe("queued");
    await backups.drain();
    expect(decoded("backup.status", ports.status({ operationId: created.operationId }))).toMatchObject({ kind: "create", state: "succeeded" });
    expect(ports.status({ owner: ALICE, key: "ports-key", request: "create" })).toMatchObject({ kind: "create", operationId: created.operationId });
    expect(decoded("backup.overview", ports.overview())).toMatchObject({ policy: { destinations: [{ id: "default" }], networkActions: ["create", "restore"] }, copies: [{ id: created.backupId, verification: "verified" }], operations: [{ operationId: created.operationId }] });
    decoded("backup.monitor", ports.monitor()); decoded("backup.remote_status", ports.remoteStatus());
    expect(decoded("backup.preview", await ports.preview(created.backupId, new AbortController().signal))).toMatchObject({ backup: { id: created.backupId }, attachments: 0, applicationVersion: "fixture", needsOperatorOnHost: true });
    const accepted = vi.fn(async () => {}), restore = decoded("backup.restore", await ports.restore({ backupId: created.backupId, confirmation }, identity("ports-key"), accepted)); expect(accepted).toHaveBeenCalledOnce();
    expect(restore).toMatchObject({ backupId: created.backupId, state: "requested" });
    expect(decoded("backup.status", ports.status({ operationId: restore.operationId }))).toEqual({ kind: "restore", ...restore });
    // One key, two requests: the caller says which one it means.
    expect(ports.status({ owner: ALICE, key: "ports-key", request: "restore" })).toEqual({ kind: "restore", ...restore });
  });
  it("stop a check whose caller has left", async () => {
    const { backups, ports } = fixture(), commit = vi.fn(async () => {}); const { backupId } = ports.create({}, identity("k"), () => {}); await backups.drain();
    expect(reason(await thrown(() => ports.preview(backupId, AbortSignal.abort())))).toBe("unavailable/backup_failed");
    expect(reason(await thrown(() => ports.restore({ backupId, confirmation }, identity("k"), commit, AbortSignal.abort())))).toBe("unavailable/backup_failed"); expect(commit).not.toHaveBeenCalled();
  });
  it("find nothing for an unknown request or another principal", async () => {
    const { backups, ports } = fixture(); ports.create({}, identity("mine"), () => {}); await backups.drain();
    for (const request of [{ operationId: randomUUID() }, { owner: account("bob"), key: "mine", request: "create" as const }, { owner: ALICE, key: "mine", request: "restore" as const }, { owner: ALICE, key: "min", request: "create" as const }])
      expect(reason(await thrown(() => ports.status(request)))).toBe("not_found/backup_not_found");
    expect(reason(await thrown(() => ports.preview(`backup-${randomUUID()}`, new AbortController().signal)))).toBe("not_found/backup_not_found");
  });
  it("apply the allowed network actions to the network alone, before any commit", async () => {
    const { root, backups, ports } = fixture({ uiActions: [] }), commit = vi.fn(), backupId = `backup-${randomUUID()}`, target = join(root, "operator-copy");
    for (const call of [() => ports.create({}, identity("k"), commit), () => ports.restore({ backupId, confirmation }, identity("k"), async () => commit()), () => ports.remoteReupload({ backupId }, false, commit), () => ports.remoteRetry({ backupId, generation: 1 }, false, commit)])
      expect(reason(await thrown(call))).toBe("conflict/backup_policy");
    expect(commit).not.toHaveBeenCalled(); expect(ports.overview().operations).toEqual([]);
    ports.create({ path: target }, identity("k", true, OPERATOR), commit); await backups.drain(); expect(commit).toHaveBeenCalledOnce(); expect(existsSync(join(target, "manifest.json"))).toBe(true);
    expect(reason(await thrown(() => ports.restore({ backupId, confirmation }, identity("k", true, OPERATOR), async () => {})))).toBe("not_found/backup_not_found");
  });
  it("refuse what needs a stopped controller, a destination or a remote repository", async () => {
    const { root, ports } = fixture({ directory: false }), commit = vi.fn(), backupId = `backup-${randomUUID()}`;
    expect(ports.overview().policy.destinations).toEqual([]);
    expect(reason(await thrown(() => ports.create({}, identity("k", true, OPERATOR), commit)))).toBe("conflict/backup_destination_not_configured");
    expect(reason(await thrown(() => ports.restore({ path: join(root, "copy"), confirmation }, identity("k", true, OPERATOR), async () => commit())))).toBe("conflict/backup_offline_required");
    expect(reason(await thrown(() => ports.remoteRebind({ from: "a".repeat(64), targetConfigPath: "/x/y", generation: 1 }, async () => commit())))).toBe("conflict/backup_offline_required");
    expect(reason(await thrown(() => ports.remoteReupload({ backupId }, true, commit)))).toBe("conflict/remote_backup_not_configured");
    expect(reason(await thrown(() => ports.remoteRetry({ backupId, generation: 1 }, true, commit)))).toBe("conflict/remote_backup_not_configured");
    expect(commit).not.toHaveBeenCalled();
  });
});
