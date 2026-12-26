// test-tier: heavy (child processes, durable SQLite restores)
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "./unmanaged-sqlite-fixture";
import { resumeFixtureSecurity } from "./infrastructure/sqlite/fixtures/protected-security";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "./controller-backup";
import { acquireDatabaseOwnership, SqliteStateStore, SUPPORTED_SCHEMA_VERSION } from "./infrastructure/sqlite";
import { IdentityService } from "./modules/identity";
import { KnowledgeAttachmentService } from "./modules/knowledge/legacy-attachment-fixture";
import { LegacyKnowledgeContentService } from "./modules/knowledge/legacy-content-fixture";
import { BACKUP_LIMITS, hashFile } from "./infrastructure/sqlite";
import { getOwnedRestoreStatus, prepareOwnedRestore, recoverOwnedRestore, restoreRoot } from "./infrastructure/sqlite";
import { executeControllerRestoreRequest, findControllerRestoreRequest, interruptUnpreparedRestoreRequests, requestControllerRestore } from "./restore-requests";
import { createFencedDatabase, openStoreAt } from "./infrastructure/sqlite/fixtures/released-schema";
import { legacyOwnerActor, legacyOwnerAuthority, seedLegacyOwner, seedLegacyOwnerKnowledge, TRUSTED_INSTALLATION, type LegacyOwnerSession } from "./infrastructure/sqlite/fixtures/legacy-identity";

vi.mock("node:fs", async importOriginal => ({ ...await importOriginal<typeof import("node:fs")>() }));
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })); });
const actor = { actorId: "operator", backupId: "catalog-one", idempotencyKey: "confirmed-one" };
const recordedRequest = (database: string) => findControllerRestoreRequest(database, request => request.actor.actorId === actor.actorId && request.actor.idempotencyKey === actor.idempotencyKey)!;
const bytes = Buffer.from("new attachment bytes"), sha = createHash("sha256").update(bytes).digest("hex");
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), ".restore-crash-")); roots.push(root);
  const source = join(root, "source.sqlite3"), database = join(root, "state.sqlite3"), attachments = join(root, "attachments"), backup = join(root, "backup");
  // Historical input: the source is at 56, the last schema with owners, and its owner session writes its Knowledge. No
  // product writer creates owners since D3-1a, so the owner, its session and its grant are the test-only legacy seed, and
  // the services act as that session through the seed's stand-in for the retired owner-session check. Restored, resumed
  // and upgraded, the owner becomes a human account and its session authenticates nothing.
  createFencedDatabase(source, 56);
  const store = openStoreAt(source, 56);
  let owner!: LegacyOwnerSession;
  try {
    owner = seedLegacyOwner(ownedFixtureDatabase(store));
    const actor = legacyOwnerActor(owner), identity = legacyOwnerAuthority(new IdentityService(store, undefined, undefined, undefined, TRUSTED_INSTALLATION), owner);
    const project = seedLegacyOwnerKnowledge(store, owner.principalId, { name: "New knowledge", permissions: ["knowledge:read", "knowledge:write", "attachments:write"] });
    const task = new LegacyKnowledgeContentService(store, identity).createTask(project.id, { title: "New task", description: "body", priority: "later" }, { idempotencyKey: "task" }, actor).value;
    new KnowledgeAttachmentService(store, identity, join(root, "source-attachments")).upload(project.id, "task", task.id, { filename: "proof.txt", mediaType: "text/plain", data: bytes, idempotencyKey: "attachment" }, actor);
    store.addProject({ name: "New runtime", repositoryPath: root, port: 4567, executable: "pnpm", args: ["dev"] });
    await createControllerBackup(store, backup, { applicationVersion: "test", attachmentDirectory: join(root, "source-attachments") });
  } finally { store.close(); }
  const old = new SqliteStateStore(database); old.addProject({ name: "Old runtime", repositoryPath: root, port: 4568, executable: "pnpm", args: ["dev"] }); old.close();
  mkdirSync(attachments, { mode: 0o700 }); writeFileSync(join(attachments, "retained-orphan"), "old bytes", { mode: 0o600 });
  for (const suffix of ["-wal", "-shm", "-journal", ".initializing"]) writeFileSync(`${database}${suffix}`, `old${suffix}`, { mode: 0o600 });
  return { root, database, attachments, backup, owner, before: readFileSync(database) };
}
async function kill(f: Awaited<ReturnType<typeof fixture>>, point: string, mode = "restore") {
  const child = fork(fileURLToPath(new URL("./infrastructure/sqlite/fixtures/restore-crash-worker.ts", import.meta.url)), [f.root, point, mode], { execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "pipe", "ipc"] });
  let stderr = ""; child.stderr?.on("data", data => { stderr += data.toString(); });
  const abort = new AbortController(), timeout = setTimeout(() => abort.abort(), 10_000);
  try {
    const message = once(child, "message", { signal: abort.signal });
    const early = once(child, "exit").then(() => { throw new Error(`Restore fixture exited early: ${stderr}`); });
    expect((await Promise.race([message, early]))[0]).toEqual({ point });
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) { const ended = once(child, "exit"); child.kill("SIGKILL"); expect((await ended)[1]).toBe("SIGKILL"); }
  }
}
async function assertNew(f: Awaited<ReturnType<typeof fixture>>) {
  await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: f.attachments });
  const store = new SqliteStateStore(f.database);
  try {
    expect(store.listProjects().map(project => project.name)).toEqual(["New runtime"]);
    // The restored owner is the same account, converted, and its historical session is refused.
    expect(store.getPrincipal(f.owner.principalId)).toMatchObject({ id: f.owner.principalId, kind: "human" });
    expect(() => new IdentityService(store).authenticateBearer(f.owner.token)).toThrow();
  }
  finally { store.close(); }
  expect(readFileSync(join(f.attachments, sha.slice(0, 2), sha))).toEqual(bytes);
  expect(existsSync(join(f.attachments, "retained-orphan"))).toBe(false);
  const previous = join(restoreRoot(f.database), "previous");
  expect(readFileSync(join(previous, "0"))).toEqual(f.before);
  for (let i = 1; i <= 4; i++) expect(readFileSync(join(previous, String(i)), "utf8")).toMatch(/^old/);
  expect(readFileSync(join(previous, "5", "retained-orphan"), "utf8")).toBe("old bytes");
  const ownership = acquireDatabaseOwnership(f.database);
  try { expect(getOwnedRestoreStatus(ownership.path)?.state).toBe("verified"); recoverOwnedRestore(ownership.path); recoverOwnedRestore(ownership.path); }
  finally { ownership.lock.release(); }
  expect(existsSync(`${f.database}.owner.lock`)).toBe(false);
}
function changeManifest(f: Awaited<ReturnType<typeof fixture>>, change: (manifest: { database: { size: number | string; sha256: string; schemaVersion: number }; attachments: Array<{ file: string; size: number; sha256: string }>; command?: string; applicationVersion: string }) => void) {
  const path = join(f.backup, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8")); change(manifest); writeFileSync(path, JSON.stringify(manifest), { mode: 0o600 });
}

describe("recoverable multi-file restore", { timeout: 20_000 }, () => {
  for (let step = 0; step < 8; step++) {
    it.each(["before", "after"])(`SIGKILL %s replacement ${step} recovers once and repeatedly`, async timing => {
      const f = await fixture(); await kill(f, `${timing}-${step}`); await assertNew(f);
    }, 20_000);
  }
  it.each(["published", "verified"])("recovers at durable protocol boundary %s", async point => { const f = await fixture(); await kill(f, point); await assertNew(f); }, 20_000);
  it("keeps active old data after interruption before publishing prepared intent", async () => {
    const f = await fixture(); await kill(f, "prepared");
    expect(readFileSync(f.database)).toEqual(f.before); expect(existsSync(restoreRoot(f.database))).toBe(false);
    restoreControllerBackup(f.backup, f.database, f.attachments); await assertNew(f);
  }, 20_000);
  it("recovers again when recovery itself is killed between rename and journal result", async () => {
    const f = await fixture(); await kill(f, "after-0"); await kill(f, "after-6", "recovery"); await assertNew(f);
  }, 30_000);
  it("does not apply an already verified backup over subsequent application writes", async () => {
    const f = await fixture(); restoreControllerBackup(f.backup, f.database, f.attachments); await assertNew(f);
    await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: f.attachments });
  const store = new SqliteStateStore(f.database); store.addProject({ name: "After restore", repositoryPath: join(f.root, "another"), port: 4569, executable: "pnpm", args: ["dev"] }); store.close();
    const reopened = new SqliteStateStore(f.database); expect(reopened.listProjects()).toHaveLength(2); reopened.close();
  });
  it("requires verified-marker directory synchronization again before reopening after its fsync failure", async () => {
    const f = await fixture(), root = restoreRoot(f.database), original = fs.fsyncSync;
    const policy = { authorize: () => {}, resolveBackup: () => f.backup };
    await requestControllerRestore(f.database, actor.actorId, { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" }, policy);
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === root && existsSync(join(root, "journal.json")) && JSON.parse(readFileSync(join(root, "journal.json"), "utf8")).payload.state === "verified") throw Object.assign(new Error("commit marker sync refused"), { code: "EIO" });
      return original(fd);
    });
    expect(() => executeControllerRestoreRequest(f.database, f.attachments, actor, policy)).toThrow(/commit marker sync refused/);
    expect(recordedRequest(f.database).state).toBe("requested");
    const installed = readFileSync(f.database);
    expect(() => new SqliteStateStore(f.database)).toThrow(/commit marker sync refused/);
    expect(readFileSync(f.database)).toEqual(installed); expect(existsSync(`${f.database}.owner.lock`)).toBe(false);
    vi.restoreAllMocks(); executeControllerRestoreRequest(f.database, f.attachments, actor, policy); await assertNew(f);
    expect(recordedRequest(f.database).state).toBe("verified");
  }, 20_000);
  it("restores an initially absent target, including a crash after new database rename", async () => {
    const f = await fixture(); rmSync(f.database); for (const suffix of ["-wal", "-shm", "-journal", ".initializing"]) rmSync(`${f.database}${suffix}`); rmSync(f.attachments, { recursive: true });
    await kill(f, "after-6"); await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: f.attachments }); const store = new SqliteStateStore(f.database); expect(store.listProjects()[0]?.name).toBe("New runtime"); store.close(); expect(readFileSync(join(f.attachments, sha.slice(0, 2), sha))).toEqual(bytes);
  }, 20_000);
  it.each(["invalid-json", "checksum", "missing-file", "conflicting-file"])("refuses %s without losing recovery material", async damage => {
    const f = await fixture(); await kill(f, "after-0"); const root = restoreRoot(f.database), journal = join(root, "journal.json");
    if (damage === "invalid-json") writeFileSync(journal, "{");
    if (damage === "checksum") { const record = JSON.parse(readFileSync(journal, "utf8")); record.payload.completed = 8; writeFileSync(journal, JSON.stringify(record)); }
    if (damage === "missing-file") rmSync(join(root, "new", "state.sqlite3"));
    if (damage === "conflicting-file") writeFileSync(f.database, "unexpected", { mode: 0o600 });
    expect(() => new SqliteStateStore(f.database)).toThrow(/recovery stopped/);
    expect(readFileSync(join(root, "previous", "0"))).toEqual(f.before); expect(existsSync(root)).toBe(true); expect(existsSync(`${f.database}.owner.lock`)).toBe(false);
  }, 20_000);
  it.each(["ENOSPC", "EACCES", "EIO"])("retains intent after %s during replacement and resumes after the cause is removed", async code => {
    const f = await fixture(), rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { if (String(from) === `${f.database}-shm`) throw Object.assign(new Error(code), { code }); rename(from, to); });
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(code);
    expect(existsSync(join(restoreRoot(f.database), "previous", "0"))).toBe(true); vi.restoreAllMocks(); await assertNew(f);
  });
  it("retains durable intent on a directory fsync error after rename", async () => {
    const f = await fixture(), sync = fs.fsyncSync; let fired = false;
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (!fired && existsSync(join(restoreRoot(f.database), "previous", "0")) && fs.fstatSync(fd).isDirectory()) { fired = true; throw Object.assign(new Error("EIO"), { code: "EIO" }); } sync(fd);
    });
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow("EIO"); vi.restoreAllMocks(); await assertNew(f);
  });
});

describe("strict restore validation before replacement", { timeout: 20_000 }, () => {
  it.each(["path", "duplicate", "type", "unknown", "version", "size", "hash", "incomplete"])("rejects manifest %s and preserves old bytes", async invalid => {
    const f = await fixture(); changeManifest(f, manifest => {
      if (invalid === "path") manifest.attachments[0].file = `ab/../${sha.slice(0, 2)}/${sha}`;
      if (invalid === "duplicate") manifest.attachments.push(manifest.attachments[0]);
      if (invalid === "type") manifest.database.size = String(manifest.database.size);
      if (invalid === "unknown") manifest.command = "unexpected";
      if (invalid === "version") manifest.database.schemaVersion = SUPPORTED_SCHEMA_VERSION + 1;
      if (invalid === "size") manifest.database.size = BACKUP_LIMITS.fileBytes + 1;
      if (invalid === "hash") manifest.database.sha256 = "0".repeat(64);
      if (invalid === "incomplete") manifest.attachments = [];
    });
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(); expect(readFileSync(f.database)).toEqual(f.before); expect(existsSync(restoreRoot(f.database))).toBe(false);
  });
  it.each(["database-link", "shard-link", "special-file", "sidecar", "missing-attachment"])("rejects %s in the backup tree", async invalid => {
    const f = await fixture(), file = join(f.backup, "attachments", sha.slice(0, 2), sha);
    if (invalid === "database-link") { rmSync(join(f.backup, "state.sqlite3")); symlinkSync(join(f.root, "source.sqlite3"), join(f.backup, "state.sqlite3")); }
    if (invalid === "shard-link") { const shard = dirname(file); rmSync(shard, { recursive: true }); symlinkSync(join(f.root, "source-attachments", sha.slice(0, 2)), shard); }
    if (invalid === "special-file") { rmSync(file); mkdirSync(file); }
    if (invalid === "sidecar") writeFileSync(join(f.backup, "state.sqlite3-wal"), "stale");
    if (invalid === "missing-attachment") rmSync(file);
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(); expect(readFileSync(f.database)).toEqual(f.before);
  });
  it.each(["foreign-key", "domain", "sqlite-corruption"])("rejects %s even with a matching manifest hash", async invalid => {
    const f = await fixture(), path = join(f.backup, "state.sqlite3");
    if (invalid === "sqlite-corruption") writeFileSync(path, "not sqlite", { mode: 0o600 });
    else { const db = unmanagedFixtureDatabase(path); db.pragma("foreign_keys=OFF");
      if (invalid === "foreign-key") db.exec("UPDATE knowledge_attachments SET project_id='missing'");
      else db.exec("UPDATE knowledge_attachments SET record_id='missing'"); db.close(); }
    changeManifest(f, manifest => { Object.assign(manifest.database, hashFile(path)); });
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(); expect(readFileSync(f.database)).toEqual(f.before);
  });
  it("rechecks staged bytes if source changes after initial validation", async () => {
    const f = await fixture(), open = fs.openSync; let changed = false;
    vi.spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
      if (!changed && String(path).includes(".restore-stage-") && String(path).endsWith("/new/state.sqlite3")) { changed = true; writeFileSync(join(f.backup, "state.sqlite3"), "changed"); }
      return open(path, flags, mode);
    });
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(/integrity|size changed/); expect(readFileSync(f.database)).toEqual(f.before);
  });
  it.each(["ENOSPC", "EACCES", "EIO"])("preserves active data after %s staging write refusal", async code => {
    const f = await fixture();
    vi.spyOn(fs, "writeSync").mockImplementation(() => { throw Object.assign(new Error(code), { code }); });
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(code); expect(readFileSync(f.database)).toEqual(f.before); expect(existsSync(restoreRoot(f.database))).toBe(false);
  });
  it("refuses real filesystem permission denial before replacement", async () => {
    const f = await fixture(), file = join(f.backup, "attachments", sha.slice(0, 2), sha); chmodSync(file, 0);
    try { expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(); expect(readFileSync(f.database)).toEqual(f.before); }
    finally { chmodSync(file, 0o600); }
  });
  it("refuses low disk capacity before creating the staging directory", async () => {
    const f = await fixture(), original = fs.statfsSync;
    vi.spyOn(fs, "statfsSync").mockImplementation(path => ({ ...original(path), bavail: 0 }));
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(/space/); expect(readFileSync(f.database)).toEqual(f.before); expect(existsSync(restoreRoot(f.database))).toBe(false);
  });
  it.each(["fresh", "interrupted"])("stops before replacement when a %s attachment parent cannot be synchronized, then retries", async mode => {
    const f = await fixture(), parent = join(f.root, "new-parent"), target = join(parent, "nested", "attachments"), original = fs.fsyncSync;
    if (mode === "interrupted") { mkdirSync(parent, { mode: 0o700 }); mkdirSync(dirname(target), { mode: 0o700 }); }
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (existsSync(parent) && fs.realpathSync(`/proc/self/fd/${fd}`) === (mode === "fresh" ? f.root : parent)) throw Object.assign(new Error("parent sync refused"), { code: "EIO" });
      return original(fd);
    });
    expect(() => restoreControllerBackup(f.backup, f.database, target)).toThrow(/parent sync refused/);
    expect(readFileSync(f.database)).toEqual(f.before); expect(existsSync(parent)).toBe(mode === "interrupted"); expect(existsSync(restoreRoot(f.database))).toBe(false);
    vi.restoreAllMocks(); restoreControllerBackup(f.backup, f.database, target);
    expect(readFileSync(join(target, sha.slice(0, 2), sha))).toEqual(bytes);
    // The restored attachments live at the retried target, which the pre-upgrade backup copies.
    await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: target }); const restored = new SqliteStateStore(f.database);
    try { expect(restored.listProjects().map(project => project.name)).toEqual(["New runtime"]); } finally { restored.close(); }
  });
  it("refuses actual different-device attachments before replacing data", async () => {
    const f = await fixture();
    const alternate = ["/dev/shm", "/tmp"].find(path => existsSync(path) && lstatSync(path).dev !== lstatSync(f.root).dev);
    if (!alternate) throw new Error("Cross-device fixture requires an existing alternate mount (/dev/shm or /tmp).");
    const elsewhere = mkdtempSync(join(alternate, "restore-other-device-")); roots.push(elsewhere);
    expect(lstatSync(elsewhere).dev).not.toBe(lstatSync(f.root).dev);
    expect(() => restoreControllerBackup(f.backup, f.database, join(elsewhere, "attachments"))).toThrow(/filesystem/); expect(readFileSync(f.database)).toEqual(f.before);
  });
  it("refuses an unsupported filesystem type and target path overlap", async () => {
    const f = await fixture(), original = fs.statfsSync;
    vi.spyOn(fs, "statfsSync").mockImplementation(path => ({ ...original(path), type: 0x6969 }));
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(/filesystem/); vi.restoreAllMocks();
    expect(() => restoreControllerBackup(f.backup, f.database, `${f.database}.restore`)).toThrow(/overlap/); expect(readFileSync(f.database)).toEqual(f.before);
  });
  it("refuses a private staging file whose permissions changed before recovery", async () => {
    const f = await fixture(), ownership = acquireDatabaseOwnership(f.database);
    try { prepareOwnedRestore(f.backup, ownership.path, f.attachments, actor); chmodSync(join(restoreRoot(f.database), "new", "state.sqlite3"), 0o644); expect(() => recoverOwnedRestore(ownership.path)).toThrow(/private/); expect(readFileSync(f.database)).toEqual(f.before); }
    finally { ownership.lock.release(); }
  });
});

describe("controlled restore request handoff", { timeout: 20_000 }, () => {
  it("reaffirms request publication durability before replay or execution after a directory fsync failure", async () => {
    const f = await fixture(), policy = { authorize: () => {}, resolveBackup: () => f.backup }, input = { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" };
    const directory = `${f.database}.restore-requests`, original = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (fs.realpathSync(`/proc/self/fd/${fd}`) === directory && fs.readdirSync(directory).some(name => name.endsWith(".json"))) throw Object.assign(new Error("request sync refused"), { code: "EIO" });
      return original(fd);
    });
    await expect(requestControllerRestore(f.database, actor.actorId, input, policy)).rejects.toThrow(/request sync refused/);
    const visible = recordedRequest(f.database);
    await expect(requestControllerRestore(f.database, actor.actorId, input, policy)).rejects.toThrow(/request sync refused/);
    expect(() => executeControllerRestoreRequest(f.database, f.attachments, actor, policy)).toThrow(/request sync refused/);
    expect(readFileSync(f.database)).toEqual(f.before); expect(existsSync(restoreRoot(f.database))).toBe(false);
    vi.restoreAllMocks(); expect((await requestControllerRestore(f.database, actor.actorId, input, policy)).operationId).toBe(visible.operationId);
    expect(executeControllerRestoreRequest(f.database, f.attachments, actor, policy)).toMatchObject({ operationId: visible.operationId, state: "verified" }); await assertNew(f);
  });
  it("admits without replacing an open database, requires lock handoff, persists status and deduplicates retries", async () => {
    const f = await fixture(); for (const suffix of ["-wal", "-shm", "-journal", ".initializing"]) rmSync(`${f.database}${suffix}`);
    const store = new SqliteStateStore(f.database), policy = { authorize: vi.fn(), resolveBackup: () => f.backup };
    const input = { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" };
    const accepted = await requestControllerRestore(f.database, actor.actorId, input, policy);
    expect(accepted.state).toBe("requested"); expect(store.listProjects()[0]?.name).toBe("Old runtime");
    expect(() => executeControllerRestoreRequest(f.database, f.attachments, actor, policy)).toThrow("already running"); store.close();
    expect(await requestControllerRestore(f.database, actor.actorId, input, policy)).toEqual(accepted);
    const result = executeControllerRestoreRequest(f.database, f.attachments, actor, policy); expect(result).toMatchObject({ operationId: accepted.operationId, state: "verified" });
    const before = readFileSync(f.database); expect(executeControllerRestoreRequest(f.database, f.attachments, actor, policy)).toEqual(result); expect(readFileSync(f.database)).toEqual(before);
    expect(JSON.stringify(result)).not.toContain(f.root);
  });
  it("rejects missing confirmation, client paths, denied operators and idempotency conflicts", async () => {
    const f = await fixture(), policy = { authorize: () => {}, resolveBackup: () => f.backup }, input = { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" };
    await expect(requestControllerRestore(f.database, actor.actorId, { ...input, confirmation: undefined }, policy)).rejects.toThrow();
    await expect(requestControllerRestore(f.database, actor.actorId, { ...input, source: f.backup }, policy)).rejects.toThrow();
    await expect(requestControllerRestore(f.database, actor.actorId, input, { ...policy, authorize: () => { throw new Error("denied"); } })).rejects.toThrow("denied");
    await requestControllerRestore(f.database, actor.actorId, input, policy);
    await expect(requestControllerRestore(f.database, actor.actorId, { ...input, backupId: "different" }, policy)).rejects.toThrow(/conflict/);
    expect(() => executeControllerRestoreRequest(f.database, f.attachments, actor, { ...policy, authorize: () => { throw new Error("revoked"); } })).toThrow("revoked"); expect(readFileSync(f.database)).toEqual(f.before);
  });
  it("rejects a changed catalog snapshot after confirmation", async () => {
    const f = await fixture(), policy = { authorize: () => {}, resolveBackup: () => f.backup };
    await requestControllerRestore(f.database, actor.actorId, { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" }, policy);
    changeManifest(f, manifest => { manifest.applicationVersion = "different"; });
    expect(() => executeControllerRestoreRequest(f.database, f.attachments, actor, policy)).toThrow(/changed since confirmation/); expect(readFileSync(f.database)).toEqual(f.before);
  });
});

describe("restore durability and historical snapshots", { timeout: 20_000 }, () => {
  it("normalizes historical WAL snapshots in staging while preserving source bytes and metadata", async () => {
    const f = await fixture(), databaseFile = join(f.backup, "state.sqlite3"), source = unmanagedFixtureDatabase(databaseFile);
    source.pragma("journal_mode=WAL"); source.close();
    changeManifest(f, manifest => { Object.assign(manifest.database, hashFile(databaseFile)); });
    writeFileSync(`${databaseFile}-wal`, "", { mode: 0o600 }); writeFileSync(`${databaseFile}-shm`, Buffer.alloc(32768), { mode: 0o600 });
    const before = readFileSync(databaseFile), metadata = readFileSync(join(f.backup, "manifest.json"));
    restoreControllerBackup(f.backup, f.database, f.attachments); await assertNew(f);
    expect(readFileSync(databaseFile)).toEqual(before); expect(readFileSync(join(f.backup, "manifest.json"))).toEqual(metadata);
    expect(lstatSync(`${databaseFile}-wal`).size).toBe(0);
    const journal = JSON.parse(readFileSync(join(restoreRoot(f.database), "journal.json"), "utf8"));
    expect(journal.payload.sourceManifestHash).toMatch(/^[a-f0-9]{64}$/);
  });
  it("preserves interrupted attachment publication aliases as part of the complete old set", async () => {
    const f = await fixture(); mkdirSync(join(f.attachments, ".object-retained"), { mode: 0o700 });
    fs.linkSync(join(f.attachments, "retained-orphan"), join(f.attachments, ".object-retained", "content"));
    restoreControllerBackup(f.backup, f.database, f.attachments); await assertNew(f);
    expect(lstatSync(join(restoreRoot(f.database), "previous", "5", "retained-orphan")).nlink).toBe(2);
  });
  it.each(["duplicate-keys", "oversized-json", "deep-json"])("rejects %s before installing data", async kind => {
    const f = await fixture(), path = join(f.backup, "manifest.json"), before = readFileSync(path, "utf8");
    if (kind === "duplicate-keys") writeFileSync(path, before.replace('"formatVersion":1', '"formatVersion":1,"formatVersion":1'));
    if (kind === "oversized-json") writeFileSync(path, " ".repeat(BACKUP_LIMITS.manifestBytes + 1));
    if (kind === "deep-json") writeFileSync(path, '['.repeat(33) + '0' + ']'.repeat(33));
    expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(); expect(readFileSync(f.database)).toEqual(f.before);
  });
  it("records durable intent and both directory syncs before the completion record of every replacement", async () => {
    const f = await fixture(), rename = fs.renameSync, sync = fs.fsyncSync;
    const checked: number[] = []; let pending: { step: number; directories: Set<number> } | null = null;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const target = String(to), journalPath = join(restoreRoot(f.database), "journal.json");
      if (target.startsWith(join(restoreRoot(f.database), "previous") + "/") || [join(restoreRoot(f.database), "new", "state.sqlite3"), join(restoreRoot(f.database), "new", "attachments")].includes(String(from))) {
        const journal = JSON.parse(readFileSync(journalPath, "utf8")).payload;
        expect(journal.intent).toBe(journal.completed); pending = { step: journal.intent, directories: new Set() };
      }
      if (pending && target === journalPath) {
        const next = JSON.parse(readFileSync(String(from), "utf8")).payload;
        if (next.completed === pending.step + 1) { expect(pending.directories.size).toBeGreaterThanOrEqual(2); checked.push(pending.step); pending = null; }
      }
      rename(from, to);
    });
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => { const stat = fs.fstatSync(fd); if (pending && stat.isDirectory()) pending.directories.add(stat.ino); sync(fd); });
    restoreControllerBackup(f.backup, f.database, f.attachments); expect(checked).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });
  it("refuses corrupt journal types even with a recomputed checksum", async () => {
    const f = await fixture(); await kill(f, "after-0");
    const path = join(restoreRoot(f.database), "journal.json"), envelope = JSON.parse(readFileSync(path, "utf8"));
    envelope.payload.attachmentDirectory = "../escape"; envelope.payload.completed = "1";
    envelope.sha256 = createHash("sha256").update(JSON.stringify(envelope.payload)).digest("hex"); writeFileSync(path, JSON.stringify(envelope));
    expect(() => new SqliteStateStore(f.database)).toThrow(/recovery stopped/); expect(readFileSync(join(restoreRoot(f.database), "previous", "0"))).toEqual(f.before);
  }, 20_000);
  it("uses an archived verification receipt after a later restore and never reapplies an old request", async () => {
    const f = await fixture(), policy = { authorize: () => {}, resolveBackup: () => f.backup };
    const accepted = await requestControllerRestore(f.database, actor.actorId, { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" }, policy);
    // Simulate death after the restore's verified marker but before updating request status.
    const ownership = acquireDatabaseOwnership(f.database);
    try {
      const manifest = JSON.parse(readFileSync(join(f.backup, "manifest.json"), "utf8"));
      prepareOwnedRestore(f.backup, ownership.path, f.attachments, actor, { operationId: accepted.operationId, manifestHash: createHash("sha256").update(JSON.stringify(manifest)).digest("hex") });
      recoverOwnedRestore(ownership.path);
    } finally { ownership.lock.release(); }
    expect(recordedRequest(f.database).state).toBe("requested");
    restoreControllerBackup(f.backup, f.database, f.attachments);
    await resumeFixtureSecurity(f.database, "token", { attachmentDirectory: f.attachments });
  const store = new SqliteStateStore(f.database); store.addProject({ name: "After", repositoryPath: join(f.root, "after"), port: 5678, executable: "pnpm", args: ["dev"] }); store.close();
    expect(executeControllerRestoreRequest(f.database, f.attachments, actor, policy).state).toBe("verified");
    const reopened = new SqliteStateStore(f.database); expect(reopened.listProjects()).toHaveLength(2); reopened.close();
  });
});


it.each(["permissions", "extra-file", "changed-manifest"])("refuses private staging %s before any old-set rename", async damage => {
  const f = await fixture(), ownership = acquireDatabaseOwnership(f.database);
  try {
    prepareOwnedRestore(f.backup, ownership.path, f.attachments, actor);
    const root = join(restoreRoot(f.database), "new");
    if (damage === "permissions") chmodSync(join(root, "attachments"), 0o755);
    if (damage === "extra-file") writeFileSync(join(root, "extra"), "unexpected", { mode: 0o600 });
    if (damage === "changed-manifest") { const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")); manifest.createdAt = "2000-01-01T00:00:00Z"; writeFileSync(join(root, "manifest.json"), JSON.stringify(manifest)); }
    expect(() => recoverOwnedRestore(ownership.path)).toThrow(); expect(readFileSync(f.database)).toEqual(f.before);
  } finally { ownership.lock.release(); }
}, 20_000);

it("repairs only its own interrupted request publication alias and rejects unknown hardlinks", async () => {
  const f = await fixture(), policy = { authorize: () => {}, resolveBackup: () => f.backup };
  const accepted = await requestControllerRestore(f.database, actor.actorId, { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: "replace-entire-installation" }, policy);
  const directory = `${f.database}.restore-requests`, path = join(directory, fs.readdirSync(directory)[0]);
  const temporary = join(directory, `.request-${accepted.operationId}`); fs.linkSync(path, temporary);
  expect(recordedRequest(f.database)).toEqual(accepted); expect(existsSync(temporary)).toBe(false); expect(lstatSync(path).nlink).toBe(1);
  fs.linkSync(path, join(directory, "unknown-alias")); expect(() => recordedRequest(f.database)).toThrow(); expect(readFileSync(f.database)).toEqual(f.before);
}, 20_000);

it("refuses a different mount ID even when device numbers match", async () => {
  const f = await fixture(), read = fs.readSync;
  vi.spyOn(fs, "readSync").mockImplementation(((fd: number, buffer: NodeJS.ArrayBufferView, offsetOrOptions?: number | fs.ReadOptions, length?: number, position?: number | bigint | null) => {
    const offset = typeof offsetOrOptions === "number" ? offsetOrOptions : offsetOrOptions?.offset ?? 0;
    const path = fs.readlinkSync(`/proc/self/fd/${fd}`), source = path.match(/\/proc\/(?:self|\d+)\/fdinfo\/(\d+)$/)?.[1];
    if (source && fs.readlinkSync(`/proc/self/fd/${source}`) === f.attachments) {
      const data = Buffer.from("mnt_id:\t999999999\n"); new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength).set(data, offset); return data.length;
    }
    return read(fd, buffer, offset, length ?? buffer.byteLength - offset, position ?? null);
  }) as typeof fs.readSync);
  expect(() => restoreControllerBackup(f.backup, f.database, f.attachments)).toThrow(/filesystem/); expect(readFileSync(f.database)).toEqual(f.before); expect(existsSync(restoreRoot(f.database))).toBe(false);
}, 20_000);

it("preserves the old set on a real quarantine-directory write denial, then resumes", async () => {
  const f = await fixture(), ownership = acquireDatabaseOwnership(f.database), previous = join(restoreRoot(f.database), "previous");
  try {
    prepareOwnedRestore(f.backup, ownership.path, f.attachments, actor); chmodSync(previous, 0o500);
    expect(() => recoverOwnedRestore(ownership.path)).toThrow(/EACCES/); expect(readFileSync(f.database)).toEqual(f.before);
  } finally { chmodSync(previous, 0o700); ownership.lock.release(); }
  await assertNew(f);
}, 20_000);
