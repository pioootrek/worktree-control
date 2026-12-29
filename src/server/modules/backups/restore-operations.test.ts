// test-tier: heavy (durable SQLite restores)
import { resumeFixtureSecurity } from "../../infrastructure/sqlite/fixtures/protected-security";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backupOwnerPermitted } from "@/server/bootstrap/backups";
import { directAdmission, type DatabaseAdmission } from "@/server/database-admission";
import { getOwnedRestoreStatus, SecurityFenceError } from "@/server/infrastructure/sqlite";
import { SqliteStateStore } from "@/server/sqlite-store";
import { findControllerRestoreRequest, requestControllerRestore } from "@/server/restore-requests";
import { AuthenticationService } from "@/server/modules/authentication";
import { BackupOperations } from "./backup-operations";
import { ownerKey, type BackupOwner } from "./backup-owner";
import { backupPolicySchema } from "./policy";
import { RESTORE_ANSWER_MS, RestoreOperations, recoverBackupHandoff, finishBackupHandoff, assertBackupHandoffCompleted, assertNoUnfinishedBackupHandoff } from "./restore-operations";
import { writeRecord } from "./records";
import { changeAdmin, createAdminAccount, disableAccount, scopedAgent } from "./fixtures/backup-accounts";
import { addRegistration, holdsInstallationToken, installationActor, storedCredentials } from "../../../../tests/support/stored-state";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); vi.restoreAllMocks(); for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const INSTALLATION = { kind: "installation" } as const, OPERATOR = { kind: "operator" } as const, ALICE: BackupOwner = { kind: "account", accountId: "alice" };
const noCommit = async () => {};
const live = ["After", "Before"], copied = ["Before"];

async function fixture(options: { mode?: string; restartFailure?: string; admission?: DatabaseAdmission; uiActions?: Array<"create" | "restore">; verifierProcess?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), ".s4a-restore-")), database = join(root, "state.sqlite3"), attachments = join(root, "attachments");
  const store = new SqliteStateStore(database), authentication = new AuthenticationService(store);
  const oldToken = authentication.generateToken("fixture").token;
  // A live agent account and its token, issued by the installation actor before the copy (owner sessions are retired,
  // D3-1a): the restore must not let a credential captured in the copy authenticate again.
  const agent = scopedAgent(store, installationActor(store), { label: "captured in the copy" });
  createAdminAccount(store, "alice"); createAdminAccount(store, "bob");
  addRegistration(store, { name: "Before", repositoryPath: root, port: 4400, executable: "node", args: [] });
  const policy = backupPolicySchema.parse({ directory: join(root, "copies"), uiActions: options.uiActions ?? ["create", "restore"] });
  const state = { mode: options.mode ?? "token", maintenance: false };
  const backups = new BackupOperations(policy, { databasePath: database, attachmentDirectory: attachments, applicationVersion: "fixture", source: store, estimateBytes: () => store.backupEstimateBytes(),
    permitted: backupOwnerPermitted(store, () => state.mode), maintenance: () => state.maintenance, admission: options.admission });
  // The check runs in a process of its own, which costs most of a second. Only the cases about the check itself start it.
  if (!options.verifierProcess) vi.spyOn(backups.catalog, "verifyPathAsync").mockImplementation(async source => backups.catalog.verifyPath(source));
  const make = async (key: string) => { const copy = backups.create(OPERATOR, key); await backups.drain(); return copy.backupId; };
  const backupId = await make("copy");
  const newToken = authentication.rotateToken("fixture").token;
  addRegistration(store, { name: "After", repositoryPath: join(root, "second"), port: 4401, executable: "node", args: [] });
  const failure = vi.fn(), refused = vi.fn(), enterMaintenance = vi.fn(() => { state.maintenance = true; }), policyRead = vi.fn(() => store.getAuthenticationPolicy());
  let work: (() => void) | null = null;
  const restart = vi.fn(async (execute: () => void) => { if (options.restartFailure) throw new Error(options.restartFailure); work = execute; });
  const restoresWith = () => new RestoreOperations(backups, database, attachments, { authentication: policyRead, executionMode: () => state.mode as "token", enterMaintenance, restart, refused, failure });
  const restores = restoresWith();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => store.close(), () => backups.close());
  const handoff = join(`${database}.backup-operations`, "handoff.json"), requests = `${database}.restore-requests`;
  const recordOf = (path: string) => JSON.parse(readFileSync(path, "utf8")).payload;
  const requestFiles = () => existsSync(requests) ? readdirSync(requests).filter(name => name.endsWith(".json")).map(name => join(requests, name)) : [];
  return {
    root, database, attachments, store, policy, state, backups, restores, restoresWith, backupId, make, authentication, oldToken, newToken, agent, failure, refused, enterMaintenance, policyRead, restart, handoff,
    request: (owner: BackupOwner = state.mode === "better-auth" ? ALICE : INSTALLATION, key = "restore-one", id = backupId) => ({ owner, backupId: id, key }),
    record: () => recordOf(handoff), requestFiles, requestRecords: () => requestFiles().map(recordOf),
    projects: () => store.listProjects().map(project => project.name).sort(),
    stop: async () => { await backups.close(); store.close(); },
    execute: () => { if (!work) throw new Error("No handoff"); work(); },
    /** The next start: the live data, whether the restore was carried out, and the states left behind. */
    async start(mode: "token" | "open" = "token") {
      const recovered = recoverBackupHandoff(database, attachments, policy);
      if (recovered) {
        expect(() => new SqliteStateStore(database)).toThrow(/security_fence/);
        await resumeFixtureSecurity(database, mode, { attachmentDirectory: attachments });
      }
      const next = new SqliteStateStore(database);
      try { if (recovered) finishBackupHandoff(database, recovered, next); return { recovered, projects: next.listProjects().map(project => project.name).sort() }; }
      finally { next.close(); }
    },
  };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;
/** Nothing of a request is on disk. */
function nothingRecorded(f: Fixture) { expect(f.requestFiles()).toEqual([]); expect(existsSync(f.handoff)).toBe(false); }
function failWriteOf(name: string, matches: (payload: { state: string }) => boolean = () => true) {
  const rename = fs.renameSync;
  return vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to).endsWith(name) && matches(JSON.parse(readFileSync(String(from), "utf8")).payload)) throw Object.assign(new Error(`ENOSPC ${String(to)}`), { code: "ENOSPC" });
    rename(from, to);
  });
}

describe("the acceptance of a restore", () => {
  it("previews one verified copy and records nothing", async () => {
    const f = await fixture({ verifierProcess: true }), preview = await f.restores.preview(f.backupId);
    expect(preview.backup).toMatchObject({ id: f.backupId, verification: "verified" });
    expect(preview.manifest.applicationVersion).toBe("fixture");
    nothingRecorded(f);
    await expect(f.restores.preview(`backup-${randomUUID()}`)).rejects.toThrow("backup_missing");
  });
  it("verifies the copy, commits once, and only then writes", async () => {
    const f = await fixture(), order: string[] = [], verify = f.backups.catalog.verifyAsync.bind(f.backups.catalog);
    vi.spyOn(f.backups.catalog, "verifyAsync").mockImplementation(async id => { const manifest = await verify(id); order.push("verified"); return manifest; });
    const accepted = await f.restores.accept(f.request(), async () => { order.push("commit"); nothingRecorded(f); await Promise.resolve(); });
    expect(order).toEqual(["verified", "commit"]);
    expect(accepted).toMatchObject({ backupId: f.backupId, state: "requested" });
    expect(f.requestRecords()).toMatchObject([{ operationId: accepted.operationId, state: "requested", actor: { actorId: "installation", backupId: f.backupId, idempotencyKey: "restore-one" } }]);
    // Accepted, and still serving.
    expect(f.enterMaintenance).not.toHaveBeenCalled(); expect(f.projects()).toEqual(live);
  });
  it.each([["token", INSTALLATION], ["open", INSTALLATION], ["better-auth", OPERATOR], ["better-auth", ALICE]] as const)("records in %s mode the principal and no credential: %o", async (mode, owner) => {
    const f = await fixture({ mode }), accepted = await f.restores.accept(f.request(owner), noCommit);
    expect(f.record()).toEqual({ format: 3, principal: owner, actor: { actorId: ownerKey(owner), backupId: f.backupId, idempotencyKey: "restore-one" }, operationId: accepted.operationId, createdAt: accepted.createdAt, state: "requested", executionMode: mode, authentication: null });
    f.restores.launch(); await vi.waitFor(() => expect(f.restart).toHaveBeenCalledOnce());
    expect(f.record()).toMatchObject({ state: "maintenance", authentication: { mode: "token" } }); expect(f.enterMaintenance).toHaveBeenCalledOnce();
  });
  it("writes nothing when the commit is refused, and accepts again", async () => {
    const f = await fixture(), commit = vi.fn(async () => { throw new Error("refused"); });
    await expect(f.restores.accept(f.request(), commit)).rejects.toThrow("refused");
    expect(commit).toHaveBeenCalledOnce(); nothingRecorded(f);
    f.restores.launch(); expect(f.restart).not.toHaveBeenCalled(); expect(f.refused).not.toHaveBeenCalled();
    expect((await f.restores.accept(f.request(), noCommit)).state).toBe("requested");
  });
  it("never reaches the commit with a missing, damaged or changing copy", async () => {
    const f = await fixture({ verifierProcess: true }), commit = vi.fn(noCommit), manifest = join(f.policy.directory!, f.backupId, "manifest.json"), good = readFileSync(manifest, "utf8");
    await expect(f.restores.accept(f.request(undefined, "k", `backup-${randomUUID()}`), commit)).rejects.toThrow("backup_missing");
    const verify = f.backups.catalog.verifyAsync.bind(f.backups.catalog);
    const during = vi.spyOn(f.backups.catalog, "verifyAsync").mockImplementationOnce(async id => { const result = await verify(id); writeFileSync(manifest, good.replace('"fixture"', '"changed"')); return result; });
    await expect(f.restores.accept(f.request(), commit)).rejects.toMatchObject({ code: "changed" });
    during.mockRestore(); writeFileSync(manifest, good);
    const data = join(f.policy.directory!, f.backupId, "state.sqlite3"), bytes = readFileSync(data);
    for (const damage of [() => writeFileSync(data, bytes.subarray(0, bytes.length - 4096)), () => { rmSync(data); symlinkSync(f.database, data); }, () => { rmSync(data); linkSync(f.handoff + "x", data); }, () => chmodSync(join(f.policy.directory!, f.backupId), 0o755)]) {
      writeFileSync(f.handoff + "x", bytes, { mode: 0o600 }); damage();
      await expect(f.restores.preview(f.backupId)).rejects.toThrow("backup_invalid"); await expect(f.restores.accept(f.request(), commit)).rejects.toThrow("backup_invalid");
      chmodSync(join(f.policy.directory!, f.backupId), 0o700); rmSync(data, { force: true }); rmSync(f.handoff + "x"); writeFileSync(data, bytes, { mode: 0o600 });
    }
    expect(commit).not.toHaveBeenCalled(); nothingRecorded(f); expect(f.projects()).toEqual(live);
  });
  it("refuses a valid copy that took the place of the recorded one, and takes the recorded one back", async () => {
    const f = await fixture({ verifierProcess: true }), commit = vi.fn(noCommit), copy = join(f.policy.directory!, f.backupId), aside = `${copy}.aside`;
    renameSync(copy, aside); cpSync(aside, copy, { recursive: true }); chmodSync(copy, 0o700);
    const file = join(copy, "manifest.json"), manifest = JSON.parse(readFileSync(file, "utf8")); manifest.createdAt = "2026-01-01T00:00:00.000Z"; writeFileSync(file, JSON.stringify(manifest));
    expect((await f.backups.catalog.verifyAsync(f.backupId)).createdAt).toBe("2026-01-01T00:00:00.000Z");
    expect(f.backups.overview().copies.find(({ id }) => id === f.backupId)).toMatchObject({ verification: "failed" });
    await expect(f.restores.preview(f.backupId)).rejects.toThrow("backup_invalid"); await expect(f.restores.accept(f.request(), commit)).rejects.toThrow("backup_invalid");
    expect(commit).not.toHaveBeenCalled(); nothingRecorded(f);
    rmSync(copy, { recursive: true }); renameSync(aside, copy);
    await f.restores.preview(f.backupId); expect((await f.restores.accept(f.request(), commit)).state).toBe("requested");
  });
  it("stops the verification nobody waits for, before the commit, and frees its slot", async () => {
    const f = await fixture({ verifierProcess: true }), commit = vi.fn(noCommit), scratch = () => readdirSync(`${f.database}.backup-operations`).filter(name => name.startsWith(".verify-"));
    for (const verification of [(signal: AbortSignal) => f.restores.preview(f.backupId, signal), (signal: AbortSignal) => f.restores.accept(f.request(), commit, signal)]) {
      await expect(verification(AbortSignal.abort())).rejects.toThrow("backup_failed");
      const caller = new AbortController(), pending = verification(caller.signal), refusal = expect(pending).rejects.toThrow("backup_failed");
      await vi.waitFor(() => expect(scratch()).toHaveLength(1)); caller.abort(); await refusal; expect(scratch()).toEqual([]);
    }
    expect(commit).not.toHaveBeenCalled(); nothingRecorded(f);
    await f.restores.preview(f.backupId); await f.restores.accept(f.request(), commit); expect(commit).toHaveBeenCalledOnce();
  });
  it("is refused in an unsupported mode, during maintenance and by a closed controller", async () => {
    const f = await fixture({ mode: "legacy" }), commit = vi.fn(noCommit);
    for (const mode of ["legacy", "unknown", "", undefined]) {
      f.state.mode = mode as string;
      await expect(f.restores.accept(f.request(INSTALLATION), commit), String(mode)).rejects.toThrow("backup_forbidden");
    }
    f.state.mode = "token"; f.state.maintenance = true;
    await expect(f.restores.accept(f.request(), commit)).rejects.toThrow("backup_busy");
    f.state.maintenance = false; await f.backups.close();
    await expect(f.restores.accept(f.request(), commit)).rejects.toThrow("backup_busy");
    await expect(f.restores.preview(f.backupId)).rejects.toThrow("backup_busy");
    expect(commit).not.toHaveBeenCalled(); nothingRecorded(f);
  });
  it.each(["maintenance", "closed"])("records nothing when the controller begins to stop during the verification (%s)", async how => {
    const f = await fixture(), commit = vi.fn(noCommit), verify = f.backups.catalog.verifyAsync.bind(f.backups.catalog);
    vi.spyOn(f.backups.catalog, "verifyAsync").mockImplementationOnce(async id => { const manifest = await verify(id); if (how === "closed") await f.backups.close(); else f.state.maintenance = true; return manifest; });
    await expect(f.restores.accept(f.request(), commit)).rejects.toThrow("backup_busy");
    expect(commit).not.toHaveBeenCalled(); nothingRecorded(f); f.restores.launch(); expect(f.restart).not.toHaveBeenCalled();
  });
  it("admits one verification or acceptance at a time, and none after an accepted restore", async () => {
    const f = await fixture(); let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
    const verify = f.backups.catalog.verifyAsync.bind(f.backups.catalog), validation = vi.spyOn(f.backups.catalog, "verifyAsync").mockImplementation(async id => { await gate; return verify(id); });
    const first = f.restores.accept(f.request(), noCommit), commit = vi.fn(noCommit);
    await expect(f.restores.accept(f.request(undefined, "other"), commit)).rejects.toThrow("backup_busy");
    await expect(f.restores.preview(f.backupId)).rejects.toThrow("backup_busy");
    // Not accepted yet: a launch from another request's answer starts nothing.
    f.restores.launch(); expect(f.restart).not.toHaveBeenCalled();
    release(); await first; expect(validation).toHaveBeenCalledOnce();
    await expect(f.restores.accept(f.request(undefined, "later"), commit)).rejects.toThrow("backup_busy");
    await expect(f.restores.preview(f.backupId)).rejects.toThrow("backup_busy");
    expect(commit).not.toHaveBeenCalled(); expect(f.requestFiles()).toHaveLength(1);
  });
  it("leaves the request failed when its handoff cannot be written, and accepts it again under its key", async () => {
    const f = await fixture(), write = failWriteOf("/handoff.json"), commit = vi.fn(noCommit);
    await expect(f.restores.accept(f.request(), commit)).rejects.toThrow("ENOSPC");
    expect(commit).toHaveBeenCalledOnce(); expect(f.requestRecords()).toMatchObject([{ state: "failed" }]); expect(existsSync(f.handoff)).toBe(false);
    f.restores.launch(); expect(f.restart).not.toHaveBeenCalled();
    const failed = f.restores.status({ owner: INSTALLATION, key: "restore-one" }); expect(failed.state).toBe("failed");
    write.mockRestore();
    const again = await f.restores.accept(f.request(), noCommit);
    expect(again).toMatchObject({ state: "requested" }); expect(again.operationId).not.toBe(failed.operationId); expect(f.requestFiles()).toHaveLength(1);
  });
  it("refuses under a used key another copy, or the same one after it changed, and renews the same copy", async () => {
    const f = await fixture(), second = await f.make("second"), commit = vi.fn(noCommit), manifest = join(f.policy.directory!, f.backupId, "manifest.json"), good = readFileSync(manifest, "utf8");
    f.policyRead.mockImplementationOnce(() => { throw new Error("no"); });
    const first = await f.restores.accept(f.request(), noCommit); f.restores.launch(); await vi.waitFor(() => expect(f.refused).toHaveBeenCalledOnce());
    await expect(f.restores.accept(f.request(undefined, "restore-one", second), commit)).rejects.toMatchObject({ code: "conflict" });
    // The ledger knows this copy, so the change is the fault of the copy and not of the key.
    writeFileSync(manifest, good.replace('"fixture"', '"changed"'));
    await expect(f.restores.accept(f.request(), commit)).rejects.toMatchObject({ code: "backup_invalid" });
    expect(commit).not.toHaveBeenCalled(); expect(f.requestRecords()).toMatchObject([{ operationId: first.operationId, state: "failed" }]);
    writeFileSync(manifest, good);
    expect((await f.restores.accept(f.request(), commit)).operationId).not.toBe(first.operationId); expect(commit).toHaveBeenCalledOnce();
  });
  it("refuses under a used key a copy without a record that changed, which only the request can tell", async () => {
    const f = await fixture(), commit = vi.fn(noCommit), unrecorded = `pre-migration-v1-${randomUUID()}`, copy = join(f.policy.directory!, unrecorded), manifest = join(copy, "manifest.json");
    cpSync(join(f.policy.directory!, f.backupId), copy, { recursive: true }); chmodSync(copy, 0o700);
    f.policyRead.mockImplementationOnce(() => { throw new Error("no"); });
    const first = await f.restores.accept(f.request(undefined, "restore-one", unrecorded), noCommit); f.restores.launch(); await vi.waitFor(() => expect(f.refused).toHaveBeenCalledOnce());
    writeFileSync(manifest, readFileSync(manifest, "utf8").replace('"fixture"', '"changed"'));
    await expect(f.restores.accept(f.request(undefined, "restore-one", unrecorded), commit)).rejects.toMatchObject({ code: "conflict" });
    expect(commit).not.toHaveBeenCalled(); expect(f.requestRecords()).toMatchObject([{ operationId: first.operationId, state: "failed" }]);
  });
});

describe("the launch of an accepted restore", () => {
  it("does nothing without an accepted request", async () => {
    const f = await fixture(); f.restores.launch(); f.restores.launch(); await Promise.resolve();
    for (const reached of [f.restart, f.enterMaintenance, f.refused, f.failure, f.policyRead]) expect(reached).not.toHaveBeenCalled();
    nothingRecorded(f);
  });
  it("records maintenance before it begins, and starts once however often it is called", async () => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit);
    f.enterMaintenance.mockImplementation(() => { expect(f.record()).toMatchObject({ state: "maintenance", authentication: { mode: "token" } }); f.state.maintenance = true; });
    f.restores.launch(); f.restores.launch(); await vi.waitFor(() => expect(f.restart).toHaveBeenCalled()); f.restores.launch(); await new Promise(resolve => setTimeout(resolve, 60));
    expect(f.enterMaintenance).toHaveBeenCalledOnce(); expect(f.restart).toHaveBeenCalledOnce(); expect(f.failure).not.toHaveBeenCalled(); expect(f.refused).not.toHaveBeenCalled();
    expect(() => f.backups.create(INSTALLATION, "during-maintenance")).toThrow("backup_busy");
  });
  it("starts for the answer of its own request alone", async () => {
    const f = await fixture(); const { operationId } = await f.restores.accept(f.request(), noCommit);
    for (const other of [randomUUID(), ""]) f.restores.launch(other);
    await new Promise(resolve => setTimeout(resolve, 30)); expect(f.policyRead).not.toHaveBeenCalled(); expect(f.record().state).toBe("requested");
    f.restores.launch(operationId); f.restores.launch(operationId); await vi.waitFor(() => expect(f.restart).toHaveBeenCalledOnce());
    f.restores.launch(operationId); f.restores.launch(); await new Promise(resolve => setTimeout(resolve, 30)); expect(f.restart).toHaveBeenCalledOnce(); expect(f.refused).not.toHaveBeenCalled();
  });
  it("starts once an answer that never settles is overdue, and not again for the late one", async () => {
    const f = await fixture(); const { operationId } = await f.restores.accept(f.request(), async () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    await vi.advanceTimersByTimeAsync(RESTORE_ANSWER_MS - 1); expect(f.restart).not.toHaveBeenCalled(); expect(f.record().state).toBe("requested");
    await vi.advanceTimersByTimeAsync(1); expect(f.restart).toHaveBeenCalledOnce(); expect(f.record().state).toBe("maintenance");
    f.restores.launch(operationId); await vi.advanceTimersByTimeAsync(2 * RESTORE_ANSWER_MS); expect(f.restart).toHaveBeenCalledOnce();
  });
  it("lets no deadline of an ended request start the next one", async () => {
    const f = await fixture(); f.policyRead.mockImplementationOnce(() => { throw new Error("no"); });
    const faked = async () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); };
    await f.restores.accept(f.request(), faked); f.restores.launch(); await vi.advanceTimersByTimeAsync(0); expect(f.refused).toHaveBeenCalledOnce(); expect(vi.getTimerCount()).toBe(0); vi.useRealTimers();
    await f.restores.accept(f.request(undefined, "next"), faked); expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(RESTORE_ANSWER_MS - 1); expect(f.restart).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1); expect(f.restart).toHaveBeenCalledOnce();
  });
  it("leaves an overdue request of a stopping controller to the next start", async () => {
    const f = await fixture(); await f.restores.accept(f.request(), async () => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
    f.state.maintenance = true; await vi.advanceTimersByTimeAsync(RESTORE_ANSWER_MS);
    for (const reached of [f.restart, f.enterMaintenance, f.refused, f.failure]) expect(reached).not.toHaveBeenCalled(); expect(f.record().state).toBe("requested");
  });
  const foreign: Record<string, (f: Fixture) => void> = {
    "of another request": f => writeRecord(f.handoff, { ...f.record(), operationId: randomUUID() }),
    "that already ended": f => writeRecord(f.handoff, { ...f.record(), state: "interrupted" }),
    "of a released format": f => { const { principal: _principal, ...record } = f.record(); writeRecord(f.handoff, { ...record, format: 2, local: true }); },
    "that is gone": f => rmSync(f.handoff), "that is damaged": f => writeFileSync(f.handoff, "{"),
  };
  it.each(Object.keys(foreign))("ends the request and stops nothing when it finds a handoff %s", async name => {
    const f = await fixture(), { operationId } = await f.restores.accept(f.request(), noCommit); foreign[name]!(f); const left = existsSync(f.handoff) ? readFileSync(f.handoff) : null;
    f.restores.launch(operationId); await vi.waitFor(() => expect(f.refused).toHaveBeenCalledOnce());
    expect(f.refused).toHaveBeenCalledWith(operationId, "backup_failed"); expect(f.enterMaintenance).not.toHaveBeenCalled(); expect(f.restart).not.toHaveBeenCalled(); expect(f.failure).not.toHaveBeenCalled();
    expect(f.requestRecords()).toMatchObject([{ operationId, state: "failed" }]); expect(f.projects()).toEqual(live);
    // Damage is evidence: the refusal does not write over it.
    if (name !== "of a released format") expect(existsSync(f.handoff) ? readFileSync(f.handoff) : null).toEqual(left);
  });
  it("waits for a contended admission and still starts once", async () => {
    let refusals = 2, armed = false; const busy = () => Object.assign(new Error("busy"), { name: "ExclusiveConnectionError", code: "busy" });
    const f = await fixture({ admission: { ...directAdmission, detached: operation => refusals > 0 && armed ? (refusals--, Promise.reject(busy())) : directAdmission.detached(operation) } });
    await f.restores.accept(f.request(), noCommit); armed = true;
    try { f.restores.launch(); f.restores.launch(); expect(f.restart).not.toHaveBeenCalled(); await vi.waitFor(() => expect(f.restart).toHaveBeenCalled()); await new Promise(resolve => setTimeout(resolve, 100)); }
    finally { armed = false; }
    expect(refusals).toBe(0); expect(f.restart).toHaveBeenCalledOnce(); expect(f.refused).not.toHaveBeenCalled();
  });
  const refusals: Record<string, { owner?: BackupOwner; lose: (f: Fixture) => void; regain: (f: Fixture) => void; reason: string }> = {
    "the account lost backups:manage": { lose: f => changeAdmin(f.store, "alice", false), regain: f => changeAdmin(f.store, "alice"), reason: "backup_forbidden" },
    "the account was disabled": { lose: f => { disableAccount(f.store, "alice"); }, regain: () => {}, reason: "backup_forbidden" },
    "the mode admits no full authority": { owner: OPERATOR, lose: f => { f.state.mode = "legacy"; }, regain: f => { f.state.mode = "better-auth"; }, reason: "backup_forbidden" },
    "the security checkpoint refuses": { lose: f => { f.policyRead.mockImplementation(() => { throw new SecurityFenceError("security_fence_recovery_required"); }); }, regain: f => { f.policyRead.mockImplementation(() => f.store.getAuthenticationPolicy()); }, reason: "backup_failed" },
    "the policy cannot be read": { lose: f => { f.policyRead.mockImplementation(() => { throw new Error(`EACCES ${f.root}`); }); }, regain: f => { f.policyRead.mockImplementation(() => f.store.getAuthenticationPolicy()); }, reason: "backup_failed" },
  };
  it.each(Object.keys(refusals))("ends the request and keeps serving when %s", async name => {
    const f = await fixture({ mode: "better-auth" }), { owner: requester, lose, regain, reason } = refusals[name]!;
    const accepted = await f.restores.accept(f.request(requester), noCommit); lose(f); f.restores.launch();
    await vi.waitFor(() => expect(f.refused).toHaveBeenCalledOnce());
    expect(f.refused).toHaveBeenCalledWith(accepted.operationId, reason);
    expect(f.enterMaintenance).not.toHaveBeenCalled(); expect(f.restart).not.toHaveBeenCalled(); expect(f.failure).not.toHaveBeenCalled();
    expect(f.record()).toMatchObject({ state: "failed" }); expect(f.requestRecords()).toMatchObject([{ state: "failed" }]);
    expect(f.restores.status({ operationId: accepted.operationId }).state).toBe("failed"); expect(f.projects()).toEqual(live);
    f.restores.launch(); expect(f.refused).toHaveBeenCalledOnce();
    // The controller goes on: another copy and another restore are accepted.
    regain(f); const owner: BackupOwner = { kind: "account", accountId: "bob" };
    f.backups.create(owner, "still-serving"); await f.backups.drain(); expect(f.backups.status({ requester: owner, key: "still-serving" }).state).toBe("succeeded");
    await f.restores.accept(f.request(owner, "next"), noCommit); f.restores.launch(); await vi.waitFor(() => expect(f.restart).toHaveBeenCalledOnce());
    expect(f.record()).toMatchObject({ state: "maintenance", principal: owner });
  });
  it("ends the request when maintenance cannot be recorded", async () => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit);
    failWriteOf("/handoff.json", payload => payload.state === "maintenance"); f.restores.launch();
    await vi.waitFor(() => expect(f.refused).toHaveBeenCalledOnce());
    expect(f.refused.mock.calls[0]![1]).toBe("backup_failed"); expect(f.enterMaintenance).not.toHaveBeenCalled(); expect(f.record().state).toBe("failed");
  });
  it.each(["maintenance", "closed"])("launches nothing on a stopping controller (%s) and leaves the request to the next start", async how => {
    const f = await fixture(), accepted = await f.restores.accept(f.request(), noCommit);
    if (how === "closed") await f.backups.close(); else f.state.maintenance = true;
    f.restores.launch(); await new Promise(resolve => setTimeout(resolve, 30));
    for (const reached of [f.restart, f.enterMaintenance, f.refused, f.failure]) expect(reached).not.toHaveBeenCalled();
    expect(f.record().state).toBe("requested");
    await f.stop(); expect(await f.start()).toEqual({ recovered: null, projects: live });
    expect(findControllerRestoreRequest(f.database, value => value.operationId === accepted.operationId)?.state).toBe("interrupted"); expect(f.record().state).toBe("interrupted");
  });
  it.each(["restart", "maintenance"])("preserves live data and a failed request when the %s cannot be carried out", async point => {
    const f = await fixture(point === "restart" ? { restartFailure: "fixture: owned process stop unconfirmed" } : {});
    if (point === "maintenance") f.enterMaintenance.mockImplementation(() => { throw new Error("fixture"); });
    const { operationId } = await f.restores.accept(f.request(), noCommit); f.restores.launch();
    await vi.waitFor(() => expect(f.failure).toHaveBeenCalledOnce());
    expect(() => f.execute()).toThrow("No handoff"); expect(f.refused).not.toHaveBeenCalled();
    expect(f.restores.status({ operationId }).state).toBe("failed"); expect(f.requestRecords()).toMatchObject([{ state: "failed" }]); expect(f.projects()).toEqual(live);
  });
  it("lets the record alone decide after the launch: neither a right lost in the drain nor the startup policy stops it", async () => {
    const f = await fixture({ mode: "better-auth", uiActions: [] }); await f.restores.accept(f.request(), noCommit); f.restores.launch();
    changeAdmin(f.store, "alice", false); await f.stop(); f.execute();
    expect(await f.start()).toMatchObject({ projects: copied });
  });
});

describe("the outcome of a restore", () => {
  it("refuses replacement with an open owner, then repairs the same request under handoff ownership", async () => {
    const f = await fixture(), accepted = await f.restores.accept(f.request(), noCommit); f.restores.launch();
    expect(() => f.execute()).toThrow(/already running/);
    expect(() => assertBackupHandoffCompleted(f.database)).toThrow("complete restore authentication recovery");
    expect(f.projects()).toEqual(live);
    await f.stop(); const started = await f.start(); expect(started).toMatchObject({ recovered: { operationId: accepted.operationId }, projects: copied });
    expect(() => assertBackupHandoffCompleted(f.database)).not.toThrow();
    const restored = new SqliteStateStore(f.database);
    try {
      expect(holdsInstallationToken(restored, f.oldToken)).toBe(false); expect(holdsInstallationToken(restored, f.newToken)).toBe(false);
      expect(storedCredentials(restored).getCredentialForAuthentication(f.agent.actor.credentialId)).toMatchObject({ status: "revoked" }); expect(restored.getPrincipal(f.agent.id)).toMatchObject({ kind: "agent" });
      addRegistration(restored, { name: "Post-restore", repositoryPath: join(f.root, "post"), port: 4402, executable: "node", args: [] });
    } finally { restored.close(); }
    // A finished restore is never carried out again.
    expect(await f.start()).toEqual({ recovered: null, projects: ["Before", "Post-restore"] });
  });
  it("replays a finished restore under its key as finished, for full authority in any mode, without a new handoff", async () => {
    const f = await fixture(), accepted = await f.restores.accept(f.request(), noCommit); f.restores.launch(); await f.stop(); f.execute(); await f.start();
    const store = new SqliteStateStore(f.database), backups = new BackupOperations(f.policy, { databasePath: f.database, attachmentDirectory: f.attachments, applicationVersion: "fixture", source: store, estimateBytes: () => 1, permitted: () => true, maintenance: () => false });
    const restart = vi.fn(async () => {}), restores = new RestoreOperations(backups, f.database, f.attachments, { authentication: () => store.getAuthenticationPolicy(), executionMode: () => "token", enterMaintenance: vi.fn(), restart, refused: vi.fn(), failure: vi.fn() });
    try {
      const before = readFileSync(f.handoff), commit = vi.fn(noCommit);
      expect(await restores.accept(f.request(), commit)).toEqual({ ...accepted, state: "verified" }); expect(commit).toHaveBeenCalledOnce();
      restores.launch(); expect(restart).not.toHaveBeenCalled(); expect(readFileSync(f.handoff)).toEqual(before);
      expect(restores.status({ owner: OPERATOR, key: "restore-one" }).state).toBe("verified");
      // Not blocked by it either.
      await restores.accept(f.request(undefined, "another"), noCommit); restores.launch(); await vi.waitFor(() => expect(restart).toHaveBeenCalledOnce());
    } finally { await backups.close(); store.close(); }
  });
  it("answers a request by its ID, and by key only to its own principal", async () => {
    const f = await fixture({ mode: "better-auth" }), accepted = await f.restores.accept(f.request(), noCommit);
    expect(f.restores.status({ operationId: accepted.operationId })).toEqual(accepted); expect(f.restores.status({ owner: ALICE, key: "restore-one" })).toEqual(accepted);
    for (const owner of [{ kind: "account", accountId: "alice2" }, { kind: "account", accountId: "installation" }, OPERATOR, INSTALLATION] as BackupOwner[]) expect(() => f.restores.status({ owner, key: "restore-one" }), ownerKey(owner)).toThrow("backup_missing");
    expect(() => f.restores.status({ owner: ALICE, key: "restore" })).toThrow("backup_missing"); expect(() => f.restores.status({ operationId: randomUUID() })).toThrow("backup_missing");
    f.restores.launch(); expect(f.restores.status({ owner: ALICE, key: "restore-one" }).state).toBe("maintenance");
  });
  it("executes with the current authority, then applies the pending open mode before the new boot", async () => {
    const f = await fixture(); f.authentication.setMode("open", "fixture");
    await f.restores.accept(f.request(), noCommit); f.restores.launch();
    expect(f.record()).toMatchObject({ format: 3, executionMode: "token", authentication: { mode: "open" } });
    await f.stop(); f.execute(); expect((await f.start("open")).projects).toEqual(copied);
    const restored = new SqliteStateStore(f.database);
    try {
      const next = new AuthenticationService(restored);
      expect(next.assertStartupPolicy()).toMatchObject({ activeMode: "open", configuredMode: "open", restartRequired: false });
      for (const token of [f.newToken, f.oldToken]) { expect(holdsInstallationToken(restored, token)).toBe(false); }
    } finally { restored.close(); }
  });
  it("restores a copy of a converted installation as a quarantined one: no token, no pending generation, a first token allowed", async () => {
    const f = await fixture(), { generation } = f.store.getAuthenticationPolicy();
    f.store.saveAuthenticationPolicy({ mode: "token", token: null, generation: generation + 1, requiresTokenGeneration: true }, "fixture", "fixture");
    const converted = await f.make("converted");
    const issued = new AuthenticationService(f.store, undefined, undefined, undefined, undefined, "offline").generateToken("fixture").token;
    await f.restores.accept(f.request(undefined, "restore-converted", converted), noCommit); f.restores.launch(); await f.stop(); f.execute();
    expect((await f.start()).recovered).not.toBeNull();
    const restored = new SqliteStateStore(f.database);
    try {
      expect(restored.getAuthenticationPolicy()).toMatchObject({ mode: "token", token: null }); expect(restored.getAuthenticationPolicy()).not.toHaveProperty("requiresTokenGeneration");
      expect(holdsInstallationToken(restored, issued)).toBe(false);
      const next = new AuthenticationService(restored); next.generateToken("fixture"); expect(next.assertStartupPolicy().activeMode).toBe("token");
    } finally { restored.close(); }
  });
});

/** The handoff exactly as a released version wrote it: 0.1.0 and 0.1.1 format 1, 0.2.0 format 2. */
async function released(f: Fixture, format: 1 | 2, local: boolean, state: string) {
  const authentication = f.store.getAuthenticationPolicy(), actor = { actorId: local ? "local-admin" : `installation:${authentication.token!.id}`, backupId: f.backupId, idempotencyKey: "released" };
  const { operationId, createdAt } = await requestControllerRestore(f.database, actor.actorId, { backupId: f.backupId, idempotencyKey: "released", confirmation: "replace-entire-installation" }, { authorize: () => {}, resolveBackup: id => f.backups.catalog.path(id) });
  writeRecord(f.handoff, { format, ...(format === 2 ? { executionMode: "token" } : {}), actor, operationId, createdAt, state, authentication: state === "requested" ? null : authentication, local });
  return operationId;
}
const requestState = (f: Fixture, operationId: string) => findControllerRestoreRequest(f.database, value => value.operationId === operationId)?.state;

describe("handoffs of released versions", () => {
  it.each([[1, true], [1, false], [2, true], [2, false]] as const)("ends a waiting format %s record (local %s) as interrupted, in its own format", async (format, local) => {
    const f = await fixture();
    for (const state of ["requested", "maintenance"]) {
      const operationId = await released(f, format, local, state); expect(() => assertNoUnfinishedBackupHandoff(f.database)).toThrow("backup_busy");
      expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull();
      expect(f.record()).toMatchObject({ format, state: "interrupted" }); expect(requestState(f, operationId)).toBe("interrupted");
    }
    expect(f.projects()).toEqual(live); expect(getOwnedRestoreStatus(f.database)).toBeNull();
  });
  it.each([[1, true], [1, false], [2, true], [2, false]] as const)("completes an executing format %s record (local %s)", async (format, local) => {
    const f = await fixture(), operationId = await released(f, format, local, "executing"); await f.stop();
    expect(await f.start()).toMatchObject({ recovered: { format, operationId }, projects: copied });
    expect(f.record()).toMatchObject({ format, state: "verified" }); expect(requestState(f, operationId)).toBe("verified");
    expect(await f.start()).toEqual({ recovered: null, projects: copied });
  });
  it.each([1, 2] as const)("keeps the startup policy as the authority of a format %s record from the network, not of a local one", async format => {
    const f = await fixture(), closed = { ...f.policy, uiActions: [] }; await released(f, format, false, "executing"); const { backups, store } = f; await backups.close(); store.close();
    const before = readFileSync(f.database);
    expect(() => recoverBackupHandoff(f.database, f.attachments, closed)).toThrow("backup_forbidden");
    expect(readFileSync(f.database)).toEqual(before); expect(f.record().state).toBe("executing");
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).not.toBeNull();
    const g = await fixture(); await released(g, format, true, "executing"); await g.stop();
    expect(recoverBackupHandoff(g.database, g.attachments, { ...g.policy, uiActions: [] })).not.toBeNull();
  });
  it("refuses a network record that captured another mode or token", async () => {
    const f = await fixture(); await released(f, 1, false, "executing"); const record = f.record(); await f.stop(); const before = readFileSync(f.database);
    for (const authentication of [{ ...record.authentication, mode: "open" }, { ...record.authentication, token: { ...record.authentication.token, id: randomUUID() } }, null]) {
      writeRecord(f.handoff, { ...record, authentication });
      expect(() => recoverBackupHandoff(f.database, f.attachments, f.policy)).toThrow("backup_forbidden");
    }
    expect(readFileSync(f.database)).toEqual(before);
  });
  it.each([[1, "verified"], [1, "failed"], [1, "interrupted"], [2, "verified"], [2, "failed"], [2, "interrupted"]] as const)("reads a finished format %s record (%s), then replaces it with format 3 alone", async (format, state) => {
    const f = await fixture(), operationId = await released(f, format, true, state), before = readFileSync(f.handoff);
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull(); expect(readFileSync(f.handoff)).toEqual(before);
    if (state !== "verified") expect(requestState(f, operationId)).toBe(state);
    // Full authority finds the request the socket of that release made.
    expect(f.restores.status({ owner: INSTALLATION, key: "released" }).operationId).toBe(operationId);
    await f.restores.accept(f.request(), noCommit); expect(f.record()).toMatchObject({ format: 3, state: "requested" });
  });
});

describe("a restore that full authority already made under an earlier name", () => {
  /** The finished request, as the socket, a token over HTTP, the offline CLI or another mode recorded it. */
  function finished(f: Fixture, actorId: string, state: string, key = "restore-one", backupId = f.backupId) {
    mkdirSync(`${f.database}.restore-requests`, { mode: 0o700, recursive: true });
    const digest = (value: string | Buffer) => createHash("sha256").update(value).digest("hex"), operationId = randomUUID(), source = join(f.policy.directory!, backupId);
    const payload = { formatVersion: 1, operationId, actor: { actorId, backupId, idempotencyKey: key }, createdAt: "2026-10-08T06:38:00.000Z", source, manifestHash: digest(readFileSync(join(source, "manifest.json"))), state };
    writeFileSync(join(`${f.database}.restore-requests`, `${digest(JSON.stringify([actorId, key]))}.json`), JSON.stringify({ payload, sha256: digest(JSON.stringify(payload)) }), { mode: 0o600 });
    return operationId;
  }
  it.each([["local-admin", INSTALLATION], ["local-admin", OPERATOR], ["installation:3b241101-e2bb-4255-8caf-4136c566a962", INSTALLATION], ["installation", OPERATOR], ["operator", INSTALLATION]] as const)("of %s answers for its key and starts nothing: %o", async (actorId, owner) => {
    const f = await fixture(), operationId = finished(f, actorId, "verified"), files = f.requestFiles(), commit = vi.fn(noCommit);
    expect(await f.restores.accept(f.request(owner), commit)).toEqual({ operationId, backupId: f.backupId, state: "verified", createdAt: "2026-10-08T06:38:00.000Z" });
    expect(commit).toHaveBeenCalledOnce();
    f.restores.launch(operationId); f.restores.launch(); await Promise.resolve();
    expect(f.enterMaintenance).not.toHaveBeenCalled(); expect(existsSync(f.handoff)).toBe(false); expect(f.requestFiles()).toEqual(files); expect(f.projects()).toEqual(live);
    // The caller's last decision still counts, and the controller goes on accepting.
    await expect(f.restores.accept(f.request(owner), async () => { throw new Error("refused"); })).rejects.toThrow("refused");
    expect((await f.restores.accept(f.request(owner, "another-key"), noCommit)).state).toBe("requested");
  });
  it("refuses the key for another copy", async () => {
    const f = await fixture(), other = await f.make("other"); finished(f, "local-admin", "verified");
    await expect(f.restores.accept(f.request(INSTALLATION, "restore-one", other), noCommit)).rejects.toMatchObject({ code: "conflict" });
    expect(existsSync(f.handoff)).toBe(false); expect(f.requestFiles()).toHaveLength(1);
  });
  it("lets a new attempt follow one that ended without a restore, and tells an account nothing", async () => {
    for (const state of ["failed", "interrupted"]) {
      const f = await fixture(), former = finished(f, "local-admin", state), accepted = await f.restores.accept(f.request(), noCommit);
      expect(accepted.state).toBe("requested"); expect(accepted.operationId).not.toBe(former);
    }
    const f = await fixture({ mode: "better-auth" }), former = finished(f, "local-admin", "verified"), accepted = await f.restores.accept(f.request(ALICE), noCommit);
    expect(accepted.state).toBe("requested"); expect(accepted.operationId).not.toBe(former);
  });
});

describe("request files of released versions", () => {
  // Byte for byte what 0.1.0, 0.1.1 and 0.2.0 published: the private socket, the installation token over HTTP and the offline CLI.
  it.each(["local-admin", "installation:3b241101-e2bb-4255-8caf-4136c566a962", "local-uid:1000"])("of %s are read in every state, by full authority alone", async actorId => {
    const f = await fixture(); mkdirSync(`${f.database}.restore-requests`, { mode: 0o700 });
    const manifestHash = createHash("sha256").update(readFileSync(join(f.policy.directory!, f.backupId, "manifest.json"))).digest("hex"), written = new Map<string, { path: string; text: string; operationId: string }>();
    for (const state of ["requested", "verified", "failed", "interrupted"]) {
      const operationId = randomUUID(), payload = { formatVersion: 1, operationId, actor: { actorId, backupId: f.backupId, idempotencyKey: state }, createdAt: "2026-10-08T06:38:00.000Z", source: join(f.policy.directory!, f.backupId), manifestHash, state };
      const path = join(`${f.database}.restore-requests`, `${createHash("sha256").update(JSON.stringify([actorId, state])).digest("hex")}.json`), text = JSON.stringify({ payload, sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex") });
      writeFileSync(path, text, { mode: 0o600 }); written.set(state, { path, text, operationId });
    }
    for (const [state, { operationId }] of written) {
      for (const owner of [INSTALLATION, OPERATOR]) expect(f.restores.status({ owner, key: state })).toEqual({ operationId, backupId: f.backupId, state, createdAt: "2026-10-08T06:38:00.000Z" });
      for (const accountId of ["alice", actorId]) expect(() => f.restores.status({ owner: { kind: "account", accountId }, key: state })).toThrow("backup_missing");
    }
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull();
    for (const [state, { path, text, operationId }] of written) { if (state === "requested") expect(requestState(f, operationId)).toBe("interrupted"); else expect(readFileSync(path, "utf8")).toBe(text); }
    expect(f.projects()).toEqual(live);
  });
});

describe("damaged records at the next start", () => {
  it.each(["unknown mode", "old mode", "future format", "another principal", "missing principal", "missing policy", "extra field"])("refuse a handoff with %s even under a valid checksum", async invalid => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit); f.restores.launch(); const record = f.record();
    if (invalid === "unknown mode") record.executionMode = "unknown";
    if (invalid === "old mode") record.executionMode = "legacy";
    if (invalid === "future format") record.format = 4;
    if (invalid === "another principal") record.principal = { kind: "operator" };
    if (invalid === "missing principal") delete record.principal;
    if (invalid === "missing policy") record.authentication = null;
    if (invalid === "extra field") record.local = true;
    writeRecord(f.handoff, record);
    expect(() => assertBackupHandoffCompleted(f.database)).toThrow(); expect(() => recoverBackupHandoff(f.database, f.attachments, f.policy)).toThrow();
    expect(f.projects()).toEqual(live);
  });
  type Paths = { path: string; aside: string; other: string; good: Buffer; backupId: string };
  const rehashed = (good: Buffer, patch: Record<string, unknown>) => { const payload = { ...JSON.parse(good.toString()).payload, ...patch }; return JSON.stringify({ payload, sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex") }); };
  const damage: Record<string, (paths: Paths) => void> = {
    truncated: ({ path, good }) => writeFileSync(path, good.subarray(0, good.length - 10)), empty: ({ path }) => writeFileSync(path, ""),
    corrupt: ({ path, good, backupId }) => writeFileSync(path, good.toString().replace(backupId, `backup-${randomUUID()}`)),
    "a symlink": ({ path, aside, good }) => { writeFileSync(aside, good, { mode: 0o600 }); rmSync(path); symlinkSync(aside, path); },
    "a hardlink": ({ path, aside }) => linkSync(path, aside), shared: ({ path }) => chmodSync(path, 0o640),
    "a directory": ({ path }) => { rmSync(path); mkdirSync(path, { mode: 0o700 }); }, "another record": ({ path, other }) => writeFileSync(path, readFileSync(other)),
  };
  const requestDamage: typeof damage = {
    ...damage, missing: ({ path }) => rmSync(path),
    // Another request's record under this request's name, its checksum intact.
    "another request": ({ path, good, backupId }) => writeFileSync(path, rehashed(good, { actor: { actorId: "installation", backupId, idempotencyKey: "other" } })),
  };
  it.each([...Object.keys(damage).map(name => ["handoff", name] as const), ...Object.keys(requestDamage).map(name => ["request", name] as const)])("refuse an executing %s that is %s and keep the live database until it is put back", async (record, name) => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit); f.restores.launch(); writeRecord(f.handoff, { ...f.record(), state: "executing" }); await f.stop();
    const request = f.requestFiles()[0]!, path = record === "handoff" ? f.handoff : request, before = readFileSync(f.database), good = readFileSync(path), aside = join(f.root, "aside.json");
    (record === "handoff" ? damage : requestDamage)[name]!({ path, aside, other: record === "handoff" ? request : f.handoff, good, backupId: f.backupId });
    for (let start = 0; start < 2; start++) expect(() => recoverBackupHandoff(f.database, f.attachments, f.policy)).toThrow();
    expect(readFileSync(f.database)).toEqual(before); expect(existsSync(`${f.database}.restore`)).toBe(false);
    rmSync(path, { recursive: true, force: true }); rmSync(aside, { force: true }); writeFileSync(path, good, { mode: 0o600 });
    // Without a readable handoff nothing was decided. Without a readable request the restore ended before it began.
    const started = await f.start(); expect(started.projects).toEqual(record === "handoff" ? copied : live); expect(started.recovered === null).toBe(record === "request");
    expect(f.requestRecords()).toMatchObject([{ state: record === "handoff" ? "verified" : "failed" }]);
  });
  it("refuse a record of another owner", async () => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit); await f.stop(); const uid = process.getuid!();
    // The files cannot be given away without root; the process looks from another account instead.
    const other = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    try { expect(() => recoverBackupHandoff(f.database, f.attachments, f.policy)).toThrow(); } finally { other.mockRestore(); }
    expect(await f.start()).toEqual({ recovered: null, projects: live });
  });
  const copyChanges: Record<string, (copy: string) => void> = {
    database: copy => writeFileSync(join(copy, "state.sqlite3"), Buffer.concat([readFileSync(join(copy, "state.sqlite3")), Buffer.alloc(4096)])),
    manifest: copy => writeFileSync(join(copy, "manifest.json"), readFileSync(join(copy, "manifest.json"), "utf8").replace('"fixture"', '"changed"')),
    "extra file": copy => writeFileSync(join(copy, "extra"), "x", { mode: 0o600 }),
    "replaced by a link": copy => { fs.renameSync(copy, `${copy}-moved`); symlinkSync(`${copy}-moved`, copy); }, removed: copy => rmSync(copy, { recursive: true }),
  };
  const untouched = (f: Fixture, before: Buffer) => { expect(readFileSync(f.database)).toEqual(before); expect(readdirSync(f.root).filter(name => name.includes("restore-stage"))).toEqual([]); };
  it.each(Object.keys(copyChanges))("end an executing restore whose copy was changed before anything was replaced (%s), and start the live installation", async change => {
    const f = await fixture(), { operationId } = await f.restores.accept(f.request(), noCommit); f.restores.launch(); await f.stop();
    const before = readFileSync(f.database); copyChanges[change]!(join(f.policy.directory!, f.backupId));
    expect(() => f.execute()).toThrow(); expect(f.record().state).toBe("executing");
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull();
    untouched(f, before); expect(existsSync(`${f.database}.restore`)).toBe(false);
    expect(f.record()).toMatchObject({ operationId, state: "failed" }); expect(f.requestRecords()).toMatchObject([{ operationId, state: "failed" }]);
    expect(await f.start()).toEqual({ recovered: null, projects: live });
  });
  it("end it also when the disk cannot hold the staged copy", async () => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit); f.restores.launch(); await f.stop(); const before = readFileSync(f.database);
    vi.spyOn(fs, "statfsSync").mockImplementation((() => ({ bavail: 0, bsize: 4096 })) as unknown as typeof fs.statfsSync); expect(() => f.execute()).toThrow();
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull(); untouched(f, before); expect(f.record().state).toBe("failed");
  });
  it("end it although an earlier finished restore has left its own journal", async () => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit); f.restores.launch(); await f.stop(); f.execute(); expect((await f.start()).projects).toEqual(copied);
    const first = f.record(), actor = { ...first.actor, idempotencyKey: "second" }, before = readFileSync(f.database);
    const { operationId, createdAt } = await requestControllerRestore(f.database, actor.actorId, { backupId: f.backupId, idempotencyKey: "second", confirmation: "replace-entire-installation" }, { authorize: () => {}, resolveBackup: id => f.backups.catalog.path(id) });
    writeRecord(f.handoff, { ...first, actor, operationId, createdAt, state: "executing" }); rmSync(join(f.policy.directory!, f.backupId), { recursive: true });
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull(); untouched(f, before); expect(f.record()).toMatchObject({ operationId, state: "failed" });
    expect(requestState(f, first.operationId)).toBe("verified"); expect(requestState(f, operationId)).toBe("failed"); expect(getOwnedRestoreStatus(f.database)).toMatchObject({ operationId: first.operationId, state: "verified" });
  });
  it("never end one that has begun: with a journal the start fails until the replacement can be completed", async () => {
    const f = await fixture(); await f.restores.accept(f.request(), noCommit); f.restores.launch(); await f.stop();
    const rename = fs.renameSync, blocked = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(to) === f.database) throw Object.assign(new Error("EIO"), { code: "EIO" }); rename(from, to); });
    expect(() => f.execute()).toThrow("EIO"); rmSync(join(f.policy.directory!, f.backupId), { recursive: true });
    for (let start = 0; start < 2; start++) expect(() => recoverBackupHandoff(f.database, f.attachments, f.policy)).toThrow("EIO");
    expect(f.record().state).toBe("executing"); expect(f.requestRecords()).toMatchObject([{ state: "requested" }]);
    blocked.mockRestore(); expect(await f.start()).toMatchObject({ projects: copied });
  });
  it.each([1, 2] as const)("refuse the start for a format %s restore whose copy has gone, as the release that wrote it did", async format => {
    const f = await fixture(), operationId = await released(f, format, true, "executing"); await f.stop(); const before = readFileSync(f.database);
    rmSync(join(f.policy.directory!, f.backupId), { recursive: true });
    expect(() => recoverBackupHandoff(f.database, f.attachments, f.policy)).toThrow(); untouched(f, before); expect(f.record()).toMatchObject({ format, state: "executing" }); expect(requestState(f, operationId)).toBe("requested");
  });
  it("end a request that never got a handoff, and one whose end was recorded only in the handoff", async () => {
    const f = await fixture();
    const orphan = await requestControllerRestore(f.database, "installation", { backupId: f.backupId, idempotencyKey: "orphan", confirmation: "replace-entire-installation" }, { authorize: () => {}, resolveBackup: id => f.backups.catalog.path(id) });
    expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull(); expect(requestState(f, orphan.operationId)).toBe("interrupted");
    const { operationId } = await f.restores.accept(f.request(), noCommit); writeRecord(f.handoff, { ...f.record(), state: "failed" });
    expect(requestState(f, operationId)).toBe("requested"); expect(recoverBackupHandoff(f.database, f.attachments, f.policy)).toBeNull(); expect(requestState(f, operationId)).toBe("failed");
    expect(f.projects()).toEqual(live);
  });
});
