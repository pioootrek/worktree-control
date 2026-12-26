// test-tier: heavy (durable SQLite stores)
import { afterEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteStateStore } from "@/server/sqlite-store";
import { BackupOperations } from "./backup-operations";
import { backupPolicySchema } from "./policy";
import { remoteBackupPolicySchema, RemoteBackupReconciliationError, type RemoteBackupTransport } from "./remote-policy";
import { readRecord, writeRecord } from "./records";
import { z } from "zod";
import { prepareRemoteRebind } from "./remote-records";

const INSTALLATION = { kind: "installation" } as const;
const rebind = (path: string, from: string, destinationId: string, generation: number) => { const { ledger, write } = prepareRemoteRebind(path, from, destinationId, generation); write(); return ledger; };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture(enabled = true, transportPolicy: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "remote-backup-")), databasePath = join(root, "state.sqlite3"), store = new SqliteStateStore(databasePath);
  let now = Date.now();
  const transport: RemoteBackupTransport = { destinationId: "a".repeat(64), policy: remoteBackupPolicySchema.parse({ attemptLimit: 1, ...transportPolicy }), upload: vi.fn(async () => ({ snapshotId: "b".repeat(64) })), close: vi.fn(async () => {}) };
  const policy = backupPolicySchema.parse({ directory: join(root, "copies"), intervalSeconds: 60, retainCount: 1 });
  const deps = { databasePath, attachmentDirectory: join(root, "attachments"), applicationVersion: "test", source: store, estimateBytes: () => store.backupEstimateBytes(), permitted: () => true, maintenance: () => false, clock: () => now, remoteTransport: enabled ? transport : undefined };
  const operations = new BackupOperations(policy, deps);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => store.close(), () => operations.close());
  return { root, operations, policy, deps, transport, advance: () => { now += 60_000; } };
}
describe("optional installation transfer", () => {
  it("opens historical local operation records without changing their checksum or enabling transfer", async () => {
    const f = fixture(false); f.operations.create(INSTALLATION, "historical"); await f.operations.drain(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "ledger.json"), ledger = readRecord(path, z.any());
    for (const operation of ledger.operations) delete operation.remoteRequired;
    writeRecord(path, ledger);
    const restarted = new BackupOperations(f.policy, { ...f.deps, remoteTransport: f.transport });
    try { restarted.start(); await restarted.drain(); expect(restarted.status({ requester: INSTALLATION, key: "historical" }).state).toBe("succeeded"); expect(f.transport.upload).not.toHaveBeenCalled(); }
    finally { await restarted.close(); }
  });
  it("does not create remote records, timers, connections or alarms by default", async () => {
    const f = fixture(false); f.operations.start();
    f.operations.create(INSTALLATION, "local"); await f.operations.drain();
    expect(f.operations.remote.status()).toEqual({ enabled: false, pending: 0, error: null, lastConfirmed: null, recovery: "not-measured", destinationId: null, rebindGeneration: 0, archives: [], transfers: [] });
    expect(existsSync(join(f.operations.recordDirectory, "remote.json"))).toBe(false);
    expect(f.transport.upload).not.toHaveBeenCalled();
  });
  it("keeps local success, remote confirmation and recovery evidence separate", async () => {
    const f = fixture(); const createdAt = new Date(f.deps.clock()).toISOString();
    const copy = f.operations.create(INSTALLATION, "now"); await f.operations.drain();
    expect(f.operations.status({ requester: INSTALLATION, key: "now" }).state).toBe("succeeded");
    expect(f.operations.remote.status()).toMatchObject({ enabled: true, pending: 0, lastConfirmed: { backupId: copy.backupId, dataAt: createdAt, snapshotId: "b".repeat(64) }, recovery: "not-measured" });
    expect(f.transport.upload).toHaveBeenCalledOnce();
    expect(f.operations.remote.retry(copy.backupId, 1)).toEqual({ backupId: copy.backupId, state: "confirmed", retryGeneration: 0 });
    expect(f.transport.upload).toHaveBeenCalledOnce();
    const input = vi.mocked(f.transport.upload).mock.calls[0][0];
    expect(input.files.map(file => file.path)).toEqual(["/manifest.json", "/state.sqlite3"]);
    expect(JSON.stringify(f.operations.remote.status())).not.toContain(f.root);
  });
  it("bounds pending admission before creating copies and preserves all pending sources when disabled", async () => {
    const f = fixture(true, { pendingLimit: 2 }); vi.mocked(f.transport.upload).mockRejectedValue(new Error("fixture-password and private-path"));
    const a = f.operations.create(INSTALLATION, "first"); const b = f.operations.create(INSTALLATION, "second");
    expect(() => f.operations.create(INSTALLATION, "third")).toThrow("backup_limit");
    await f.operations.drain();
    expect(f.operations.remote.status()).toMatchObject({ pending: 2, error: "remote_failed", lastConfirmed: null });
    expect(() => f.operations.create(INSTALLATION, "third")).toThrow("backup_limit");
    expect(JSON.stringify(f.operations.remote.status())).not.toContain("fixture-password");
    await f.operations.close();
    const disabled = new BackupOperations(f.policy, { ...f.deps, remoteTransport: undefined });
    try {
      disabled.start(); f.advance(); disabled.tick(); await disabled.drain();
      expect(disabled.remote.status()).toMatchObject({ enabled: false, pending: 2, error: null });
      for (const id of [a.backupId, b.backupId]) expect(existsSync(join(f.policy.directory!, id))).toBe(true);
      expect(f.transport.upload).toHaveBeenCalledTimes(2);
    } finally { await disabled.close(); }
  });
  it("gives an explicit fenced retry a fresh bounded budget after an outage", async () => {
    const f = fixture(); vi.mocked(f.transport.upload).mockRejectedValueOnce(new Error("outage"));
    const copy = f.operations.create(INSTALLATION, "outage"); await f.operations.drain();
    expect(f.operations.remote.status().transfers[0]).toMatchObject({ state: "failed", attempts: 1, retryGeneration: 0 });
    expect(() => f.operations.remote.retry(copy.backupId, 2)).toThrow("backup_invalid");
    f.operations.remote.retry(copy.backupId, 1); f.operations.remote.retry(copy.backupId, 1); await f.operations.drain();
    expect(f.operations.remote.status().transfers[0]).toMatchObject({ state: "confirmed", attempts: 1, retryGeneration: 1 });
    expect(f.transport.upload).toHaveBeenCalledTimes(2);
    await f.operations.close(); const restarted = new BackupOperations(f.policy, f.deps);
    try { restarted.start(); restarted.remote.retry(copy.backupId, 1); await restarted.drain(); expect(f.transport.upload).toHaveBeenCalledTimes(2); }
    finally { await restarted.close(); }
  });
  it("reconciles an interrupted final attempt without authorizing another upload", async () => {
    const f = fixture(); f.operations.create(INSTALLATION, "lost-reply"); await f.operations.drain(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "remote.json"), ledger = readRecord(path, z.any());
    ledger.receipts[0].state = "running"; ledger.receipts[0].confirmedAt = null; ledger.receipts[0].snapshotId = null; ledger.lastConfirmed = null; writeRecord(path, ledger);
    const restarted = new BackupOperations(f.policy, f.deps);
    try { restarted.start(); await restarted.drain(); expect(vi.mocked(f.transport.upload).mock.calls[1][1]).toEqual({ reconcileOnly: true }); expect(restarted.remote.status().transfers[0].state).toBe("confirmed"); }
    finally { await restarted.close(); }
  });
  it("reconciles a local publication whose remote receipt was not saved before restart", async () => {
    const f = fixture(); const copy = f.operations.create(INSTALLATION, "intent"); await f.operations.drain(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "remote.json"), ledger = readRecord(path, z.any()); ledger.receipts = []; ledger.lastConfirmed = null; writeRecord(path, ledger);
    const restarted = new BackupOperations(f.policy, f.deps);
    try { restarted.start(); await restarted.drain(); expect(restarted.remote.status().lastConfirmed?.backupId).toBe(copy.backupId); }
    finally { await restarted.close(); }
  });
  it("never transports unrecorded/migration/manual-path copies or a changed verified source", async () => {
    const f = fixture(); f.operations.create(INSTALLATION, "explicit", join(f.root, "explicit")); await f.operations.drain();
    expect(f.transport.upload).not.toHaveBeenCalled();
    vi.mocked(f.transport.upload).mockRejectedValueOnce(new Error("outage"));
    const copy = f.operations.create(INSTALLATION, "altered"); await f.operations.drain();
    writeFileSync(join(f.policy.directory!, copy.backupId, "unexpected"), "not in manifest");
    f.operations.remote.retry(copy.backupId, 1); await f.operations.drain();
    expect(f.transport.upload).toHaveBeenCalledOnce(); expect(f.operations.remote.status().lastConfirmed).toBeNull();
  });
  it("rejects a replacement repository and preserves external receipts across store data changes", async () => {
    const f = fixture(); vi.mocked(f.transport.upload).mockRejectedValue(new Error("lost repository"));
    const pending = f.operations.create(INSTALLATION, "repository"); await f.operations.drain(); await f.operations.close();
    expect(() => new BackupOperations(f.policy, { ...f.deps, remoteTransport: { ...f.transport, destinationId: "c".repeat(64) } })).toThrow("backup_invalid");
    const disabled = new BackupOperations(f.policy, { ...f.deps, remoteTransport: undefined });
    try {
      disabled.start(); await disabled.drain();
      expect(disabled.remote.status()).toMatchObject({ enabled: false, pending: 1, error: null });
      expect(disabled.remote.protectedIds().has(pending.backupId)).toBe(true);
      disabled.create(INSTALLATION, "rescue", join(f.root, "rescue")); await disabled.drain();
      expect(disabled.status({ requester: INSTALLATION, key: "rescue" }).state).toBe("succeeded");
      expect(f.transport.upload).toHaveBeenCalledOnce();
      expect(readFileSync(join(f.operations.recordDirectory, "remote.json"), "utf8")).toContain(pending.backupId);
    } finally { await disabled.close(); }
  });
  it("compacts confirmed retired service receipts beyond 1024 while preserving latest evidence and pending work", async () => {
    const f = fixture(); f.operations.create(INSTALLATION, "seed"); await f.operations.drain(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "remote.json"), ledger = readRecord(path, z.any());
    const seed = ledger.receipts[0];
    ledger.receipts.push(...Array.from({ length: 1100 }, () => ({ ...seed, backupId: `backup-${crypto.randomUUID()}` })));
    const pending = { ...seed, backupId: `backup-${crypto.randomUUID()}`, state: "failed", confirmedAt: null, snapshotId: null, error: "remote_failed" }; ledger.receipts.push(pending); writeRecord(path, ledger);
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      restarted.create(INSTALLATION, "after-1100"); await restarted.drain();
      const persisted = readRecord(path, z.any()); expect(persisted.receipts).toHaveLength(3);
      expect(persisted.receipts.some((value: { backupId: string }) => value.backupId === pending.backupId)).toBe(true);
      expect(persisted.lastConfirmed).not.toBeNull();
    } finally { await restarted.close(); }
  });
  it("preserves archived pins when disabled and admits only one explicit new-target transfer with original age", async () => {
    const f = fixture(); vi.mocked(f.transport.upload).mockRejectedValueOnce(new Error("old uncertain outcome"));
    const copy = f.operations.create(INSTALLATION, "old-target"); await f.operations.drain(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "remote.json"); rebind(path, f.transport.destinationId, "c".repeat(64), 1);
    const transport = { ...f.transport, destinationId: "c".repeat(64) };
    const disabled = new BackupOperations(f.policy, { ...f.deps, remoteTransport: undefined });
    expect(disabled.remote.protectedIds().has(copy.backupId)).toBe(true); await disabled.close();
    const restarted = new BackupOperations(f.policy, { ...f.deps, remoteTransport: transport });
    try {
      restarted.start(); await restarted.drain(); expect(transport.upload).toHaveBeenCalledOnce();
      expect(restarted.remote.status()).toMatchObject({ lastConfirmed: null, pending: 0, archives: [{ pinned: 1, receipts: 1 }] });
      expect(() => restarted.remote.reupload(`backup-${crypto.randomUUID()}`)).toThrow("backup_missing");
      restarted.remote.reupload(copy.backupId); restarted.remote.reupload(copy.backupId); await restarted.drain();
      expect(transport.upload).toHaveBeenCalledTimes(2);
      expect(restarted.remote.status().lastConfirmed).toMatchObject({ backupId: copy.backupId, dataAt: copy.createdAt });
      expect(restarted.remote.protectedIds().has(copy.backupId)).toBe(true);
      expect(readRecord(path, z.any()).archives[0].receipts[0].error).toBe("remote_failed");
    } finally { await restarted.close(); }
  });
  it("persists continuation budgets through restart without spending another write attempt", async () => {
    const f = fixture(true, { retrySeconds: 60 });
    const proof = { snapshotId: "d".repeat(64), tree: "e".repeat(64), state: "partial" as const };
    vi.mocked(f.transport.upload).mockResolvedValue({ progress: true, proofs: [proof], uploadAttempted: false });
    const copy = f.operations.create(INSTALLATION, "progress"); await f.operations.drain();
    expect(f.operations.remote.status().transfers[0]).toMatchObject({ state: "pending", attempts: 0, reconciliation: { passes: 1, classified: 1, readReservedBytes: 256 * 1024 * 1024 } });
    await f.operations.close(); const restarted = new BackupOperations(f.policy, f.deps);
    try {
      restarted.start(); await restarted.drain(); expect(f.transport.upload).toHaveBeenCalledOnce();
      for (let i = 1; i < 8; i++) { f.advance(); restarted.remote.tick(); await restarted.drain(); }
      expect(f.transport.upload).toHaveBeenCalledTimes(8);
      expect(restarted.remote.status().transfers[0]).toMatchObject({ state: "failed", attempts: 0, reconciliation: { passes: 8, classified: 1, readReservedBytes: 2 * 1024 ** 3 } });
      f.advance(); restarted.remote.tick(); await restarted.drain(); expect(f.transport.upload).toHaveBeenCalledTimes(8);
      vi.mocked(f.transport.upload).mockResolvedValue({ snapshotId: "f".repeat(64) }); restarted.remote.retry(copy.backupId, 1); await restarted.drain();
      expect(vi.mocked(f.transport.upload).mock.calls[8][0].reconciliation?.proofs).toEqual([proof]);
      expect(restarted.remote.status().transfers[0]).toMatchObject({ state: "confirmed", attempts: 1, retryGeneration: 1, reconciliation: { passes: 1 } });
    } finally { await restarted.close(); }
    // Eight durable verification passes share CI resources; retry budgets use the fixture clock.
  }, 20_000);

  it("retains original source identity and requires fenced operator retry after changed inventory", async () => {
    const f = fixture(true, { attemptLimit: 3, retrySeconds: 60 });
    const proof = { snapshotId: "d".repeat(64), tree: "e".repeat(64), state: "partial" as const };
    vi.mocked(f.transport.upload).mockResolvedValueOnce({ progress: true, proofs: [proof], uploadAttempted: false, inventoryHash: "f".repeat(64) }).mockRejectedValueOnce(new RemoteBackupReconciliationError());
    const copy = f.operations.create(INSTALLATION, "changed-inventory"); await f.operations.drain(); f.advance(); f.operations.remote.tick(); await f.operations.drain();
    expect(f.operations.remote.status().transfers[0]).toMatchObject({ state: "failed", error: "remote_inventory_changed", reconciliation: { passes: 2, classified: 1 } });
    await f.operations.close(); const restarted = new BackupOperations(backupPolicySchema.parse({ ...f.policy, intervalSeconds: null }), f.deps);
    try {
      restarted.start(); f.advance(); restarted.remote.tick(); await restarted.drain(); expect(f.transport.upload).toHaveBeenCalledTimes(2);
      vi.mocked(f.transport.upload).mockResolvedValue({ snapshotId: "c".repeat(64) });
      restarted.remote.retry(copy.backupId, 1); await restarted.drain();
      const input = vi.mocked(f.transport.upload).mock.calls[2][0], original = vi.mocked(f.transport.upload).mock.calls[0][0];
      expect(input.reconciliation?.inventoryHash).toBeUndefined(); expect(input.reconciliation?.proofs).toEqual([proof]);
      expect(input.manifestSha256).toBe(original.manifestSha256); expect(input.installationId).toBe(original.installationId); expect(input.backupId).toBe(copy.backupId);
      expect(restarted.remote.status().lastConfirmed?.dataAt).toBe(copy.createdAt);
    } finally { await restarted.close(); }
  });
  it("refuses explicit reupload when the archived original manifest changed", async () => {
    const f = fixture(); const copy = f.operations.create(INSTALLATION, "original"); await f.operations.drain(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "remote.json"); rebind(path, "a".repeat(64), "c".repeat(64), 1);
    const manifestPath = join(f.policy.directory!, copy.backupId, "manifest.json"), manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.applicationVersion = "changed"; writeFileSync(manifestPath, JSON.stringify(manifest), { mode: 0o600 });
    const restarted = new BackupOperations(f.policy, { ...f.deps, remoteTransport: { ...f.transport, destinationId: "c".repeat(64) } });
    try { expect(() => restarted.remote.reupload(copy.backupId)).toThrow("backup_invalid"); expect(f.transport.upload).toHaveBeenCalledOnce(); expect(restarted.remote.status().lastConfirmed).toBeNull(); }
    finally { await restarted.close(); }
  });

  it("holds remote evidence capacity across await while permitting duplicate identity reads", async () => {
    const f = fixture(true, { pendingLimit: 2 }); vi.mocked(f.transport.upload).mockRejectedValue(new Error("old uncertain outcomes"));
    const a = f.operations.create(INSTALLATION, "first-old"), b = f.operations.create(INSTALLATION, "second-old");
    await f.operations.drain(); await f.operations.close();
    rebind(join(f.operations.recordDirectory, "remote.json"), "a".repeat(64), "c".repeat(64), 1);
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    vi.mocked(f.transport.upload).mockImplementationOnce(async () => { await hold; return { snapshotId: "f".repeat(64) }; });
    const restarted = new BackupOperations(backupPolicySchema.parse({ ...f.policy, intervalSeconds: null }), { ...f.deps, remoteTransport: { ...f.transport, destinationId: "c".repeat(64) } });
    try {
      restarted.remote.reupload(a.backupId);
      const deadline = Date.now() + 10000;
      while (vi.mocked(f.transport.upload).mock.calls.length < 3 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
      expect(f.transport.upload).toHaveBeenCalledTimes(3);
      expect(restarted.remote.reupload(a.backupId)).toEqual({ backupId: a.backupId, state: "running", retryGeneration: 0 });
      expect(() => restarted.remote.reupload(b.backupId)).toThrow("backup_busy");
      expect(restarted.remote.status().transfers).toHaveLength(1);
      release(); await restarted.drain();
      restarted.remote.reupload(b.backupId); await restarted.drain();
      expect(f.transport.upload).toHaveBeenCalledTimes(4);
      expect(restarted.remote.status().archives[0].pinned).toBe(2);
    } finally { release(); await restarted.close(); }
  }, 20000);

  it("releases saturated archived and confirmed proof caches without losing pins or blocking new uploads", async () => {
    const f = fixture(true, { pendingLimit: 8 });
    const proofs = Array.from({ length: 256 }, (_, i) => ({ snapshotId: i.toString(16).padStart(64, "0"), tree: "e".repeat(64), state: "partial" as const }));
    vi.mocked(f.transport.upload).mockResolvedValue({ progress: true, proofs, uploadAttempted: false });
    const copies = [];
    for (let i = 0; i < 4; i++) { copies.push(f.operations.create(INSTALLATION, `saturated-${i}`)); await f.operations.drain(); }
    const path = join(f.operations.recordDirectory, "remote.json");
    expect(readRecord(path, z.any()).receipts.reduce((n: number, r: { reconciliation: { proofs: unknown[] } }) => n + r.reconciliation.proofs.length, 0)).toBe(1024);
    await f.operations.close(); const rebound = rebind(path, "a".repeat(64), "c".repeat(64), 1);
    expect(rebound.archives[0].receipts).toHaveLength(4);
    expect(rebound.archives[0].receipts.every(r => r.reconciliation?.proofs.length === 0 && r.reconciliation.passes === 1)).toBe(true);
    vi.mocked(f.transport.upload).mockResolvedValue({ snapshotId: "f".repeat(64), proofs });
    const restarted = new BackupOperations(backupPolicySchema.parse({ ...f.policy, intervalSeconds: null }), { ...f.deps, remoteTransport: { ...f.transport, destinationId: "c".repeat(64) } });
    try {
      for (const copy of copies.slice(0, 2)) {
        restarted.remote.reupload(copy.backupId); await restarted.drain();
        expect(restarted.remote.status().transfers[0]).toMatchObject({ state: "confirmed", reconciliation: { classified: 0 } });
        expect(vi.mocked(f.transport.upload).mock.lastCall?.[0].proofLimit).toBe(256);
      }
      expect(restarted.remote.protectedIds().size).toBe(4);
      expect(restarted.remote.status().archives[0]).toMatchObject({ pinned: 4, receipts: 4 });
    } finally { await restarted.close(); }
  });

  it("commits a re-upload and a retry once, before the first durable change, and also when nothing is left to do", async () => {
    const f = fixture(); vi.mocked(f.transport.upload).mockRejectedValue(new Error("outage"));
    const copy = f.operations.create(INSTALLATION, "copy"); await f.operations.drain();
    const path = join(f.operations.recordDirectory, "remote.json"), before = readFileSync(path), refuse = () => { throw new Error("refused"); };
    const untouched = vi.fn(() => { expect(readFileSync(path)).toEqual(before); });
    // Refused before the decision.
    expect(() => f.operations.remote.retry(copy.backupId, 2, untouched)).toThrow("backup_invalid");
    expect(() => f.operations.remote.retry(`backup-${crypto.randomUUID()}`, 1, untouched)).toThrow("backup_missing");
    expect(() => f.operations.remote.reupload(`backup-${crypto.randomUUID()}`, untouched)).toThrow("backup_missing");
    expect(untouched).not.toHaveBeenCalled();
    // Refused by the decision.
    expect(() => f.operations.remote.retry(copy.backupId, 1, refuse)).toThrow("refused");
    expect(readFileSync(path)).toEqual(before); expect(f.operations.remote.status().transfers[0]).toMatchObject({ state: "failed", retryGeneration: 0 });
    f.operations.remote.retry(copy.backupId, 1, untouched); expect(untouched).toHaveBeenCalledOnce();
    await f.operations.drain();
    // The accepted generation again, and an older one, decide and change nothing.
    const settled = readFileSync(path), again = vi.fn();
    for (const answer of [f.operations.remote.retry(copy.backupId, 1, again), f.operations.remote.reupload(copy.backupId, again)]) expect(answer).toEqual({ backupId: copy.backupId, state: "failed", retryGeneration: 1 });
    expect(again).toHaveBeenCalledTimes(2); expect(readFileSync(path)).toEqual(settled); expect(f.transport.upload).toHaveBeenCalledTimes(2);
    await f.operations.close(); rebind(path, "a".repeat(64), "c".repeat(64), 1);
    const restarted = new BackupOperations(backupPolicySchema.parse({ ...f.policy, intervalSeconds: null }), { ...f.deps, remoteTransport: { ...f.transport, destinationId: "c".repeat(64) } });
    try {
      const bound = readFileSync(path);
      expect(() => restarted.remote.reupload(copy.backupId, refuse)).toThrow("refused");
      expect(readFileSync(path)).toEqual(bound); expect(restarted.remote.status().transfers).toEqual([]);
      const commit = vi.fn(() => { expect(readFileSync(path)).toEqual(bound); });
      expect(restarted.remote.reupload(copy.backupId, commit)).toMatchObject({ backupId: copy.backupId, retryGeneration: 0 }); expect(commit).toHaveBeenCalledOnce();
      await restarted.drain();
    } finally { await restarted.close(); }
  });
  it("keeps the receipts of retired copies, in memory and on disk, when a re-upload is refused", async () => {
    const f = fixture(); const copy = f.operations.create(INSTALLATION, "copy"); await f.operations.drain(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "remote.json"); rebind(path, "a".repeat(64), "c".repeat(64), 1);
    // A confirmed copy of the new repository whose files and local record are gone: what a re-upload makes room from.
    const ledger = readRecord(path, z.any()), retired = `backup-${crypto.randomUUID()}`;
    ledger.receipts.push({ ...ledger.archives[0].receipts[0], backupId: retired }); writeRecord(path, ledger);
    const restarted = new BackupOperations(backupPolicySchema.parse({ ...f.policy, intervalSeconds: null }), { ...f.deps, remoteTransport: { ...f.transport, destinationId: "c".repeat(64) } });
    const known = () => restarted.remote.status().transfers.map(transfer => transfer.backupId);
    try {
      const before = readFileSync(path), status = restarted.remote.status(); expect(known()).toEqual([retired]);
      expect(() => restarted.remote.reupload(copy.backupId, () => { throw new Error("refused"); })).toThrow("refused");
      expect(restarted.remote.status()).toEqual(status); expect(readFileSync(path)).toEqual(before);
      restarted.remote.reupload(copy.backupId); await restarted.drain();
      expect(known()).toEqual([copy.backupId]);
    } finally { await restarted.close(); }
  });
});
