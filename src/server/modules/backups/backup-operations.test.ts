// test-tier: heavy (durable SQLite backups)
import { chmodSync, linkSync, mkdirSync, mkdtempSync, existsSync, readdirSync, rmSync, renameSync, symlinkSync, writeFileSync, readFileSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SqliteStateStore } from "@/server/sqlite-store";
import { AuthenticationService } from "@/server/modules/authentication";
import { SUPPORTED_SCHEMA_VERSION } from "@/server/infrastructure/sqlite";
import { BackupOperations } from "./backup-operations";
import { BackupCatalog } from "./catalog";
import { backupPolicySchema } from "./policy";
import { recordHash, writeRecord } from "./records";
import { changeAdmin, createAdminAccount, createHumanAccount, disableAccount } from "./fixtures/backup-accounts";
import { backupOwnerPermitted } from "@/server/bootstrap/backups";
import { ownerKey, ownsRecord, type BackupOwner } from "./backup-owner";
import { evaluateBackupMonitor, parseBackupMonitorOptions } from "@/cli/backup-monitor";
import { installationActor } from "../../../../tests/support/stored-state";

vi.mock("node:fs", async importOriginal => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, statfsSync: vi.fn(actual.statfsSync) };
});

const INSTALLATION = { kind: "installation" } as const, OPERATOR = { kind: "operator" } as const;
const account = (accountId: string): BackupOwner => ({ kind: "account", accountId });
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture(options: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "backup-operations-"));
  const store = new SqliteStateStore(join(root, "state.sqlite3"));
  const authentication = new AuthenticationService(store); authentication.generateToken("fixture");
  const actor = installationActor(store);
  let now = Date.parse("2026-10-01T00:00:00Z"), maintenance = false, mode = "token";
  const policy = backupPolicySchema.parse({ directory: join(root, "copies"), uiActions: ["create", "restore"], ...options });
  const deps = { databasePath: join(root, "state.sqlite3"), attachmentDirectory: join(root, "attachments"), applicationVersion: "fixture", source: store, estimateBytes: () => store.backupEstimateBytes(), permitted: backupOwnerPermitted(store, () => mode), maintenance: () => maintenance, clock: () => now };
  const operations = new BackupOperations(policy, deps);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }), () => store.close(), () => operations.close());
  return { root, store, authentication, actor, operations, policy, deps, advance: (ms: number) => { now += ms; }, maintain: () => { maintenance = true; }, setMode: (value: string) => { mode = value; } };
}

describe("service backup operations", () => {
  it("explains a scheduled catalog-budget refusal and preserves its evidence across restart", async () => {
    const f = fixture({ intervalSeconds: 60, maxBytes: 6_442_450_944 });
    // Catalog and nearby snapshot sizes from the incident, with no production data.
    vi.spyOn(f.deps, "estimateBytes").mockReturnValue(765_765_197);
    const list = vi.spyOn(f.operations.catalog, "list").mockReturnValue([
      { id: `backup-${crypto.randomUUID()}`, createdAt: null, sizeBytes: 6_361_245_145, compatibility: "supported", verification: "verified", protected: true },
    ]);
    const backup = vi.spyOn(f.store, "backup");
    vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(f.root), bavail: 10_000_000, bsize: 4096 });
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    const expected = {
      state: "failed", error: "backup_limit",
      limit: { reason: "catalog_bytes", current: 6_361_245_145, required: 765_765_197, maximum: 6_442_450_944 },
    };
    expect(f.operations.overview().schedule.lastOperation).toMatchObject(expected);
    expect(backup).not.toHaveBeenCalled();
    list.mockRestore();
    await f.operations.close();
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      expect(restarted.overview().schedule.lastOperation).toMatchObject(expected);
      expect(restarted.create("scheduler", `service:${f.deps.clock()}`)).toMatchObject(expected);
      expect(backup).not.toHaveBeenCalled();
    } finally { await restarted.close(); }
  });
  it("distinguishes disk headroom from catalog budget and succeeds at the next scheduled deadline", async () => {
    const f = fixture({ intervalSeconds: 60 });
    const required = f.deps.estimateBytes() + 16 * 1024 ** 2;
    vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(f.root), bavail: required - 1, bsize: 1 });
    const backup = vi.spyOn(f.store, "backup");
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    const failed = f.operations.overview().schedule.lastOperation!;
    expect(failed).toMatchObject({ state: "failed", error: "backup_limit", limit: { reason: "filesystem_space", current: 0, required, maximum: required - 1 } });
    expect(backup).not.toHaveBeenCalled();
    // Exactly enough destination space passes; the failed deadline is never replayed.
    vi.mocked(statfsSync).mockReturnValueOnce({ ...statfsSync(f.root), bavail: required, bsize: 1 });
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    const overview = f.operations.overview();
    expect(overview.schedule.lastOperation).toMatchObject({ state: "succeeded", error: null });
    expect(overview.schedule.lastOperation).not.toHaveProperty("limit");
    expect(overview.schedule.retention).toBe("succeeded");
    expect(overview.operations.find(op => op.operationId === failed.operationId)).toEqual(failed);
    expect(backup).toHaveBeenCalledOnce();
    expect(overview.copies).toHaveLength(1);
    await expect(f.operations.catalog.verifyAsync(overview.copies[0].id)).resolves.toMatchObject({ formatVersion: 1 });
  });
  it("preserves existing manual and scheduled recovery points when the next snapshot cannot fit", async () => {
    const f = fixture({ intervalSeconds: 60, retainCount: 1 });
    f.operations.create(INSTALLATION, "protected-manual"); await f.operations.drain();
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    const before = f.operations.overview().copies;
    const current = before.reduce((sum, copy) => sum + copy.sizeBytes!, 0);
    vi.spyOn(f.deps, "estimateBytes").mockReturnValue(f.policy.maxBytes - current + 1);
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    expect(f.operations.overview().schedule.lastOperation).toMatchObject({ state: "failed", limit: { reason: "catalog_bytes" } });
    expect(f.operations.overview().copies).toEqual(before);
    expect(f.operations.status({ requester: INSTALLATION, key: "protected-manual" }).state).toBe("succeeded");
  });
  it("reports a later manual failure when scheduled priority overtakes its older admission", async () => {
    const f = fixture({ intervalSeconds: 60 });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.operations.enqueueExport("monitor-gate", 1, () => gate, () => release());
    const backup = f.store.backup.bind(f.store);
    let count = 0;
    vi.spyOn(f.store, "backup").mockImplementation(async (...args) => { f.advance(1000); if (++count === 2) throw new Error("Manual backup failed."); return backup(...args); });
    f.operations.create(INSTALLATION, "older-manual"); f.advance(60_000); f.operations.tick();
    release(); await f.operations.drain();
    expect(f.operations.overview().schedule.lastOperation?.state).toBe("succeeded");
    expect(f.operations.status({ requester: INSTALLATION, key: "older-manual" }).state).toBe("failed");
    const metadata = f.operations.monitorMetadata();
    expect(metadata.local).toMatchObject({ dataAt: "2026-10-01T00:01:00.000Z", lastAttempt: { dataAt: "2026-10-01T00:00:00.000Z", state: "failed", error: "backup_failed" } });
    expect(evaluateBackupMonitor(metadata, parseBackupMonitorOptions(["--enabled"]), f.deps.clock())).toMatchObject({ severity: "critical", alerts: ["local_failed"] });
  });
  it("projects bounded CLI metadata without scans and distinguishes missing recorded copies", async () => {
    const f = fixture({ intervalSeconds: 60 });
    const created = f.operations.create(INSTALLATION, "monitor-copy"); await f.operations.drain();
    const scan = vi.spyOn(f.operations.catalog, "list").mockImplementation(() => { throw new Error("Monitor must not scan."); });
    const hydrate = vi.spyOn(f.operations.catalog, "manifest").mockImplementation(() => { throw new Error("Monitor must not hydrate."); });
    expect(f.operations.monitorMetadata()).toMatchObject({ scheduleEnabled: true, local: { dataAt: "2026-10-01T00:00:00.000Z", lastAttempt: { state: "succeeded" }, error: null }, remote: { enabled: false, dataAt: null } });
    expect(JSON.stringify(f.operations.monitorMetadata())).not.toContain(f.root);
    expect(JSON.stringify(f.operations.monitorMetadata())).not.toContain(f.actor.credentialId);
    const copy = join(f.policy.directory!, created.backupId);
    renameSync(join(copy, "state.sqlite3"), join(copy, "state.saved"));
    symlinkSync(join(copy, "state.saved"), join(copy, "state.sqlite3"));
    expect(f.operations.monitorMetadata().local).toMatchObject({ dataAt: null, error: "metadata_unavailable" });
    rmSync(copy, { recursive: true });
    expect(f.operations.monitorMetadata().local).toMatchObject({ dataAt: null, error: "metadata_unavailable" });
    expect(scan).not.toHaveBeenCalled(); expect(hydrate).not.toHaveBeenCalled();
  });
  it.each(["pre-migration-v1", "pre-project-id-repair-v49"])("distinguishes an unrecorded valid %s copy from a failed verification", async kind => {
    const f = fixture(); const created = f.operations.create(INSTALLATION, "migration-fixture"); await f.operations.drain();
    const id = `${kind}-${crypto.randomUUID()}`;
    renameSync(join(f.policy.directory!, created.backupId), join(f.policy.directory!, id));
    expect(f.operations.overview().copies).toEqual([expect.objectContaining({ id, compatibility: "supported", verification: "unverified", protected: true })]);
    await expect(f.operations.catalog.verifyAsync(id)).resolves.toMatchObject({ formatVersion: 1 });
    // What the preview and the acceptance of a restore resolve and check.
    await expect(f.operations.verifyCopy(id)).resolves.toMatchObject({ formatVersion: 1 });
    writeFileSync(join(f.policy.directory!, id, "manifest.json"), "corrupt", { mode: 0o600 });
    expect(f.operations.overview().copies[0]).toMatchObject({ verification: "failed", protected: true });
  });
  it("keeps the schedule usable with a full manual idempotency history across restart", async () => {
    const f = fixture({ intervalSeconds: 60 }); await f.operations.close();
    const path = join(f.operations.recordDirectory, "ledger.json"), envelope = JSON.parse(readFileSync(path, "utf8"));
    envelope.payload.operations = Array.from({ length: 1024 }, (_, index) => ({ operationId: crypto.randomUUID(), backupId: `backup-${crypto.randomUUID()}`, actorId: `installation:${f.actor.credentialId}`, key: `manual:${index}`, state: "failed", createdAt: new Date(f.deps.clock()).toISOString(), finishedAt: new Date(f.deps.clock()).toISOString(), error: "backup_failed", destination: join(f.policy.directory!, `absent-${index}`), scheduled: false, manifestHash: null }));
    envelope.sha256 = recordHash(envelope.payload); writeFileSync(path, JSON.stringify(envelope), { mode: 0o600 });
    const firstId = envelope.payload.operations[0].operationId;
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      expect(restarted.create(INSTALLATION, "manual:0").operationId).toBe(firstId);
      expect(() => restarted.create(INSTALLATION, "new-manual")).toThrow("backup_limit");
      try { restarted.create(INSTALLATION, "new-manual"); } catch (error) {
        expect(error).toMatchObject({ limit: { reason: "manual_history", current: 1024, required: 1, maximum: 1024 } });
      }
      expect(restarted.create(INSTALLATION, "manual:0")).not.toHaveProperty("limit");
      f.advance(60_000); restarted.tick(); await restarted.drain();
      expect(restarted.overview().schedule.lastOperation?.state).toBe("succeeded");
      expect(restarted.overview().schedule.error).toBeNull();
    } finally { await restarted.close(); }
    const again = new BackupOperations(f.policy, f.deps);
    try {
      expect(again.create(INSTALLATION, "manual:0").operationId).toBe(firstId);
      f.advance(60_000); again.tick(); await again.drain();
      expect(again.overview().schedule.lastOperation?.state).toBe("succeeded");
    } finally { await again.close(); }
  });
  it("serializes live backups on the controller connection and persists idempotency across restart", async () => {
    const f = fixture();
    const a = f.operations.create(INSTALLATION, "same"), duplicate = f.operations.create(INSTALLATION, "same");
    expect(duplicate.operationId).toBe(a.operationId);
    f.operations.create(INSTALLATION, "second"); await f.operations.drain();
    expect(f.operations.overview().copies).toHaveLength(2);
    expect(f.operations.status({ requester: INSTALLATION, key: "same" }).state).toBe("succeeded");
    await f.operations.close();
    const restarted = new BackupOperations(f.policy, f.deps);
    try { expect(restarted.create(INSTALLATION, "same").operationId).toBe(a.operationId); expect(restarted.overview().copies).toHaveLength(2); }
    finally { await restarted.close(); }
    expect(() => new SqliteStateStore(f.deps.databasePath)).toThrow(/already running/);
  });
  it("caps admission and history and keeps manual creation separate from the next deadline", async () => {
    const f = fixture({ intervalSeconds: 60, queueLimit: 1 });
    const next = f.operations.overview().schedule.nextAt;
    f.operations.create(INSTALLATION, "manual");
    expect(() => f.operations.create(INSTALLATION, "full")).toThrow("backup_limit");
    expect(f.operations.overview().schedule.nextAt).toBe(next);
    await f.operations.drain();
  });
  it("admits only one overdue attempt after a long outage and does not run retention when disabled", async () => {
    const f = fixture({ intervalSeconds: 60, retainCount: 1 });
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    expect(f.operations.overview().copies).toHaveLength(1);
    await f.operations.close(); f.advance(10 * 86400_000);
    const restarted = new BackupOperations(f.policy, f.deps);
    restarted.tick(); restarted.tick(); await restarted.drain();
    expect(restarted.overview().operations).toHaveLength(3);
    expect(Date.parse(restarted.overview().schedule.nextAt!)).toBeGreaterThan(f.deps.clock());
    await restarted.close();
    const disabled = new BackupOperations({ ...f.policy, intervalSeconds: null }, f.deps);
    try { disabled.start(); disabled.tick(); expect(disabled.overview().schedule.nextAt).toBeNull(); expect(disabled.overview().copies).toHaveLength(1); }
    finally { await disabled.close(); }
  });
  it("retains unknown/manual/pre-migration files and refuses altered or symlinked candidates", async () => {
    const f = fixture({ intervalSeconds: 60, retainCount: 1 });
    f.operations.create(INSTALLATION, "manual"); await f.operations.drain();
    writeFileSync(join(f.policy.directory!, "unrelated"), "keep");
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    const first = f.operations.overview().schedule.lastOperation!;
    const path = join(f.policy.directory!, first.backupId), original = join(path, "manifest.json");
    writeFileSync(original, "corrupt", { mode: 0o600 });
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    expect(existsSync(original)).toBe(true); expect(existsSync(join(f.policy.directory!, "unrelated"))).toBe(true);
    expect(f.operations.overview().copies).toHaveLength(3);
    expect(f.operations.overview().schedule.retention).toBe("failed");
    rmSync(path, { recursive: true }); symlinkSync(f.root, path);
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    expect(readFileSync(join(f.policy.directory!, "unrelated"), "utf8")).toBe("keep");
  });
  it("accepts, lists, protects and counts every maintenance prefix, and never offers one to retention, even through a scheduled ledger record", async () => {
    const f = fixture({ intervalSeconds: 60, retainCount: 1 });
    const ids = [`pre-migration-v28-${crypto.randomUUID()}`, `pre-establishment-v28-${crypto.randomUUID()}`, `pre-upgrade-v52-${crypto.randomUUID()}`, `pre-project-id-repair-v49-${crypto.randomUUID()}`];
    for (const [index, id] of ids.entries()) {
      const created = f.operations.create(INSTALLATION, `maintenance-${index}`); await f.operations.drain();
      renameSync(join(f.policy.directory!, created.backupId), join(f.policy.directory!, id));
    }
    // Scheduled copies whose ledger records name a maintenance ID: the overlay must not lift the protection.
    const overlays = [`pre-upgrade-v52-${crypto.randomUUID()}`, `pre-project-id-repair-v64-${crypto.randomUUID()}`], path = join(f.operations.recordDirectory, "ledger.json");
    let restarted = f.operations;
    try {
      for (const overlaid of overlays) {
        f.advance(60_000); restarted.tick(); await restarted.drain();
        const scheduled = restarted.overview().schedule.lastOperation!;
        await restarted.close();
        renameSync(join(f.policy.directory!, scheduled.backupId), join(f.policy.directory!, overlaid));
        const envelope = JSON.parse(readFileSync(path, "utf8"));
        const record = envelope.payload.operations.find((operation: { backupId: string }) => operation.backupId === scheduled.backupId);
        Object.assign(record, { backupId: overlaid, destination: join(f.policy.directory!, overlaid) });
        envelope.sha256 = recordHash(envelope.payload); writeFileSync(path, JSON.stringify(envelope), { mode: 0o600 });
        restarted = new BackupOperations(f.policy, f.deps);
      }
      for (let round = 0; round < 3; round++) { f.advance(60_000); restarted.tick(); await restarted.drain(); }
      expect(restarted.overview().schedule.retention).toBe("succeeded");
      const copies = restarted.overview().copies;
      for (const id of [...ids, ...overlays]) {
        expect(existsSync(join(f.policy.directory!, id)), id).toBe(true);
        expect(copies.find(copy => copy.id === id), id).toMatchObject({ compatibility: "supported", protected: true });
      }
      // Each one counts toward the catalogue's bytes, as every listed copy in the configured directory does.
      const listed = restarted.catalog.list();
      for (const id of [...ids, ...overlays]) expect(listed.find(copy => copy.id === id)?.sizeBytes, id).toBeGreaterThan(0);
      // Only the scheduled copies beyond the retained count were removed.
      expect(copies.filter(copy => copy.id.startsWith("backup-"))).toHaveLength(1);
    } finally { await restarted.close(); }
  });
  it("accounts for durable queued/running interruption and never repeats failed keys", async () => {
    const f = fixture(); await f.operations.close();
    const path = join(f.operations.recordDirectory, "ledger.json"), envelope = JSON.parse(readFileSync(path, "utf8"));
    envelope.payload.operations.push({ operationId: crypto.randomUUID(), backupId: `backup-${crypto.randomUUID()}`, actorId: `installation:${f.actor.credentialId}`, key: "interrupted", state: "running", createdAt: new Date(f.deps.clock()).toISOString(), finishedAt: null, error: null, destination: join(f.policy.directory!, "absent"), scheduled: false, manifestHash: null });
    envelope.sha256 = recordHash(envelope.payload); writeFileSync(path, JSON.stringify(envelope), { mode: 0o600 });
    const restarted = new BackupOperations(f.policy, f.deps);
    try { expect(restarted.create(INSTALLATION, "interrupted").state).toBe("interrupted"); expect(restarted.overview().copies).toHaveLength(0); }
    finally { await restarted.close(); }
  });
  it("surfaces backup failures while leaving the controller store usable", async () => {
    const f = fixture({ maxBytes: 1024 ** 2 });
    f.deps.source.backup = async () => { throw new Error("fixture ENOSPC"); };
    f.operations.create(INSTALLATION, "fails"); await f.operations.drain();
    expect(f.operations.status({ requester: INSTALLATION, key: "fails" })).toMatchObject({ state: "failed", error: "backup_failed" });
    expect(f.operations.overview().copies).toHaveLength(0);
    expect(f.store.listProjects()).toEqual([]);
  });
  it("refuses publication after its cooperative execution deadline", async () => {
    const f = fixture({ timeoutSeconds: 1 });
    const copy = f.store.backup.bind(f.store);
    f.deps.source.backup = async destination => { await copy(destination); f.advance(1001); };
    f.operations.create(INSTALLATION, "expired"); await f.operations.drain();
    expect(f.operations.status({ requester: INSTALLATION, key: "expired" }).state).toBe("failed");
    expect(f.operations.overview().copies).toHaveLength(0);
    expect(f.store.listProjects()).toEqual([]);
  });
  it("bounds retired service history without losing the durable replay watermark", async () => {
    const f = fixture({ intervalSeconds: 60 }); await f.operations.close();
    const path = join(f.operations.recordDirectory, "ledger.json"), envelope = JSON.parse(readFileSync(path, "utf8"));
    envelope.payload.scheduledThrough = 1024;
    envelope.payload.operations = Array.from({ length: 1024 }, (_, index) => ({ operationId: crypto.randomUUID(), backupId: `backup-${crypto.randomUUID()}`, actorId: "scheduler", key: `service:${index + 1}`, state: "failed", createdAt: new Date(f.deps.clock()).toISOString(), finishedAt: new Date(f.deps.clock()).toISOString(), error: "backup_failed", destination: join(f.policy.directory!, `absent-${index}`), scheduled: true, manifestHash: null }));
    envelope.sha256 = recordHash(envelope.payload); writeFileSync(path, JSON.stringify(envelope), { mode: 0o600 });
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      expect(restarted.create("scheduler", "service:1").state).toBe("failed");
      restarted.create(INSTALLATION, "manual-after-history"); await restarted.drain();
      expect(JSON.parse(readFileSync(path, "utf8")).payload.operations).toHaveLength(51);
      expect(() => restarted.create("scheduler", "service:1")).toThrow("backup_invalid");
    } finally { await restarted.close(); }
    const again = new BackupOperations(f.policy, f.deps);
    try { expect(() => again.create("scheduler", "service:1")).toThrow("backup_invalid"); }
    finally { await again.close(); }
  });
  it("reports missed scheduled admission separately from retention", async () => {
    const f = fixture({ intervalSeconds: 60, queueLimit: 1 });
    f.operations.create(INSTALLATION, "occupies-slot"); f.advance(60_000); f.operations.tick();
    const expected = { error: "backup_limit", limit: { reason: "queue", current: 1, required: 1, maximum: 1 }, retention: "idle" };
    expect(f.operations.overview().schedule).toMatchObject(expected);
    await f.operations.drain(); await f.operations.close();
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      expect(restarted.overview().schedule).toMatchObject(expected);
      f.advance(60_000); restarted.tick(); await restarted.drain();
      expect(restarted.overview().schedule.error).toBeNull();
      expect(restarted.overview().schedule).not.toHaveProperty("limit");
      expect(restarted.overview().schedule.lastOperation?.state).toBe("succeeded");
    } finally { await restarted.close(); }
  });
  it("blocks new admission during maintenance and drains accepted backup material", async () => {
    const f = fixture(); f.operations.create(INSTALLATION, "accepted"); f.maintain();
    expect(() => f.operations.create(INSTALLATION, "new")).toThrow("backup_busy");
    await f.operations.close(); expect(f.operations.status({ requester: INSTALLATION, key: "accepted" }).state).toBe("succeeded");
  });
  it("preserves the service deadline during an offline explicit backup and reconciles its published receipt", async () => {
    const f = fixture({ intervalSeconds: 60 });
    const next = f.operations.overview().schedule.nextAt; await f.operations.close();
    const offlinePolicy = { ...f.policy, directory: undefined, intervalSeconds: null, uiActions: [] };
    const offline = new BackupOperations(offlinePolicy, { ...f.deps, manageSchedule: false });
    const destination = join(f.root, "explicit-copy");
    const operation = offline.create(OPERATOR, "offline", destination); await offline.drain(); await offline.close();
    const path = join(offline.recordDirectory, "ledger.json"), envelope = JSON.parse(readFileSync(path, "utf8"));
    expect(new Date(envelope.payload.nextAt).toISOString()).toBe(next);
    const row = envelope.payload.operations.find((item: { operationId: string }) => item.operationId === operation.operationId);
    row.state = "running"; row.finishedAt = null; row.manifestHash = null;
    envelope.sha256 = recordHash(envelope.payload); writeFileSync(path, JSON.stringify(envelope), { mode: 0o600 });
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      expect(restarted.status({ requester: OPERATOR, key: "offline" }).state).toBe("succeeded");
      expect(restarted.overview().schedule.nextAt).toBe(next);
    } finally { await restarted.close(); }
  });
});

const ledgerPath = (f: ReturnType<typeof fixture>) => join(f.operations.recordDirectory, "ledger.json");
const copiesIn = (f: ReturnType<typeof fixture>) => existsSync(f.policy.directory!) ? readdirSync(f.policy.directory!) : [];
/** Holds the executor, so an accepted copy stays queued until `release`. */
function blocked(f: ReturnType<typeof fixture>) {
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  f.operations.enqueueExport("gate", 1, () => gate, () => release());
  return async () => { release(); await f.operations.drain(); };
}

/** Declares another schema in the manifest of a copy; its database stays as it is. */
function declareSchema(f: ReturnType<typeof fixture>, backupId: string, schemaVersion: number) {
  const path = join(f.policy.directory!, backupId, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.database.schemaVersion = schemaVersion; writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 });
}

describe("copies at an intermediate schema", () => {
  const INTERMEDIATE = [50, 57, SUPPORTED_SCHEMA_VERSION - 1], RELEASED = [28, 49, SUPPORTED_SCHEMA_VERSION];
  const createdAt = "2026-10-01T00:00:00.000Z";
  /** A catalogue of manifests alone: a listing that opened a database would find none. */
  function catalogue() {
    const root = mkdtempSync(join(tmpdir(), "backup-catalog-")), copies = join(root, "copies");
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(copies, { mode: 0o700 });
    const add = (kind: string, manifest: unknown) => {
      const id = `${kind}-${crypto.randomUUID()}`; mkdirSync(join(copies, id), { mode: 0o700 });
      writeFileSync(join(copies, id, "manifest.json"), typeof manifest === "string" ? manifest : JSON.stringify(manifest), { mode: 0o600 });
      return id;
    };
    const manifest = (schemaVersion: number) => {
      const sha256 = "b".repeat(64);
      return { formatVersion: 1, applicationVersion: "fixture", createdAt, database: { file: "state.sqlite3", size: 4096, sha256: "a".repeat(64), schemaVersion }, attachments: [{ file: `bb/${sha256}`, size: 100, sha256 }] };
    };
    return { catalog: new BackupCatalog(copies, root), add, manifest };
  }
  it("are listed as unsupported, failed and protected with their known size and date", () => {
    const { catalog, add, manifest } = catalogue();
    for (const kind of ["backup", "pre-upgrade-v49"]) for (const schema of INTERMEDIATE) {
      const id = add(kind, manifest(schema));
      expect(catalog.list().find(copy => copy.id === id), `${kind} at ${schema}`).toEqual({ id, createdAt, sizeBytes: 4196, compatibility: "unsupported", verification: "failed", protected: true });
      // The manifest itself stays readable; only the policy of the catalogue refuses the copy.
      expect(catalog.manifest(id).database.schemaVersion).toBe(schema);
    }
  });
  it("leave released and current schemas supported and maintenance copies protected", () => {
    const { catalog, add, manifest } = catalogue();
    for (const kind of ["backup", "pre-upgrade-v49"]) for (const schema of RELEASED) {
      const id = add(kind, manifest(schema));
      expect(catalog.list().find(copy => copy.id === id), `${kind} at ${schema}`).toEqual({ id, createdAt, sizeBytes: 4196, compatibility: "supported", verification: "unverified", protected: kind !== "backup" });
    }
  });
  it("differ from a manifest that cannot be read, which reveals neither size nor date", () => {
    const { catalog, add, manifest } = catalogue();
    for (const unreadable of [manifest(SUPPORTED_SCHEMA_VERSION + 1), { ...manifest(57), unknown: "private" }, "corrupt"]) {
      const id = add("backup", unreadable);
      expect(catalog.list().find(copy => copy.id === id)).toEqual({ id, createdAt: null, sizeBytes: null, compatibility: "unsupported", verification: "failed", protected: true });
    }
  });
  it.each([...INTERMEDIATE.map(schema => [schema, false] as const), ...RELEASED.map(schema => [schema, true] as const)])("are not verified by the matching record of an earlier scheduled success: schema %i, supported %s", async (schema, supported) => {
    const f = fixture({ intervalSeconds: 60 });
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    const { backupId } = f.operations.overview().schedule.lastOperation!;
    // A newer scheduled copy, so the first one is not protected as the latest.
    f.advance(60_000); f.operations.tick(); await f.operations.drain(); await f.operations.close();
    const listed = f.operations.overview().copies.find(copy => copy.id === backupId)!;
    expect(listed).toMatchObject({ compatibility: "supported", verification: "verified", protected: false });
    declareSchema(f, backupId, schema);
    const path = ledgerPath(f), { payload } = JSON.parse(readFileSync(path, "utf8"));
    const record = payload.operations.find((operation: { backupId: string }) => operation.backupId === backupId);
    record.manifestHash = recordHash(f.operations.catalog.manifest(backupId)); writeRecord(path, payload);
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      const overview = restarted.overview();
      expect(overview.operations.find(operation => operation.backupId === backupId)?.state).toBe("succeeded");
      expect(overview.copies.find(copy => copy.id === backupId)).toEqual(supported ? listed : { ...listed, compatibility: "unsupported", verification: "failed", protected: true });
      expect(overview.copies.filter(copy => copy.id !== backupId)).toEqual([expect.objectContaining({ compatibility: "supported", verification: "verified", protected: true })]);
    } finally { await restarted.close(); }
  });
  it("still count toward the catalogue budget of the next copy", async () => {
    const f = fixture(), { backupId } = f.operations.create(INSTALLATION, "intermediate"); await f.operations.drain();
    const size = f.operations.overview().copies[0]!.sizeBytes!; declareSchema(f, backupId, 57);
    expect(f.operations.overview().copies).toEqual([expect.objectContaining({ id: backupId, sizeBytes: size, compatibility: "unsupported" })]);
    const required = f.policy.maxBytes - size + 1; vi.spyOn(f.deps, "estimateBytes").mockReturnValue(required);
    f.operations.create(INSTALLATION, "next"); await f.operations.drain();
    expect(f.operations.status({ requester: INSTALLATION, key: "next" })).toMatchObject({ state: "failed", error: "backup_limit", limit: { reason: "catalog_bytes", current: size, required, maximum: f.policy.maxBytes } });
    expect(copiesIn(f)).toEqual([backupId]);
  });
});

describe("the stored principal of an accepted copy", () => {
  it.each([["token", INSTALLATION], ["open", INSTALLATION], ["token", OPERATOR], ["better-auth", OPERATOR], ["better-auth", account("alice")]] as const)("in %s mode is decided on again and recorded by its name alone: %o", async (mode, owner) => {
    const f = fixture(); f.setMode(mode); createAdminAccount(f.store, "alice");
    const release = blocked(f), accepted = f.operations.create(owner, "copy");
    expect(accepted.state).toBe("queued");
    await release();
    expect(f.operations.status({ requester: owner, key: "copy" })).toMatchObject({ operationId: accepted.operationId, state: "succeeded" });
    expect(copiesIn(f)).toEqual([accepted.backupId]);
    expect(JSON.parse(readFileSync(ledgerPath(f), "utf8")).payload.operations[0].actorId).toBe(ownerKey(owner));
  });
  const lost: Record<string, { owner: BackupOwner; from: string; lose: (f: ReturnType<typeof fixture>) => void }> = {
    "the account lost backups:manage": { owner: account("alice"), from: "better-auth", lose: f => changeAdmin(f.store, "alice", false) },
    "the account was disabled": { owner: account("alice"), from: "better-auth", lose: f => { disableAccount(f.store, "alice"); } },
    "the installation left for the account mode": { owner: INSTALLATION, from: "token", lose: f => f.setMode("better-auth") },
    "the mode became unknown": { owner: OPERATOR, from: "token", lose: f => f.setMode("legacy") },
  };
  it.each(Object.keys(lost))("makes no copy when, after acceptance, %s", async name => {
    const f = fixture(), { owner, from, lose } = lost[name]!; f.setMode(from);
    createAdminAccount(f.store, "alice"); createAdminAccount(f.store, "bob");
    const backup = vi.spyOn(f.store, "backup"), estimate = vi.spyOn(f.deps, "estimateBytes");
    const release = blocked(f); f.operations.create(owner, "copy"); lose(f); await release();
    expect(f.operations.status({ requester: owner, key: "copy" })).toMatchObject({ state: "failed", error: "backup_failed" });
    expect(estimate).not.toHaveBeenCalled(); expect(backup).not.toHaveBeenCalled(); expect(copiesIn(f)).toEqual([]);
    // The failed request is not retried under its key, and the executor serves the next one.
    expect(f.operations.create(owner, "copy").state).toBe("failed");
    f.setMode("better-auth"); f.operations.create(account("bob"), "next"); await f.operations.drain();
    expect(f.operations.status({ requester: account("bob"), key: "next" }).state).toBe("succeeded");
  });
  it.each(Object.keys(lost))("starts no copy when, after the estimate, %s", async name => {
    const f = fixture(), { owner, from, lose } = lost[name]!; f.setMode(from);
    createAdminAccount(f.store, "alice"); createAdminAccount(f.store, "bob");
    const backup = vi.spyOn(f.store, "backup"), estimate = f.deps.estimateBytes;
    vi.spyOn(f.deps, "estimateBytes").mockImplementationOnce(() => { const bytes = estimate(); queueMicrotask(() => lose(f)); return bytes; });
    f.operations.create(owner, "copy"); await f.operations.drain();
    expect(f.deps.estimateBytes).toHaveBeenCalledOnce(); expect(backup).not.toHaveBeenCalled(); expect(copiesIn(f)).toEqual([]);
    expect(f.operations.status({ requester: owner, key: "copy" })).toMatchObject({ state: "failed", error: "backup_failed" });
  });
  it("makes no copy for an account that never held the permission", async () => {
    const f = fixture(); f.setMode("better-auth"); createHumanAccount(f.store, "carol");
    for (const id of ["carol", "nobody"]) { f.operations.create(account(id), "copy"); await f.operations.drain(); expect(f.operations.status({ requester: account(id), key: "copy" }).state).toBe("failed"); }
    expect(copiesIn(f)).toEqual([]);
  });
  it("runs the service schedule in every mode: it is startup policy, not a principal", async () => {
    const f = fixture({ intervalSeconds: 60 }); f.setMode("better-auth");
    f.advance(60_000); f.operations.tick(); await f.operations.drain();
    expect(f.operations.overview().schedule.lastOperation?.state).toBe("succeeded");
  });

  it("knows full authority under each of its names, and an account under exactly one", () => {
    const full = ["installation", "operator", "local-admin", "installation:11111111-1111-4111-8111-111111111111", "installation:open", "local-uid:1000", "local-uid:unknown"];
    for (const name of full) { expect(ownsRecord(INSTALLATION, name), name).toBe(true); expect(ownsRecord(OPERATOR, name), name).toBe(true); expect(ownsRecord(account("alice"), name), name).toBe(false); }
    for (const name of ["account:alice", "account:installation", "account:local-admin", "scheduler", "installation:", "local-uid:", "xinstallation", "installations", "operator:x", "local-admin:x", "", " installation"]) {
      expect(ownsRecord(INSTALLATION, name), name).toBe(false); expect(ownsRecord(OPERATOR, name), name).toBe(false);
    }
    expect(ownsRecord(account("alice"), "account:alice")).toBe(true);
    for (const name of ["account:alice2", "account:alic", "account:", "alice", "account:account:alice", "ACCOUNT:alice", "account:alice "]) expect(ownsRecord(account("alice"), name), name).toBe(false);
    // An account whose ID looks like a full-authority name stays an account.
    for (const id of ["installation", "operator", "local-admin", "installation:x", "local-uid:0"]) {
      expect(ownsRecord(account(id), id), id).toBe(false); expect(ownsRecord(account(id), `account:${id}`), id).toBe(true); expect(ownsRecord(INSTALLATION, ownerKey(account(id))), id).toBe(false);
    }
  });
  it("separates the same key of different principals and finds only one's own by key", async () => {
    const f = fixture({ queueLimit: 8 }); f.setMode("better-auth"); createAdminAccount(f.store, "alice"); createAdminAccount(f.store, "alice2");
    const mine = f.operations.create(account("alice"), "same"), other = f.operations.create(account("alice2"), "same"), local = f.operations.create(OPERATOR, "same");
    expect(new Set([mine, other, local].map(value => value.operationId)).size).toBe(3);
    expect(f.operations.status({ requester: account("alice"), key: "same" }).operationId).toBe(mine.operationId);
    expect(f.operations.status({ requester: account("alice2"), key: "same" }).operationId).toBe(other.operationId);
    expect(f.operations.status({ requester: INSTALLATION, key: "same" }).operationId).toBe(local.operationId);
    expect(() => f.operations.status({ requester: account("bob"), key: "same" })).toThrow("backup_missing");
    // The scheduler's keys belong to nobody else.
    expect(() => f.operations.status({ requester: OPERATOR, key: "service:1" })).toThrow("backup_missing");
    await f.operations.drain();
  });
});

describe("the commit point of a copy", () => {
  it("comes once, after every check and before the first durable write, also for a known request", async () => {
    const f = fixture(), path = ledgerPath(f), before = readFileSync(path);
    const commit = vi.fn(() => { expect(readFileSync(path)).toEqual(before); });
    const accepted = f.operations.create(INSTALLATION, "copy", undefined, commit);
    expect(commit).toHaveBeenCalledOnce(); expect(readFileSync(path)).not.toEqual(before);
    await f.operations.drain();
    const replay = vi.fn(); expect(f.operations.create(INSTALLATION, "copy", undefined, replay).operationId).toBe(accepted.operationId);
    expect(replay).toHaveBeenCalledOnce();
  });
  it("writes and queues nothing when it refuses", async () => {
    const f = fixture(), path = ledgerPath(f), before = readFileSync(path);
    expect(() => f.operations.create(INSTALLATION, "copy", undefined, () => { throw new Error("refused"); })).toThrow("refused");
    await f.operations.drain();
    expect(readFileSync(path)).toEqual(before); expect(copiesIn(f)).toEqual([]); expect(f.operations.overview().operations).toEqual([]);
    expect(f.operations.create(INSTALLATION, "copy").state).toBe("queued"); await f.operations.drain();
  });
  it("is never reached by a request that is refused", async () => {
    const f = fixture({ queueLimit: 1 }), commit = vi.fn(), release = blocked(f);
    expect(() => f.operations.create(INSTALLATION, "full", undefined, commit)).toThrow("backup_limit");
    await release(); f.operations.create(INSTALLATION, "copy", join(f.root, "a")); await f.operations.drain();
    expect(() => f.operations.create(INSTALLATION, "copy", join(f.root, "b"), commit)).toThrow("backup_invalid");
    f.maintain(); expect(() => f.operations.create(INSTALLATION, "late", undefined, commit)).toThrow("backup_busy");
    expect(commit).not.toHaveBeenCalled();
  });
});

describe("ledgers of released versions", () => {
  const at = "2026-09-30T00:00:00.000Z", id = () => crypto.randomUUID();
  /** The exact fields each release wrote (17caaf97, c5c4eee2 and v0.2.0); 0.2.0 added the two limits. */
  const operation = (patch: Record<string, unknown>) => ({ operationId: id(), backupId: `backup-${id()}`, actorId: "local-admin", key: "k", state: "failed", createdAt: at, finishedAt: at, error: "backup_failed", destination: "/absent/copy", scheduled: false, manifestHash: null, remoteRequired: false, ...patch });
  const limit = { reason: "queue", current: 4, required: 1, maximum: 4 };
  it.each(["0.1.0", "0.1.1", "0.2.0"])("reads the requests of %s under the principal of today", async version => {
    const f = fixture(); await f.operations.close();
    const operations = [operation({ actorId: `installation:${id()}`, key: "from-http" }), operation({ key: "from-socket", ...(version === "0.2.0" ? { error: "backup_limit", limit } : {}) }), operation({ actorId: "scheduler", key: "service:1", scheduled: true }),
      operation({ actorId: `installation:${id()}`, key: "cut-off", state: "running", finishedAt: null, error: null }), operation({ key: "twice", operationId: "11111111-1111-4111-8111-111111111111" }), operation({ actorId: `installation:${id()}`, key: "twice", operationId: "22222222-2222-4222-8222-222222222222" })];
    writeRecord(ledgerPath(f), { format: 1, nextAt: null, intervalSeconds: null, scheduledThrough: 1, scheduleError: null, ...(version === "0.2.0" ? { scheduleLimit: limit } : {}), retention: "idle", operations });
    const restarted = new BackupOperations(f.policy, f.deps);
    try {
      for (const requester of [INSTALLATION, OPERATOR]) {
        expect(restarted.status({ requester, key: "from-http" })).toMatchObject({ operationId: operations[0]!.operationId, state: "failed" });
        expect(restarted.status({ requester, key: "from-socket" }).operationId).toBe(operations[1]!.operationId);
        expect(restarted.status({ requester, key: "cut-off" })).toMatchObject({ state: "interrupted", error: "backup_interrupted" });
        // The newest of two callers that were separate then.
        expect(restarted.status({ requester, key: "twice" }).operationId).toBe("22222222-2222-4222-8222-222222222222");
      }
      expect(() => restarted.status({ requester: account("alice"), key: "from-http" })).toThrow("backup_missing");
      expect(restarted.status({ operationId: operations[2]!.operationId }).state).toBe("failed");
      expect(restarted.create(INSTALLATION, "from-socket").operationId).toBe(operations[1]!.operationId);
    } finally { await restarted.close(); }
  });
  it("refuses a damaged, truncated, linked, shared or swapped ledger and leaves its bytes", async () => {
    const f = fixture(); f.operations.create(INSTALLATION, "copy"); await f.operations.drain(); await f.operations.close();
    const path = ledgerPath(f), good = readFileSync(path), database = readFileSync(f.deps.databasePath), other = join(f.root, "other.json");
    const damage: Record<string, () => void> = {
      checksum: () => writeFileSync(path, good.toString().replace('"succeeded"', '"failed"')),
      truncated: () => writeFileSync(path, good.subarray(0, good.length - 20)),
      empty: () => writeFileSync(path, ""),
      symlink: () => { writeFileSync(other, good, { mode: 0o600 }); rmSync(path); symlinkSync(other, path); },
      dangling: () => { rmSync(path); symlinkSync(join(f.root, "missing"), path); },
      hardlink: () => linkSync(path, other),
      shared: () => chmodSync(path, 0o644),
      swapped: () => writeRecord(path, { format: 1, state: "requested" }),
    };
    for (const [name, apply] of Object.entries(damage)) {
      apply();
      expect(() => new BackupOperations(f.policy, f.deps), name).toThrow();
      expect(readFileSync(f.deps.databasePath), name).toEqual(database);
      rmSync(path, { force: true }); rmSync(other, { force: true }); writeFileSync(path, good, { mode: 0o600 });
    }
    const restarted = new BackupOperations(f.policy, f.deps); expect(restarted.status({ requester: INSTALLATION, key: "copy" }).state).toBe("succeeded"); await restarted.close();
  });
});
