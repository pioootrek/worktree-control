// test-tier: heavy (child processes)
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { acquireControllerLock, type ControllerLock } from "../../controller-lock";
import { maintainSecurityFence } from "../../bootstrap/security-maintenance";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { SqliteStateStore } from "./sqlite-state-store";
import { OwnedSqliteDatabase } from "./owned-database";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { hash, preparedDigest, type OrdinaryPreparation } from "./security-fence-record";
import { openRemoteRecoveryInspection } from "./remote-connection-inspection";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/**
 * S1-3: the prepared publication immediately before COMMIT on every write
 * path, and the startup recovery that confirms only an exact prepared,
 * committed E1 under both ownership locks. Real child processes die at each
 * publication and COMMIT boundary; mismatches, faults and lock proofs refuse
 * with their bounded reason. Synthetic databases only.
 */
/** A witness payload as a test reads and forges it: format 1/2 records and format-3 ordinary payloads. */
type Payload = { format: number; state: string; epoch?: string; nextEpoch?: string; nonce?: string; digest?: string; binding?: string; installation?: string;
  restore?: string | null; policy?: { mode: string; generation: number }; owner?: string | null; base?: Payload; [field: string]: unknown };
type Opened = "admitted" | { code: unknown; diagnostic: unknown };

const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) { try { close(); } catch { /* A latched fence may refuse its own close. */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function installation() {
  const root = mkdtempSync(join(tmpdir(), "prepared-recovery-")); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"));
  const store = new SqliteStateStore(paths.databasePath);
  let open = true;
  const close = () => { if (open) { open = false; store.close(); } };
  closers.push(close);
  const path = join(realpathSync(dirname(paths.databasePath)), basename(paths.databasePath));
  const db = (store as unknown as { database: Database.Database }).database;
  return { root, paths, path, store, db, close };
}
type Installation = ReturnType<typeof installation>;

const witnessFile = (path: string) => join(securityFenceRoot(path), "witness.json");
const envelopeOf = (file: string) => JSON.parse(readFileSync(file, "utf8")) as { payload: Payload; sha256: string };
const payloadOf = (path: string) => envelopeOf(witnessFile(path)).payload;
/** Rewrites the witness payload in place (same inode and mode) with a valid checksum; a prepared digest is recomputed unless `digest` is false. */
function rewrite(path: string, change: (payload: Payload) => void, digest = true) {
  const payload = payloadOf(path);
  change(payload);
  if (digest && payload.format === 3 && payload.state === "prepared") payload.digest = preparedDigest(payload as unknown as OrdinaryPreparation);
  writeFileSync(witnessFile(path), JSON.stringify({ payload, sha256: hash(payload) }));
}
const principal = (id: string) => `INSERT INTO remote_principals(id,kind,status) VALUES('${id}','agent','revoked')`;
const AUDIT = "INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('fixture','fixture','{}','2026-12-17T00:00:00.000Z')";
const reader = <T>(path: string, read: (db: Database.Database) => T): T => {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try { return read(db); } finally { db.close(); }
};
const rows = (path: string, id: string) => reader(path, db => db.prepare("SELECT count(*) FROM remote_principals WHERE id=?").pluck().get(id));
const epochOf = (path: string) => reader(path, db => db.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get() as string);
const failure = (error: unknown) => ({ code: (error as { code?: unknown }).code, diagnostic: (error as { diagnostic?: unknown }).diagnostic, cause: (error as { cause?: unknown }).cause });

/** The ordinary start of an entry point: the controller lock, then `SqliteStateStore.open`, then close. The error, or "admitted". */
function opening(paths: AppPaths): unknown {
  const lock = acquireControllerLock(paths.controllerLockPath);
  try { SqliteStateStore.open(paths.databasePath, lock).close(); return "admitted"; }
  catch (error) { return error; }
  finally { lock.release(); }
}
/** The start's outcome: "admitted", or the refusal's public code and bounded diagnostic. */
function start(paths: AppPaths): Opened {
  const outcome = opening(paths);
  if (outcome === "admitted") return outcome;
  const { code, diagnostic } = failure(outcome);
  return { code, diagnostic };
}
const refused = (reason: string) => ({ code: "security_fence_recovery_required", diagnostic: { phase: "admission", reason, commit: "none" } });

/** Every statement's run, get and all go through better-sqlite3's one Statement prototype. */
function statementPrototype(): Database.Statement {
  const probe = new Database(":memory:");
  try { return Object.getPrototypeOf(probe.prepare("SELECT 1")) as Database.Statement; } finally { probe.close(); }
}
function faultCommit(fault: (commit: () => unknown) => unknown) {
  const prototype = statementPrototype(), original = prototype.run as (...parameters: unknown[]) => unknown;
  let armed = true;
  vi.spyOn(prototype, "run").mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
    if (armed && this.source === "COMMIT") { armed = false; return fault(() => original.apply(this, parameters)); }
    return original.apply(this, parameters);
  } as never);
}
/** A write whose COMMIT committed and then reported a failure: the prepared witness stays. Closes the store. */
function commitUnconfirmed(f: Installation, body: () => unknown = () => f.db.prepare(principal("tx-a")).run()): Payload {
  faultCommit(commit => { commit(); throw new Error("fixture commit outcome lost"); });
  expect(() => f.db.transaction(body)()).toThrowError(expect.objectContaining({ code: "security_fence_pending",
    diagnostic: { phase: "commit", reason: "commit_unknown", commit: "unknown" } }));
  vi.restoreAllMocks();
  f.close();
  const prepared = payloadOf(f.path);
  expect(prepared).toMatchObject({ format: 3, purpose: "ordinary", state: "prepared" });
  expect(epochOf(f.path)).toBe(prepared.nextEpoch);
  return prepared;
}

/** The witness publications and the statements of one connection, in order. */
function record(path: string) {
  const log: string[] = [], published: Payload[] = [];
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === witnessFile(path)) { const { payload } = envelopeOf(String(from)); log.push(`publish ${payload.state}`); published.push(payload); }
    return rename(from, to);
  });
  const prototype = statementPrototype();
  for (const method of ["run", "get", "all"] as const) {
    const original = prototype[method] as (...parameters: unknown[]) => unknown;
    vi.spyOn(prototype, method).mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
      log.push(`${method} ${this.source}`);
      return original.apply(this, parameters);
    } as never);
  }
  return { log, published, reset: () => { log.length = 0; published.length = 0; } };
}
/** One ordinary transaction's publications: the announcement, the preparation followed at once by `end`, the confirmation. */
function preparedImmediatelyBefore(log: readonly string[], end: string) {
  expect(log.filter(entry => entry.startsWith("publish "))).toEqual(["publish announced", "publish prepared", "publish confirmed"]);
  expect(log[log.indexOf("publish prepared") + 1]).toBe(end);
  expect(log.filter(entry => entry === end)).toHaveLength(1);
}

describe("the prepared publication of an ordinary transaction", () => {
  it("announces at the first fenced effect with a fresh E1 and nonce, and prepares immediately before the COMMIT of every write path", async () => {
    const f = installation(), recorded = record(f.path), { log, published, reset } = recorded;
    const e0 = payloadOf(f.path).epoch as string;
    // A transaction function: an unfenced write leaves the witness as it is; the first fenced row announces.
    f.db.transaction(() => {
      f.db.prepare(AUDIT).run();
      expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
      f.db.prepare(principal("tx-a")).run();
      expect(payloadOf(f.path)).toMatchObject({ format: 3, state: "announced", base: { epoch: e0 } });
      f.db.prepare(principal("tx-b")).run();
    })();
    preparedImmediatelyBefore(log, "run COMMIT");
    expect(log.indexOf("publish announced")).toBe(log.indexOf(`run ${principal("tx-a")}`) + 1);
    const [announced, prepared, confirmed] = published;
    expect(prepared).toMatchObject({ base: announced!.base, nextEpoch: announced!.nextEpoch, nonce: announced!.nonce });
    expect(prepared!.digest).toBe(preparedDigest(prepared as unknown as OrdinaryPreparation));
    expect(confirmed).toMatchObject({ format: 1, state: "confirmed", epoch: announced!.nextEpoch, policy: prepared!.policy, owner: prepared!.owner });
    const transactions = [announced!];
    const next = (end: string) => { preparedImmediatelyBefore(log, end); transactions.push(published[0]!); reset(); };
    reset();
    // An implicit single write and a batch, each in the owner's own transaction.
    f.db.prepare(principal("tx-c")).run();
    next("run COMMIT");
    f.db.exec(`${principal("tx-d")}; ${principal("tx-e")}`);
    next("run COMMIT");
    // The provider's explicit control: BEGIN with COMMIT, BEGIN with END, a savepoint inside BEGIN,
    // and a transaction a SAVEPOINT opened whose outermost RELEASE (named in another case) commits it.
    const storage = f.store.authenticationProviderStorage();
    const provider = async (statements: string[]) => storage.borrow(async () => {
      const connection = storage.createProviderConnection();
      try { for (const statement of statements) connection.prepare(statement).run([]); } finally { connection.close(); }
    });
    await provider(["BEGIN IMMEDIATE", principal("tx-f"), "COMMIT"]);
    next("run COMMIT");
    await provider(["BEGIN", principal("tx-g"), "END"]);
    next("run END");
    await provider(["BEGIN IMMEDIATE", "SAVEPOINT inner", principal("tx-h"), "RELEASE inner", principal("tx-i"), "COMMIT"]);
    next("run COMMIT");
    await provider(["SAVEPOINT Outer", principal("tx-j"), "SAVEPOINT inner", principal("tx-k"), "RELEASE SAVEPOINT inner", principal("tx-l"), "RELEASE SAVEPOINT outer"]);
    next("run RELEASE SAVEPOINT outer");
    // Every announcement has its own E1 and nonce.
    expect(transactions).toHaveLength(7);
    const values = transactions.flatMap(entry => [entry.nextEpoch, entry.nonce]);
    expect(new Set(values).size).toBe(values.length);
    for (const entry of transactions) expect(entry.nextEpoch).not.toBe(entry.base!.epoch);
    vi.restoreAllMocks();
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed" });
    expect(reader(f.path, db => db.prepare("SELECT count(*) FROM remote_principals WHERE id LIKE 'tx-%'").pluck().get())).toBe(12);
  });

  it("prepares nothing when savepoints undid every fenced effect, and confirms E0 after checking the base tuple", () => {
    const f = installation(), e0 = payloadOf(f.path).epoch as string, { log } = record(f.path);
    f.db.transaction(() => {
      expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); throw new Error("inner"); })()).toThrow("inner");
      f.db.prepare(AUDIT).run();
    })();
    expect(log.filter(entry => entry.startsWith("publish "))).toEqual(["publish announced", "publish confirmed"]);
    vi.restoreAllMocks();
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    f.close();
    expect(rows(f.path, "tx-a")).toBe(0);
    expect(start(f.paths)).toBe("admitted");
  });

  it("latches with the prepare phase when the preparation cannot be published, and nothing commits", () => {
    for (const stage of ["rename", "directory"] as const) {
      const f = installation(), rename = fs.renameSync, sync = fs.fsyncSync;
      let renamed = false;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        const state = String(to) === witnessFile(f.path) ? envelopeOf(String(from)).payload.state : null;
        if (stage === "rename" && state === "prepared") throw Object.assign(new Error("fixture rename fault"), { code: "EIO" });
        rename(from, to);
        if (state === "prepared") renamed = true;
      });
      vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
        if (renamed && fs.realpathSync(`/proc/self/fd/${fd}`) === securityFenceRoot(f.path)) { renamed = false; throw Object.assign(new Error("fixture fsync fault"), { code: "EIO" }); }
        sync(fd);
      });
      let error: unknown;
      try { f.db.prepare(principal("tx-a")).run(); } catch (caught) { error = caught; }
      vi.restoreAllMocks();
      expect(failure(error)).toEqual({ code: "security_fence_pending", diagnostic: { phase: "prepare", reason: "publication", commit: "not_committed" },
        cause: expect.objectContaining({ message: stage === "rename" ? "fixture rename fault" : "fixture fsync fault" }) });
      expect((error as { committed?: unknown }).committed).toBe(false);
      expect(() => f.db.prepare("SELECT 1").get()).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
      f.close();
      expect(rows(f.path, "tx-a")).toBe(0);
      // The rename failed: the announcement stays. It became visible: the preparation names an E1 the database never committed.
      expect(payloadOf(f.path).state).toBe(stage === "rename" ? "announced" : "prepared");
      const before = readFileSync(witnessFile(f.path));
      expect(start(f.paths)).toEqual(refused(stage === "rename" ? "unprepared" : "old_epoch"));
      expect(readFileSync(witnessFile(f.path))).toEqual(before);
    }
  });

  it("puts the exact prepared witness back after a failed confirmation, keeps the first cause, and a later start confirms it", () => {
    for (const stage of ["rename", "directory", "double"] as const) {
      const f = installation(), rename = fs.renameSync, sync = fs.fsyncSync;
      let prepared: Buffer | null = null, confirmed = false, faults = 0;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        const state = String(to) === witnessFile(f.path) ? envelopeOf(String(from)).payload.state : null;
        if (state === "prepared" && prepared) {
          // The republication of the same prepared payload: byte-identical.
          expect(readFileSync(String(from))).toEqual(prepared);
          if (stage === "double") { faults++; throw Object.assign(new Error("fixture second fault"), { code: "EIO" }); }
        }
        if (state === "prepared" && !prepared) prepared = readFileSync(String(from));
        if (state === "confirmed" && stage !== "directory") { faults++; throw Object.assign(new Error("fixture first fault"), { code: "EIO" }); }
        rename(from, to);
        if (state === "confirmed") confirmed = true;
      });
      vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
        if (confirmed && fs.realpathSync(`/proc/self/fd/${fd}`) === securityFenceRoot(f.path)) { confirmed = false; faults++; throw Object.assign(new Error("fixture first fault"), { code: "EIO" }); }
        sync(fd);
      });
      let error: unknown;
      try { f.db.prepare(principal("tx-a")).run(); } catch (caught) { error = caught; }
      vi.restoreAllMocks();
      expect(faults).toBe(stage === "double" ? 2 : 1);
      expect(failure(error)).toEqual({ code: "security_fence_pending",
        diagnostic: { phase: "confirm", reason: "publication", commit: "committed", republished: stage !== "double" },
        cause: expect.objectContaining({ message: "fixture first fault" }) });
      expect((error as { committed?: unknown }).committed).toBe(true);
      f.close();
      expect(rows(f.path, "tx-a")).toBe(1);
      // The witness is the exact prepared one: put back, or never replaced when the confirmation's rename failed.
      expect(readFileSync(witnessFile(f.path))).toEqual(prepared);
      const nextEpoch = envelopeOf(witnessFile(f.path)).payload.nextEpoch as string;
      expect(start(f.paths)).toBe("admitted");
      expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: nextEpoch });
    }
  });
});

describe("startup recovery of a prepared E1", () => {
  it("recovers only under a held controller lock that acquireControllerLock issued; inspections never publish", () => {
    const f = installation(), prepared = commitUnconfirmed(f), bytes = readFileSync(witnessFile(f.path));
    const unrecovered = (open: () => { close(): void }) => {
      let error: unknown;
      try { open().close(); } catch (caught) { error = caught; }
      expect({ code: failure(error).code, diagnostic: failure(error).diagnostic }).toEqual(refused("unrecovered"));
      expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    };
    unrecovered(() => new SqliteStateStore(f.paths.databasePath));
    unrecovered(() => openRemoteRecoveryInspection(f.paths.databasePath));
    const fake = { held: () => true, release: () => undefined } as ControllerLock;
    unrecovered(() => SqliteStateStore.open(f.paths.databasePath, fake));
    const released = acquireControllerLock(f.paths.controllerLockPath);
    released.release();
    unrecovered(() => SqliteStateStore.open(f.paths.databasePath, released));
    // The database owner lock is not the controller lock.
    const ownerLock = acquireControllerLock(`${f.path}.owner.lock`);
    try { expect(() => new OwnedSqliteDatabase(f.paths.databasePath, true, undefined, { ordinary: true, recovery: { controllerLock: ownerLock } })).toThrow(); }
    finally { ownerLock.release(); }
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    // The operator's inspection names the phase and the recovery it needs, and writes nothing.
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ trusted: false, code: "security_fence_recovery_required",
      witness: { phase: "prepared", reason: null, recovery: "automatic" } });
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    expect(start(f.paths)).toBe("admitted");
    const confirmed = payloadOf(f.path);
    expect(confirmed).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch, policy: prepared.policy, owner: prepared.owner,
      installation: prepared.base!.installation, binding: prepared.base!.binding, file: prepared.base!.file, restore: prepared.base!.restore });
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ trusted: true, witness: { phase: "confirmed", reason: null, recovery: "none" } });
    // Recovery happens once: the next start finds a current witness and publishes nothing.
    const current = readFileSync(witnessFile(f.path));
    expect(start(f.paths)).toBe("admitted");
    expect(readFileSync(witnessFile(f.path))).toEqual(current);
    expect(rows(f.path, "tx-a")).toBe(1);
  });

  it("recovers a prepared E1 that changed the policy and the owner, with its final tuple", () => {
    const f = installation(), base = payloadOf(f.path);
    const prepared = commitUnconfirmed(f, () => {
      f.db.prepare("UPDATE controller_settings SET value_json=json_set(value_json,'$.generation',json_extract(value_json,'$.generation')+1) WHERE key='authentication'").run();
      f.db.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('tx-owner','owner','active')").run();
    });
    expect(prepared.base).toMatchObject({ policy: base.policy, owner: base.owner });
    expect(prepared.policy).toEqual({ ...base.policy!, generation: base.policy!.generation + 1 });
    expect(prepared.owner).not.toBe(base.owner);
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch, policy: prepared.policy, owner: prepared.owner });
  });

  const MISMATCHES: Array<[string, (f: Installation) => void]> = [
    ["digest", f => rewrite(f.path, payload => { payload.digest = "0".repeat(64); }, false)],
    ["checksum", f => { const envelope = envelopeOf(witnessFile(f.path)); writeFileSync(witnessFile(f.path), JSON.stringify({ ...envelope, sha256: "0".repeat(64) })); }],
    ["policy", f => rewrite(f.path, payload => { payload.policy = { ...payload.policy!, generation: payload.policy!.generation + 1 }; })],
    ["owner", f => rewrite(f.path, payload => { payload.owner = "someone-else"; })],
    ["epoch", f => rewrite(f.path, payload => { payload.nextEpoch = "e".repeat(64); })],
    ["reused_epoch", f => rewrite(f.path, payload => { payload.nextEpoch = payload.base!.epoch; })],
    ["unconfirmed_base", f => rewrite(f.path, payload => { payload.base!.state = "pending"; })],
    ["binding", f => rewrite(f.path, payload => { payload.base!.binding = "b".repeat(64); })],
    ["installation", f => rewrite(f.path, payload => { payload.base!.installation = "a".repeat(64); })],
    ["restore", f => rewrite(f.path, payload => { payload.base!.restore = randomUUID(); })],
    ["unprepared", f => rewrite(f.path, payload => { payload.state = "announced"; delete payload.policy; delete payload.owner; delete payload.digest; })],
    ["malformed", f => writeFileSync(witnessFile(f.path), "{}")],
    ["oversized", f => writeFileSync(witnessFile(f.path), "x".repeat(5000))],
    ["missing", f => rmSync(witnessFile(f.path))],
    // The same bytes at another inode.
    ["file", f => { const copy = `${f.path}.copy`; copyFileSync(f.path, copy); fs.renameSync(copy, f.path); }],
    // An upgrade the database itself marks pending outranks every witness.
    ["upgrade_pending", f => { const db = unmanagedFixtureDatabase(f.path); try { db.prepare("UPDATE upgrade_marker SET state='pending'").run(); } finally { db.close(); } }],
  ];
  it.each(MISMATCHES)("refuses a prepared witness with a %s mismatch at every entry and publishes nothing", (reason, change) => {
    const f = installation();
    commitUnconfirmed(f);
    change(f);
    const before = existsSync(witnessFile(f.path)) ? readFileSync(witnessFile(f.path)) : null;
    expect(start(f.paths)).toEqual(refused(reason));
    expect(existsSync(witnessFile(f.path)) ? readFileSync(witnessFile(f.path)) : null).toEqual(before);
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ trusted: false, witness: { reason, recovery: "explicit" } });
    expect(existsSync(witnessFile(f.path)) ? readFileSync(witnessFile(f.path)) : null).toEqual(before);
  });

  it("refuses a database file put back to E0, or to an earlier E1, after a committed revocation was prepared", () => {
    for (const image of ["E0", "earlier E1"] as const) {
      const f = installation();
      if (image === "earlier E1") f.db.prepare(principal("tx-earlier")).run();
      // The image an operator might put back: the database as it was, at the same inode.
      f.close();
      expect(existsSync(`${f.path}-wal`) && fs.statSync(`${f.path}-wal`).size > 0).toBe(false);
      const saved = readFileSync(f.path), savedEpoch = epochOf(f.path);
      const store = new SqliteStateStore(f.paths.databasePath);
      const db = (store as unknown as { database: Database.Database }).database;
      if (image === "earlier E1") db.prepare(principal("tx-between")).run();
      faultCommit(commit => { commit(); throw new Error("fixture commit outcome lost"); });
      expect(() => db.transaction(() => { db.prepare(principal("tx-revoked")).run(); })()).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
      vi.restoreAllMocks();
      store.close();
      const prepared = payloadOf(f.path), witness = readFileSync(witnessFile(f.path));
      expect(prepared.state).toBe("prepared");
      for (const sidecar of ["-wal", "-shm"]) rmSync(`${f.path}${sidecar}`, { force: true });
      writeFileSync(f.path, saved);
      expect(epochOf(f.path)).toBe(savedEpoch);
      expect(rows(f.path, "tx-revoked")).toBe(0);
      expect(start(f.paths)).toEqual(refused(image === "E0" ? "old_epoch" : "epoch"));
      expect(readFileSync(witnessFile(f.path))).toEqual(witness);
    }
  });

  it("keeps the prepared witness and the first cause when the recovery's publication fails, and a later start confirms it", () => {
    for (const double of [false, true]) {
      const f = installation(), prepared = commitUnconfirmed(f), bytes = readFileSync(witnessFile(f.path)), rename = fs.renameSync;
      vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        const state = String(to) === witnessFile(f.path) ? envelopeOf(String(from)).payload.state : null;
        if (state === "confirmed") throw Object.assign(new Error("fixture first fault"), { code: "EIO" });
        if (state === "prepared" && double) throw Object.assign(new Error("fixture second fault"), { code: "EIO" });
        return rename(from, to);
      });
      const opened = opening(f.paths);
      vi.restoreAllMocks();
      expect(failure(opened)).toEqual({ code: "security_fence_pending", diagnostic: { phase: "recovery", reason: "publication", commit: "committed", republished: !double },
        cause: expect.objectContaining({ message: "fixture first fault" }) });
      expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
      expect(start(f.paths)).toBe("admitted");
      expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
    }
  });

  it("refuses a prepared E1 below the schema target or with a pending upgrade marker in SecurityFence.recoverPrepared itself", () => {
    const f = installation(), prepared = commitUnconfirmed(f), bytes = readFileSync(witnessFile(f.path));
    const owner = new OwnedSqliteDatabase(f.paths.databasePath, false, undefined, { inspectOnly: true });
    try {
      const held = () => true, version = owner.inspection.version;
      expect(SecurityFence.recoverPrepared(owner.canonicalPath, owner.database, { version, target: version + 1 }, held)).toEqual({ outcome: "refused", reason: "schema" });
      expect(SecurityFence.recoverPrepared(owner.canonicalPath, owner.database, { version, target: version }, () => false)).toEqual({ outcome: "none" });
      expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    } finally { owner.close(); }
    expect(epochOf(f.path)).toBe(prepared.nextEpoch);
  });
});

describe("real crashes at every publication and COMMIT boundary", () => {
  const CHILD = fileURLToPath(new URL("./fixtures/prepared-recovery-child.ts", import.meta.url));
  async function crashAt(f: Installation, edge: string, path: "core" | "provider" = "provider") {
    const child = spawn(process.execPath, ["--import", "tsx", CHILD, f.path, f.paths.controllerLockPath, edge, path], { stdio: ["ignore", "pipe", "pipe"] });
    let output = "", errors = "";
    child.stdout.on("data", chunk => { output += chunk; });
    child.stderr.on("data", chunk => { errors += chunk; });
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.on("error", reject);
      child.on("exit", (code, signal) => resolve({ code, signal }));
    });
    expect(errors).toBe("");
    expect(output).toBe("crash-boundary\n");
    expect(result.signal).toBe("SIGKILL");
  }

  it.each([
    ["announced", "provider", "unprepared", 0],
    ["prepared-before-rename", "provider", "unprepared", 0],
    ["prepared", "provider", "old_epoch", 0],
    ["prepared", "core", "old_epoch", 0],
    ["commit", "provider", "recovered", 1],
    ["commit", "core", "recovered", 1],
    ["confirmed", "provider", "current", 1],
  ] as const)("after a SIGKILL at %s (%s path) the start finds %s", async (edge, path, outcome, committed) => {
    const f = installation();
    f.close();
    await crashAt(f, edge, path);
    expect(rows(f.path, "child-revoked")).toBe(committed);
    const before = readFileSync(witnessFile(f.path)), payload = envelopeOf(witnessFile(f.path)).payload;
    if (outcome === "recovered") {
      expect(payload.state).toBe("prepared");
      expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ witness: { phase: "prepared", reason: null, recovery: "automatic" } });
      expect(() => new SqliteStateStore(f.paths.databasePath)).toThrowError(expect.objectContaining({ code: "security_fence_recovery_required" }));
      expect(readFileSync(witnessFile(f.path))).toEqual(before);
      expect(start(f.paths)).toBe("admitted");
      expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: payload.nextEpoch, policy: payload.policy, owner: payload.owner });
    } else if (outcome === "current") {
      expect(payload.state).toBe("confirmed");
      expect(start(f.paths)).toBe("admitted");
      expect(readFileSync(witnessFile(f.path))).toEqual(before);
    } else {
      expect(payload.state).toBe(edge === "prepared" ? "prepared" : "announced");
      expect(start(f.paths)).toEqual(refused(outcome));
      expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ witness: { phase: payload.state, reason: outcome, recovery: "explicit" } });
      expect(readFileSync(witnessFile(f.path))).toEqual(before);
    }
  }, 60_000);

  it("survives repeated interruption of the startup recovery and confirms exactly the prepared E1 once", async () => {
    const f = installation();
    f.close();
    await crashAt(f, "commit");
    const prepared = readFileSync(witnessFile(f.path)), payload = envelopeOf(witnessFile(f.path)).payload;
    expect(payload.state).toBe("prepared");
    for (let attempt = 0; attempt < 2; attempt++) {
      await crashAt(f, "recovery-before-rename");
      expect(readFileSync(witnessFile(f.path))).toEqual(prepared);
    }
    // Killed after the confirmation's rename, before its directory sync and read-back: the confirmed witness is visible.
    await crashAt(f, "recovery-after-rename");
    const confirmed = readFileSync(witnessFile(f.path));
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: payload.nextEpoch, policy: payload.policy, owner: payload.owner });
    expect(start(f.paths)).toBe("admitted");
    expect(readFileSync(witnessFile(f.path))).toEqual(confirmed);
    expect(rows(f.path, "child-revoked")).toBe(1);
  }, 60_000);
});
