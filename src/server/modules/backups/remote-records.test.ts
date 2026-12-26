// test-tier: heavy (child processes, durable SQLite stores)
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { linkSync, lstatSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { privateDirectory } from "@/server/private-storage";
import { acquireDatabaseOwnership, getOwnedRestoreStatus, prepareOwnedRestore } from "@/server/infrastructure/sqlite";
import { SqliteStateStore } from "@/server/sqlite-store";
import { createControllerBackup } from "@/server/controller-backup";
import { requestControllerRestore, assertNoUnfinishedControllerRestoreRequests } from "@/server/restore-requests";
import { recordHash, writeRecord } from "./records";
import { prepareRemoteRebind, readRemoteLedger, writeRemoteLedger, type RemoteLedger, type Receipt } from "./remote-records";
import { rebindRemoteBackup } from "./remote-rebind";
import { recoverBackupHandoff } from "./restore-operations";
import { backupPolicySchema } from "./policy";

const noCommit = async () => {};
const rebindRemoteLedger = (path: string, from: string, destinationId: string, generation: number) => { const { ledger, write } = prepareRemoteRebind(path, from, destinationId, generation); write(); return ledger; };
const roots: string[] = [];
afterEach(() => { roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "remote-rebind-")); roots.push(root);
  const database = join(root, "state.sqlite3"), directory = privateDirectory(`${database}.backup-operations`), path = join(directory, "remote.json");
  const receipt: Receipt = { backupId: `backup-${randomUUID()}`, manifestHash: "a".repeat(64), manifestSha256: "b".repeat(64), dataAt: new Date(0).toISOString(), sizeBytes: 10, state: "failed", attempts: 1, nextAt: null, confirmedAt: null, snapshotId: null, error: "remote_failed", retryGeneration: 0 };
  const ledger: RemoteLedger = { format: 2, installationId: randomUUID(), destinationId: "a".repeat(64), receipts: [receipt], lastConfirmed: null, archives: [], rebindGeneration: 0, lastRebind: null };
  writeRemoteLedger(path, ledger);
  const input = { databasePath: database, from: ledger.destinationId, destinationId: "b".repeat(64), generation: 1 };
  return { root, database, path, receipt, ledger, input };
}
describe("atomic remote rebind evidence", () => {
  it("migrates checksummed format1 without rewriting or dropping an uncertain receipt", () => {
    const f = fixture(); const { archives, rebindGeneration, lastRebind, ...legacy } = f.ledger; void archives; void rebindGeneration; void lastRebind;
    writeRecord(f.path, { ...legacy, format: 1 }); const before = readFileSync(f.path);
    expect(readRemoteLedger(f.path)).toEqual(f.ledger); expect(readFileSync(f.path)).toEqual(before);
    const next = rebindRemoteLedger(f.path, "a".repeat(64), "b".repeat(64), 1);
    expect(next.archives[0].receipts).toEqual([f.receipt]); expect(next.receipts).toEqual([]); expect(next.lastConfirmed).toBeNull();
    expect(next.installationId).toBe(f.ledger.installationId);
  });
  it("fences matching retries and conflicts and refuses the fifth archive without mutation", () => {
    const f = fixture(); let from = f.ledger.destinationId;
    for (let generation = 1; generation <= 4; generation++) {
      const target = String(generation + 1).repeat(64), next = rebindRemoteLedger(f.path, from, target, generation), before = readFileSync(f.path);
      expect(rebindRemoteLedger(f.path, from, target, generation)).toEqual(next); expect(readFileSync(f.path)).toEqual(before);
      expect(() => rebindRemoteLedger(f.path, from, "f".repeat(64), generation)).toThrow("backup_invalid"); from = target;
    }
    const before = readFileSync(f.path);
    expect(() => rebindRemoteLedger(f.path, from, "f".repeat(64), 5)).toThrow("backup_limit");
    expect(() => rebindRemoteLedger(f.path, "a".repeat(64), "b".repeat(64), 1)).toThrow("backup_invalid");
    expect(readFileSync(f.path)).toEqual(before);
  });
  it("refuses byte/proof limits before publishing a replacement", () => {
    const f = fixture();
    const proofs = Array.from({ length: 256 }, (_, i) => ({ snapshotId: i.toString(16).padStart(64, "0"), tree: "e".repeat(64), state: "partial" as const }));
    const receipt = { ...f.receipt, reconciliation: { passes: 1, readReservedBytes: 256 * 1024 * 1024, proofs } };
    const before = readFileSync(f.path);
    expect(() => writeRemoteLedger(f.path, { ...f.ledger, receipts: Array.from({ length: 5 }, () => ({ ...receipt, backupId: `backup-${randomUUID()}` })) })).toThrow();
    expect(() => writeRecord(f.path, { oversized: "x".repeat(4 * 1024 * 1024) })).toThrow("size limit");
    expect(readFileSync(f.path)).toEqual(before);
  });
  it("refuses a canonical data alias while the owner is active", async () => {
    const f = fixture(), alias = join(f.root, "alias"); symlinkSync(f.root, alias, "dir");
    const ownership = acquireDatabaseOwnership(f.database);
    const before = readFileSync(f.path); let authenticated = false;
    try { await expect(rebindRemoteBackup({ ...f.input, databasePath: join(alias, "state.sqlite3") }, async () => { authenticated = true; }, noCommit)).rejects.toThrow(); }
    finally { ownership.lock.release(); }
    expect(authenticated).toBe(false); expect(readFileSync(f.path)).toEqual(before);
  });
  it("refuses prepared restore under inspection ownership without changing database or journal", async () => {
    const f = fixture(), store = new SqliteStateStore(f.database), backup = join(f.root, "copy"), attachments = join(f.root, "attachments");
    await createControllerBackup(store, backup, { applicationVersion: "fixture", attachmentDirectory: attachments }); store.close();
    const ownership = acquireDatabaseOwnership(f.database);
    try { prepareOwnedRestore(backup, ownership.path, attachments, { actorId: "operator", backupId: "copy", idempotencyKey: "restore" }); } finally { ownership.lock.release(); }
    const journal = `${f.database}.restore/journal.json`, before = [readFileSync(f.database), readFileSync(journal), readFileSync(f.path)];
    expect(() => acquireDatabaseOwnership(f.database, { inspectOnly: true })).toThrow("Unfinished restore");
    await expect(rebindRemoteBackup(f.input, async () => {}, noCommit)).rejects.toThrow("Unfinished restore");
    expect(getOwnedRestoreStatus(f.database)?.state).toBe("prepared");
    expect([readFileSync(f.database), readFileSync(journal), readFileSync(f.path)]).toEqual(before);
    // Explicit ordinary recovery completes the fixture; completed journals must
    // remain compatible with supported canonical parent aliases during rebind.
    const recovered = acquireDatabaseOwnership(f.database); recovered.lock.release();
    const alias = join(f.root, "alias"); symlinkSync(f.root, alias, "dir");
    expect((await rebindRemoteBackup({ ...f.input, databasePath: join(alias, "state.sqlite3") }, async () => {}, noCommit)).generation).toBe(1);
  });
  it("does not repair an interrupted request alias before refusing offline rebind", async () => {
    const f = fixture(), store = new SqliteStateStore(f.database), backup = join(f.root, "copy");
    await createControllerBackup(store, backup, { applicationVersion: "fixture", attachmentDirectory: join(f.root, "attachments") }); store.close();
    const actor = { actorId: "operator", backupId: "copy", idempotencyKey: "request" };
    const result = await requestControllerRestore(f.database, actor.actorId, { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" }, { authorize: () => {}, resolveBackup: () => backup });
    // Restore requests deliberately use a different (ordinary JSON) digest.
    const { createHash } = await import("node:crypto");
    const key = createHash("sha256").update(JSON.stringify([actor.actorId, actor.idempotencyKey])).digest("hex");
    const path = `${f.database}.restore-requests/${key}.json`, alias = `${f.database}.restore-requests/.request-${result.operationId}`;
    linkSync(path, alias); const before = readFileSync(path);
    expect(() => assertNoUnfinishedControllerRestoreRequests(f.database)).toThrow("publication");
    await expect(rebindRemoteBackup(f.input, async () => {}, noCommit)).rejects.toThrow("backup_busy");
    expect(lstatSync(path).nlink).toBe(2); expect(readFileSync(alias)).toEqual(before); expect(readFileSync(path)).toEqual(before);
  });
  it("retains terminal request outcomes across handoff replacement and fences a re-admitted intent", async () => {
    const f = fixture(), store = new SqliteStateStore(f.database), backup = join(f.root, "copy"), attachments = join(f.root, "attachments");
    await createControllerBackup(store, backup, { applicationVersion: "fixture", attachmentDirectory: attachments }); store.close();
    const policy = { authorize: () => {}, resolveBackup: () => backup };
    const request = (key: string) => requestControllerRestore(f.database, "operator", { backupId: "copy", idempotencyKey: key, confirmation: "replace-entire-installation" }, policy);
    const handoff = (accepted: Awaited<ReturnType<typeof request>>, key: string, state: "failed" | "requested") => writeRecord(join(`${f.database}.backup-operations`, "handoff.json"), { format: 1, actor: { actorId: "operator", backupId: "copy", idempotencyKey: key }, operationId: accepted.operationId, createdAt: accepted.createdAt, state, authentication: null, local: true });
    const first = await request("first"); handoff(first, "first", "failed");
    // A crash before persisting the terminal request can use only its exact handoff.
    await rebindRemoteBackup(f.input, async () => {}, noCommit);
    recoverBackupHandoff(f.database, attachments, backupPolicySchema.parse({ directory: f.root }));
    const second = await request("second"); handoff(second, "second", "requested");
    recoverBackupHandoff(f.database, attachments, backupPolicySchema.parse({ directory: f.root }));
    const next = { ...f.input, from: f.input.destinationId, destinationId: "c".repeat(64), generation: 2 };
    expect((await rebindRemoteBackup(next, async () => {}, noCommit)).generation).toBe(2);
    const retried = await request("second"); expect(retried.state).toBe("requested"); expect(retried.operationId).not.toBe(second.operationId);
    const before = readFileSync(f.path);
    await expect(rebindRemoteBackup({ ...next, from: next.destinationId, destinationId: "d".repeat(64), generation: 3 }, async () => {}, noCommit)).rejects.toThrow("backup_busy");
    expect(readFileSync(f.path)).toEqual(before);
  });
  it("contacts the new repository, then commits, then writes, and changes nothing when either refuses", async () => {
    const f = fixture(), before = readFileSync(f.path), order: string[] = [];
    const unchanged = (step: string) => async () => { order.push(step); expect(readFileSync(f.path)).toEqual(before); };
    await expect(rebindRemoteBackup(f.input, async () => { throw new Error("unverified"); }, unchanged("commit"))).rejects.toThrow("unverified");
    await expect(rebindRemoteBackup(f.input, unchanged("authenticate"), async () => { throw new Error("lock lost"); })).rejects.toThrow("lock lost");
    expect(order).toEqual(["authenticate"]); expect(readFileSync(f.path)).toEqual(before);
    for (const input of [{ ...f.input, generation: 2 }, { ...f.input, from: "c".repeat(64) }, { ...f.input, destinationId: f.input.from }]) await expect(rebindRemoteBackup(input, unchanged("authenticate"), unchanged("commit"))).rejects.toThrow("backup_invalid");
    expect(order).toEqual(["authenticate"]);
    expect(await rebindRemoteBackup(f.input, unchanged("authenticate"), unchanged("commit"))).toEqual({ destinationId: f.input.destinationId, generation: 1, archivedRepositories: 1, newTargetInitiallyProtected: false });
    expect(order).toEqual(["authenticate", "authenticate", "commit"]);
    // A repeated accepted generation decides again and writes the same bytes.
    const written = readFileSync(f.path), commit = vi.fn(noCommit); await rebindRemoteBackup(f.input, noCommit, commit);
    expect(commit).toHaveBeenCalledOnce(); expect(readFileSync(f.path)).toEqual(written);
    const free = acquireDatabaseOwnership(f.database, { inspectOnly: true }); free.lock.release();
  });
  it.each(["requested", "maintenance", "executing"])("refuses while a restore handoff is %s, before the repository is contacted", async state => {
    const f = fixture(), contact = vi.fn(noCommit), before = readFileSync(f.path);
    writeRecord(join(`${f.database}.backup-operations`, "handoff.json"), { format: 3, principal: { kind: "operator" }, actor: { actorId: "operator", backupId: "copy", idempotencyKey: "k" }, operationId: randomUUID(), createdAt: new Date().toISOString(), state, executionMode: "better-auth", authentication: { mode: "better-auth", generation: 1, token: null } });
    await expect(rebindRemoteBackup(f.input, contact, contact)).rejects.toThrow("backup_busy");
    expect(contact).not.toHaveBeenCalled(); expect(readFileSync(f.path)).toEqual(before);
  });
  it.each(["before", "after"])("SIGKILL %s publication preserves one generation and idempotent replay", async point => {
    const f = fixture(); writeFileSync(join(f.root, "input.json"), JSON.stringify(f.input), { mode: 0o600 });
    const child = fork(fileURLToPath(new URL("./fixtures/remote-rebind-crash-worker.ts", import.meta.url)), [f.root, point], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
    let stderr = ""; child.stderr?.on("data", value => { stderr += value.toString(); });
    const abort = new AbortController(), timer = setTimeout(() => abort.abort(), 10000);
    try {
      await Promise.race([once(child, "message", { signal: abort.signal }), once(child, "exit").then(() => { throw new Error(`Missed publication boundary: ${stderr}`); })]);
      const exit = once(child, "exit"); child.kill("SIGKILL"); expect((await exit)[1]).toBe("SIGKILL");
      // One binding or the other, whole: never none and never a mix.
      expect(readRemoteLedger(f.path)).toMatchObject(point === "before" ? { rebindGeneration: 0, destinationId: f.input.from, archives: [], receipts: [f.receipt] } : { rebindGeneration: 1, destinationId: f.input.destinationId, receipts: [], archives: [{ destinationId: f.input.from }] });
      await rebindRemoteBackup(f.input, async () => {}, noCommit); const before = readFileSync(f.path);
      await rebindRemoteBackup(f.input, async () => {}, noCommit); expect(readFileSync(f.path)).toEqual(before);
      expect(readRemoteLedger(f.path)?.archives[0].receipts).toEqual([f.receipt]);
      expect(JSON.parse(before.toString()).sha256).toBe(recordHash(JSON.parse(before.toString()).payload));
    } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) { const exit = once(child, "exit"); child.kill("SIGKILL"); await exit; } }
  }, 20000);
});
