// test-tier: heavy (child processes)
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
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
import { providerAdminFailure } from "../../modules/authentication";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { SqliteStateStore } from "./sqlite-state-store";
import { OwnedSqliteDatabase } from "./owned-database";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { confirmedFromPrepared, hash, preparedDigest, witnessPayloadSchema, type OrdinaryPreparation } from "./security-fence-record";
import { openRemoteRecoveryInspection } from "./remote-connection-inspection";
import { recordHash } from "./restore-handoff-record";
import { getOwnedRestoreStatus } from "./restore-recovery";
import { createFencedDatabase, openStoreAt } from "./fixtures/released-schema";
import { runSecurityFenceCommand } from "../../../cli/security-fence";
import { runUpgradeCommand, upgradeErrorBody } from "../../../cli/upgrade";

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

/** A new installation at the supported version, or at an explicit historical `target` (created fenced at it, opened at it). */
function installation(target?: number) {
  const root = mkdtempSync(join(tmpdir(), "prepared-recovery-")); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"));
  if (target !== undefined) createFencedDatabase(paths.databasePath, target);
  const store = target === undefined ? new SqliteStateStore(paths.databasePath) : openStoreAt(paths.databasePath, target);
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
/** The ordinary start at an explicit historical `target`: the controller lock, then the store on an ordinary owner with recovery at that target. */
function openingAt(paths: AppPaths, target: number): unknown {
  const lock = acquireControllerLock(paths.controllerLockPath);
  try { new SqliteStateStore(paths.databasePath, new OwnedSqliteDatabase(paths.databasePath, true, target, { ordinary: true, recovery: { controllerLock: lock } })).close(); return "admitted"; }
  catch (error) { return error; }
  finally { lock.release(); }
}
/** The start's outcome: "admitted", or the refusal's public code and bounded diagnostic. `target` names a historical schema. */
function start(paths: AppPaths, target?: number): Opened {
  const outcome = target === undefined ? opening(paths) : openingAt(paths, target);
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

describe("a storage that ran out of space while its owner lives", () => {
  const full = (code: "ENOSPC" | "SQLITE_FULL") => Object.assign(new Error("fixture: no space"), { code });
  const latched = expect.objectContaining({ code: "security_fence_pending" });
  /** What the log and a command print. Only a fence that waits for space may promise to go on by itself. */
  const waits = expect.objectContaining({ code: "security_fence_pending", message: expect.stringMatching(/disk .* is full\. Free some space\. A running controller then continues by itself/) });
  const broken = expect.objectContaining({ message: expect.stringContaining("Use protected offline auth fence inspect, then establish or resume") });
  const read = (f: Installation) => f.db.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get();
  /** No witness can be written from the publication number `from` on, until the mocks are restored. */
  function fillWitnessStorage(f: Installation, from: number, code = "ENOSPC") {
    const open = fs.openSync;
    let publications = 0;
    vi.spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
      if (String(path).startsWith(join(securityFenceRoot(f.path), ".journal-")) && ++publications >= from) throw Object.assign(new Error("fixture: no space"), { code });
      return open(path, ...rest);
    });
  }
  /** SQLite ends the transaction itself when its COMMIT finds no space. */
  function rollbackInsteadOfCommit(error: Error) {
    const prototype = statementPrototype(), run = prototype.run as (...parameters: unknown[]) => unknown;
    vi.spyOn(prototype, "run").mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
      if (this.source !== "COMMIT") return run.apply(this, parameters);
      run.apply(this.database.prepare("ROLLBACK"), []);
      throw error;
    } as never);
  }
  function regained(f: Installation, e0: string, name: string) {
    expect(read(f), name).toBe(e0);
    expect(payloadOf(f.path), name).toMatchObject({ state: "confirmed", epoch: e0 });
    f.db.prepare(principal("tx-later")).run();
    const e1 = read(f);
    expect(e1, name).not.toBe(e0);
    f.close();
    expect([rows(f.path, "tx-a"), rows(f.path, "tx-later")], name).toEqual([0, 1]);
    expect(start(f.paths), name).toBe("admitted");
    expect(epochOf(f.path), name).toBe(e1);
  }

  it("regains E0 as soon as there is space, whichever witness was missing it", () => {
    const write = (f: Installation) => f.db.prepare(principal("tx-a")).run();
    const undone = (f: Installation) => f.db.transaction(() => { write(f); throw new Error("inner"); })();
    // Nothing of a failed COMMIT may be left to a later process when the witness says it is over.
    const logSize = (f: Installation) => fs.statSync(`${f.path}-wal`).size;
    for (const [name, from, body] of [["announcement", 1, write], ["preparation", 2, write], ["confirmation of a rollback", 2, undone]] as const) {
      const f = installation(), e0 = payloadOf(f.path).epoch as string;
      fillWitnessStorage(f, from);
      expect(() => body(f), name).toThrowError(waits);
      // Nothing is served while the witness cannot be settled.
      for (let attempt = 0; attempt < 3; attempt++) expect(() => read(f), name).toThrowError(waits);
      vi.restoreAllMocks();
      const rename = fs.renameSync, sizes: number[] = [];
      vi.spyOn(fs, "renameSync").mockImplementation((source, target) => { if (String(target) === witnessFile(f.path)) sizes.push(logSize(f)); rename(source, target); });
      expect(read(f), name).toBe(e0);
      vi.restoreAllMocks();
      expect(sizes, name).toEqual([0]);
      regained(f, e0, name);
    }
  });

  it("confirms the E1 of a COMMIT it saw succeed, whether it lives on or stops first", () => {
    for (const stops of [false, true]) {
      const f = installation(), e0 = payloadOf(f.path).epoch as string;
      fillWitnessStorage(f, 3);
      expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(expect.objectContaining({ code: "security_fence_pending", committed: true }));
      expect(() => read(f)).toThrowError(latched);
      vi.restoreAllMocks();
      const { nextEpoch } = payloadOf(f.path);
      expect(nextEpoch).not.toBe(e0);
      if (!stops) {
        expect(read(f)).toBe(nextEpoch);
        expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: nextEpoch });
        f.db.prepare(principal("tx-later")).run();
      }
      f.close();
      expect(start(f.paths)).toBe("admitted");
      expect([rows(f.path, "tx-a"), rows(f.path, "tx-later")]).toEqual([1, stops ? 0 : 1]);
    }
  });

  it("tells its observer once that it latched and once that it regained, whatever the observer does", () => {
    const f = installation(), told: unknown[] = [];
    f.store.observeSecurityFence((state, latch) => { told.push([state, latch]); throw new Error("fixture: the log found no space either"); });
    fillWitnessStorage(f, 1);
    const before = Date.now();
    expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(latched);
    for (let refused = 0; refused < 5; refused++) expect(() => read(f)).toThrowError(latched);
    const latch = { code: "security_fence_pending", phase: "announce", reason: "publication", commit: "not_committed", causeCode: "ENOSPC", outOfSpace: true, since: expect.any(String) };
    expect(told).toEqual([["latched", latch]]);
    const { since } = (told[0] as [string, { since: string }])[1];
    expect(Date.parse(since)).toBeGreaterThanOrEqual(before);
    vi.restoreAllMocks();
    read(f); read(f);
    expect(told).toEqual([["latched", latch], ["regained", { ...latch, since }]]);
    f.close();
    expect(start(f.paths)).toBe("admitted");
  });

  it("tells an observer named later of a latch that no space explains, and of no recovery", () => {
    const f = installation(), told: unknown[] = [];
    fillWitnessStorage(f, 1, "EIO");
    expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(latched);
    vi.restoreAllMocks();
    f.store.observeSecurityFence((state, latch) => { told.push([state, latch]); });
    expect(() => read(f)).toThrowError(latched);
    expect(told).toEqual([["latched", { code: "security_fence_pending", phase: "announce", reason: "publication", commit: "not_committed", causeCode: "EIO", outOfSpace: false, since: expect.any(String) }]]);
    f.close();
  });

  /** Everything the observer of `f` is told from now on. */
  const observed = (f: Installation) => { const told: unknown[] = []; f.store.observeSecurityFence((state, latch) => { told.push([state, latch]); }); return told; };
  const report = (fault: Record<string, unknown>) => [["latched", { code: "security_fence_pending", reason: "publication", outOfSpace: false, since: expect.any(String), ...fault }]];

  it("reports once the phase, the commit knowledge and the allowlisted code of the publication that failed", () => {
    for (const [from, code, fault] of [
      [1, "EIO", { phase: "announce", commit: "not_committed", causeCode: "EIO" }],
      [2, "EROFS", { phase: "prepare", commit: "not_committed", causeCode: "EROFS" }],
      [3, "EIO", { phase: "confirm", commit: "committed", causeCode: "EIO" }],
      // A code outside the list is not repeated, however much it looks like one.
      [1, "EFIXTURESECRET", { phase: "announce", commit: "not_committed", causeCode: null }],
    ] as const) {
      const f = installation(), told = observed(f);
      fillWitnessStorage(f, from, code);
      expect(() => f.db.prepare(principal("tx-a")).run(), code).toThrowError(latched);
      for (let refused = 0; refused < 3; refused++) expect(() => read(f), code).toThrowError(latched);
      vi.restoreAllMocks();
      expect(() => read(f), code).toThrowError(latched);
      expect(told, `${from} ${code}`).toEqual(report(fault));
      f.close();
    }
  });

  it("reports a COMMIT that found no space as unknown, and the same latch once it regained", () => {
    const f = installation(), told = observed(f);
    rollbackInsteadOfCommit(full("SQLITE_FULL"));
    expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(waits);
    vi.restoreAllMocks();
    const [latch] = report({ phase: "commit", reason: "commit_unknown", commit: "unknown", causeCode: "SQLITE_FULL", outOfSpace: true });
    expect(told).toEqual([latch]);
    read(f);
    expect(told).toEqual([latch, ["regained", (told[0] as unknown[])[1]]]);
    // A later latch is described by its own first failure, not by the one it regained from.
    fillWitnessStorage(f, 1, "EIO");
    expect(() => f.db.prepare(principal("tx-b")).run()).toThrowError(latched);
    vi.restoreAllMocks();
    expect(told.slice(2)).toEqual(report({ phase: "announce", commit: "not_committed", causeCode: "EIO" }));
    f.close();
  });

  it("reports the first failure when the body caught it, whether the body then fails otherwise or returns", () => {
    for (const outcome of ["throws", "returns"] as const) {
      const f = installation(), told = observed(f), application = Object.assign(new Error("fixture application failure"), { code: "ENOENT" });
      fillWitnessStorage(f, 1, "EIO");
      let error: unknown;
      try {
        f.db.transaction(() => {
          expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(latched);
          if (outcome === "throws") throw application;
        })();
      } catch (caught) { error = caught; }
      vi.restoreAllMocks();
      if (outcome === "throws") expect(error).toBe(application);
      else expect(failure(error)).toEqual({ code: "security_fence_pending", diagnostic: { phase: "commit", reason: "publication", commit: "not_committed" }, cause: expect.objectContaining({ code: "EIO" }) });
      expect(told, outcome).toEqual(report({ phase: "announce", commit: "not_committed", causeCode: "EIO" }));
      f.close();
      expect(rows(f.path, "tx-a"), outcome).toBe(0);
    }
  });

  it("latches for good when putting the prepared witness back meets another fault than the confirmation did", () => {
    const f = installation(), open = fs.openSync;
    let publications = 0;
    vi.spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
      if (String(path).startsWith(join(securityFenceRoot(f.path), ".journal-")) && ++publications >= 3)
        throw Object.assign(new Error("fixture"), { code: publications === 3 ? "ENOSPC" : "EIO" });
      return open(path, ...rest);
    });
    expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(expect.objectContaining({ code: "security_fence_pending", committed: true }));
    expect(publications).toBe(4);
    vi.restoreAllMocks();
    for (let attempt = 0; attempt < 2; attempt++) expect(() => read(f)).toThrowError(latched);
    f.close();
    // The commit was prepared, so the next start still confirms it.
    expect(start(f.paths)).toBe("admitted");
    expect(rows(f.path, "tx-a")).toBe(1);
  });

  it("lets a provider roll back the transaction whose announcement found no space, and then regains E0", async () => {
    for (const explicit of [true, false]) {
      const f = installation(), e0 = payloadOf(f.path).epoch as string, storage = f.store.authenticationProviderStorage();
      fillWitnessStorage(f, 1);
      const borrowed = storage.borrow(async () => {
        const connection = storage.createProviderConnection();
        try {
          connection.prepare("BEGIN IMMEDIATE").run([]);
          expect(() => connection.prepare(principal("tx-a")).run([])).toThrowError(latched);
          expect(() => connection.prepare("COMMIT").run([])).toThrowError(latched);
          if (explicit) connection.prepare("ROLLBACK").run([]);
        } finally { connection.close(); }
      });
      // A transaction the provider left open is rolled back for it, and provider admission closes as before.
      if (explicit) await borrowed; else await expect(borrowed).rejects.toMatchObject({ code: "provider_closed" });
      expect(() => read(f)).toThrowError(latched);
      vi.restoreAllMocks();
      regained(f, e0, explicit ? "rolled back" : "left open");
    }
  });

  it("latches for good when another fault meets the attempt to regain", () => {
    for (const fault of ["publication", "directory", "checkpoint"] as const) {
      const f = installation(), rename = fs.renameSync, sync = fs.fsyncSync;
      fillWitnessStorage(f, 2);
      expect(() => f.db.prepare(principal("tx-a")).run(), fault).toThrowError(latched);
      vi.restoreAllMocks();
      if (fault === "publication") fillWitnessStorage(f, 1, "EIO");
      else if (fault === "directory") {
        // The confirmation is already visible when its directory cannot be synchronized.
        let renamed = false;
        vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { rename(from, to); if (String(to) === witnessFile(f.path)) renamed = true; });
        vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
          if (renamed && fs.realpathSync(`/proc/self/fd/${fd}`) === securityFenceRoot(f.path)) { renamed = false; throw Object.assign(new Error("fixture"), { code: "EIO" }); }
          sync(fd);
        });
      } else vi.spyOn(Database.prototype, "pragma").mockImplementation(() => { throw Object.assign(new Error("fixture"), { code: "SQLITE_IOERR_WRITE" }); });
      expect(() => read(f), fault).toThrowError(broken);
      vi.restoreAllMocks();
      expect(() => read(f), fault).toThrowError(broken);
      f.close();
      expect(start(f.paths), fault).toEqual(refused("unprepared"));
    }
  });

  it("regains E0 after a visible publication whose directory found no space", () => {
    const f = installation(), e0 = payloadOf(f.path).epoch as string, rename = fs.renameSync, sync = fs.fsyncSync;
    let renamed = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => { rename(from, to); if (String(to) === witnessFile(f.path)) renamed = true; });
    vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
      if (renamed && fs.realpathSync(`/proc/self/fd/${fd}`) === securityFenceRoot(f.path)) throw full("ENOSPC");
      sync(fd);
    });
    expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(latched);
    expect(payloadOf(f.path).state).toBe("announced");
    // This attempt leaves its own E0 visible and still unconfirmed.
    expect(() => read(f)).toThrowError(latched);
    expect(payloadOf(f.path).state).toBe("confirmed");
    expect(() => read(f)).toThrowError(latched);
    vi.restoreAllMocks();
    regained(f, e0, "directory");
  });

  it("reads what a COMMIT without space left behind: E0 is regained, a committed E1 is left for the next start", () => {
    const rolledBack = installation(), e0 = payloadOf(rolledBack.path).epoch as string;
    rollbackInsteadOfCommit(full("SQLITE_FULL"));
    expect(() => rolledBack.db.prepare(principal("tx-a")).run()).toThrowError(expect.objectContaining({ code: "security_fence_pending",
      diagnostic: { phase: "commit", reason: "commit_unknown", commit: "unknown" } }));
    expect(payloadOf(rolledBack.path).state).toBe("prepared");
    vi.restoreAllMocks();
    regained(rolledBack, e0, "rolled back");

    const committed = installation();
    faultCommit(commit => { commit(); throw full("SQLITE_FULL"); });
    expect(() => committed.db.prepare(principal("tx-a")).run()).toThrowError(latched);
    vi.restoreAllMocks();
    for (let attempt = 0; attempt < 2; attempt++) expect(() => read(committed)).toThrowError(latched);
    const prepared = payloadOf(committed.path);
    expect(prepared.state).toBe("prepared");
    committed.close();
    expect(start(committed.paths)).toBe("admitted");
    expect([rows(committed.path, "tx-a"), epochOf(committed.path)]).toEqual([1, prepared.nextEpoch]);
  });

  it("stays latched for another fault, and for good once anything else touched the database or the witness", () => {
    const other = installation();
    fillWitnessStorage(other, 2, "EIO");
    expect(() => other.db.prepare(principal("tx-a")).run()).toThrowError(latched);
    vi.restoreAllMocks();
    expect(() => read(other)).toThrowError(latched);
    other.close();
    expect(start(other.paths)).toEqual(refused("unprepared"));

    for (const [name, touch] of [
      ["witness", (f: Installation) => rewrite(f.path, payload => { payload.nonce = "0".repeat(64); })],
      ["database", (f: Installation) => fs.utimesSync(f.path, new Date(0), new Date(0))],
    ] as const) {
      const f = installation();
      fillWitnessStorage(f, 2);
      expect(() => f.db.prepare(principal("tx-a")).run(), name).toThrowError(latched);
      vi.restoreAllMocks();
      const original = readFileSync(witnessFile(f.path));
      touch(f);
      expect(() => read(f), name).toThrowError(latched);
      writeFileSync(witnessFile(f.path), original);
      const before = readFileSync(witnessFile(f.path));
      expect(() => read(f), name).toThrowError(latched);
      f.close();
      expect(readFileSync(witnessFile(f.path)), name).toEqual(before);
    }
  });

  it("waits for a reader to finish before it empties the write-ahead log", () => {
    const f = installation(), e0 = payloadOf(f.path).epoch as string;
    f.db.prepare(AUDIT).run();
    const other = new Database(f.path, { readonly: true });
    const reading = other.prepare("SELECT id FROM controller_audit_events").iterate();
    reading.next();
    fillWitnessStorage(f, 2);
    expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(latched);
    vi.restoreAllMocks();
    const started = performance.now();
    for (let attempt = 0; attempt < 3; attempt += 1) expect(() => read(f)).toThrowError(latched);
    // One wait for the reader alone would take the busy timeout of 3 s and hold up the whole controller.
    expect(performance.now() - started).toBeLessThan(1_500);
    reading.return?.();
    other.close();
    regained(f, e0, "reader");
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

  // Historical: from step 57 no ordinary write can change the owner identity (no owner principal can be written); pinned at 56.
  it("recovers a prepared E1 that changed the policy and the owner, with its final tuple, at 56", () => {
    const f = installation(56), base = payloadOf(f.path);
    const prepared = commitUnconfirmed(f, () => {
      f.db.prepare("UPDATE controller_settings SET value_json=json_set(value_json,'$.generation',json_extract(value_json,'$.generation')+1) WHERE key='authentication'").run();
      f.db.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('tx-owner','owner','active')").run();
    });
    expect(prepared.base).toMatchObject({ policy: base.policy, owner: base.owner });
    expect(prepared.policy).toEqual({ ...base.policy!, generation: base.policy!.generation + 1 });
    expect(prepared.owner).not.toBe(base.owner);
    expect(start(f.paths, 56)).toBe("admitted");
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

  it("says that a start stopped by a full disk needs space alone, also through the administration's own error", () => {
    const f = installation(), rename = fs.renameSync;
    commitUnconfirmed(f);
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === witnessFile(f.path)) throw Object.assign(new Error("fixture: no space"), { code: "ENOSPC" });
      return rename(from, to);
    });
    const refusal = opening(f.paths);
    vi.restoreAllMocks();
    for (const error of [refusal, providerAdminFailure(refusal)]) {
      expect(error).toMatchObject({ code: "security_fence_pending", message: expect.stringMatching(/disk .* is full\. Free some space.*Do not establish or resume/) });
    }
    expect(start(f.paths)).toBe("admitted");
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

const handoffFile = (path: string) => join(`${path}.backup-operations`, "handoff.json");
/** A restore handoff payload as the backups module writes one (format 1), in `state`. */
const handoffPayload = (state: string, operationId = "6f1d2c3b-4a59-4e68-8f7a-0b1c2d3e4f50"): Record<string, unknown> => ({ format: 1,
  actor: { actorId: "local-admin", backupId: "fixture-backup", idempotencyKey: "fixture" }, operationId, createdAt: "2026-12-17T00:00:00.000Z", state, authentication: null, local: true });
/** Writes `record` as the handoff file's bytes, privately; the fence reads it without the backups module. */
function writeHandoffRecord(path: string, record: unknown) {
  fs.mkdirSync(`${path}.backup-operations`, { recursive: true, mode: 0o700 });
  rmSync(handoffFile(path), { force: true });
  writeFileSync(handoffFile(path), JSON.stringify(record), { mode: 0o600 });
}
/** The backups module's restore handoff record in `state`, with its canonical checksum (`recordHash`), as that module writes it. */
function writeHandoff(path: string, state: string, operationId?: string) {
  const payload = handoffPayload(state, operationId);
  writeHandoffRecord(path, { payload, sha256: recordHash(payload) });
}
/** Runs `change` at the recovery's `nth` image stamp of the database: 1 is its observation, 2 its check immediately before the write. */
function atImageStamp(path: string, nth: 1 | 2, change: () => void) {
  const lstat = fs.lstatSync;
  let stamps = 0;
  vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean }) => {
    if (String(file) === path && options?.bigint && ++stamps === nth) change();
    return lstat(file, options as never);
  }) as never);
}
/** The JSON a CLI command wrote. */
async function cli(run: (write: (line: string) => void) => Promise<void>): Promise<Record<string, unknown>> {
  const lines: string[] = [];
  await run(line => lines.push(line));
  return JSON.parse(lines.join("\n")) as Record<string, unknown>;
}
const fenceInspect = (paths: AppPaths) => cli(write => runSecurityFenceCommand(["fence", "inspect"], paths, write));
const upgradeInspect = (paths: AppPaths) => cli(write => runUpgradeCommand(["upgrade", "inspect"], paths, write, { applicationVersion: "0.0.0-fixture" }));
async function upgradeApplyRefusal(f: Installation): Promise<Record<string, unknown>> {
  try { await runUpgradeCommand(["upgrade", "apply", "--expect", "0".repeat(64), "--backup-dir", join(f.root, "backups")], f.paths, () => undefined, { applicationVersion: "0.0.0-fixture" }); }
  catch (error) { return upgradeErrorBody(error); }
  throw new Error("upgrade apply was expected to refuse");
}

describe("operator guidance for a prepared E1", () => {
  it("names the ordinary start for automatic recovery in auth fence inspect, upgrade inspect and upgrade apply, and writes nothing", async () => {
    const f = installation(), prepared = commitUnconfirmed(f), bytes = readFileSync(witnessFile(f.path));
    expect(await fenceInspect(f.paths)).toMatchObject({ trusted: false, code: "security_fence_recovery_required",
      witness: { phase: "prepared", reason: null, recovery: "automatic" }, nextStep: "start the controller" });
    expect(await upgradeInspect(f.paths)).toMatchObject({ state: "fenced", nextStep: "start the controller" });
    expect(await upgradeApplyRefusal(f)).toMatchObject({ code: "upgrade_wrong_state", nextStep: "start the controller", state: "fenced" });
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    expect(existsSync(join(f.root, "backups"))).toBe(false);
    // The ordinary start the guidance names confirms it; after it a trusted fence points to the upgrade, which is current.
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
    expect(await fenceInspect(f.paths)).toMatchObject({ trusted: true, nextStep: "upgrade inspect" });
    expect(await upgradeInspect(f.paths)).toMatchObject({ state: "current", nextStep: "none" });
  });

  it("keeps the explicit recovery for a refused prepared witness and for one a pending restore handoff holds", async () => {
    for (const refusal of ["policy", "restore_pending"] as const) {
      const f = installation();
      commitUnconfirmed(f);
      if (refusal === "policy") rewrite(f.path, payload => { payload.policy = { ...payload.policy!, generation: payload.policy!.generation + 1 }; });
      else writeHandoff(f.path, "requested");
      const bytes = readFileSync(witnessFile(f.path));
      expect(await fenceInspect(f.paths)).toMatchObject({ trusted: false, witness: { phase: "prepared", reason: refusal, recovery: "explicit" }, nextStep: "auth fence resume" });
      expect(await upgradeInspect(f.paths)).toMatchObject({ state: "fenced", nextStep: "auth fence resume" });
      expect(await upgradeApplyRefusal(f)).toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence resume", state: "fenced" });
      expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    }
  });
});

describe("what startup recovery observes and keeps", () => {
  it("never lets an inspection-only owner recover, even under a real controller lock", () => {
    const f = installation();
    commitUnconfirmed(f);
    const bytes = readFileSync(witnessFile(f.path)), lock = acquireControllerLock(f.paths.controllerLockPath);
    try {
      expect(() => new OwnedSqliteDatabase(f.paths.databasePath, false, undefined, { inspectOnly: true, ordinary: true, recovery: { controllerLock: lock } }))
        .toThrow("An inspection-only owner never recovers a prepared witness.");
      expect(() => new OwnedSqliteDatabase(f.paths.databasePath, false, undefined, { inspectOnly: true, recovery: { controllerLock: lock } }))
        .toThrow("An inspection-only owner never recovers a prepared witness.");
    } finally { lock.release(); }
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    // Nothing was taken: the ordinary start recovers.
    expect(start(f.paths)).toBe("admitted");
  });

  it.each(["requested", "maintenance", "executing"])("refuses a prepared E1 while a restore handoff is %s, publishes nothing, and recovers once it is finished", state => {
    const f = installation(), prepared = commitUnconfirmed(f);
    writeHandoff(f.path, state);
    const bytes = readFileSync(witnessFile(f.path));
    expect(start(f.paths)).toEqual(refused("restore_pending"));
    expect(() => new SqliteStateStore(f.paths.databasePath)).toThrowError(expect.objectContaining({ code: "security_fence_recovery_required",
      diagnostic: { phase: "admission", reason: "restore_pending", commit: "none" } }));
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ trusted: false, witness: { phase: "prepared", reason: "restore_pending", recovery: "explicit" } });
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    writeHandoff(f.path, "interrupted");
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
  });

  it.each(["verified", "failed", "interrupted"])("confirms a prepared E1 beside a valid finished (%s) restore handoff", state => {
    const f = installation(), prepared = commitUnconfirmed(f);
    writeHandoff(f.path, state);
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
  });

  /** Handoff files that look finished but are not the backups module's valid record, and one that is not a record at all. */
  const corruptHandoffs: Record<string, (path: string) => void> = {
    "a finished state under a wrong checksum": path => writeHandoffRecord(path, { payload: handoffPayload("verified"), sha256: "0".repeat(64) }),
    "a finished state under a non-canonical checksum": path => { const payload = handoffPayload("interrupted"); writeHandoffRecord(path, { payload, sha256: hash(payload) }); },
    "a finished state without its other fields, rehashed": path => { const payload = { format: 1, state: "verified" }; writeHandoffRecord(path, { payload, sha256: recordHash(payload) }); },
    "a finished state with invalid execution authority, rehashed": path => {
      const payload = { ...handoffPayload("failed"), format: 2, executionMode: "open", local: false, actor: { actorId: "installation:x", backupId: "fixture-backup", idempotencyKey: "fixture" } };
      writeHandoffRecord(path, { payload, sha256: recordHash(payload) });
    },
    "a finished state in an unknown format, rehashed": path => { const payload = { ...handoffPayload("interrupted"), format: 3 }; writeHandoffRecord(path, { payload, sha256: recordHash(payload) }); },
    "a dangling link": path => { fs.mkdirSync(`${path}.backup-operations`, { recursive: true, mode: 0o700 }); fs.symlinkSync(join(dirname(path), "missing-handoff.json"), handoffFile(path)); },
    "a link to a valid finished record": path => {
      const target = join(dirname(path), "linked-handoff.json"), payload = handoffPayload("verified");
      writeFileSync(target, JSON.stringify({ payload, sha256: recordHash(payload) }), { mode: 0o600 });
      fs.mkdirSync(`${path}.backup-operations`, { recursive: true, mode: 0o700 }); fs.symlinkSync(target, handoffFile(path));
    },
  };
  it.each(Object.keys(corruptHandoffs))("refuses a prepared E1 beside %s, keeps the prepared E1, offers no automatic recovery, and recovers once the handoff is gone", async name => {
    const f = installation(), prepared = commitUnconfirmed(f);
    corruptHandoffs[name]!(f.path);
    const bytes = readFileSync(witnessFile(f.path));
    const outcome = opening(f.paths);
    expect(failure(outcome)).toMatchObject({ code: "security_fence_recovery_required", diagnostic: { phase: "recovery", reason: "unreadable", commit: "none" } });
    expect((failure(outcome).cause as Error | undefined)).toBeInstanceOf(Error);
    expect(await fenceInspect(f.paths)).toMatchObject({ trusted: false, witness: { phase: "prepared", reason: "observation", recovery: "explicit" } });
    expect((await fenceInspect(f.paths)).nextStep).not.toBe("start the controller");
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    expect(payloadOf(f.path)).toMatchObject({ state: "prepared", nextEpoch: prepared.nextEpoch });
    expect(epochOf(f.path)).toBe(prepared.nextEpoch);
    rmSync(handoffFile(f.path), { force: true });
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
  });

  it("refuses a prepared E1 when a link stands where the handoff directory belongs, even a dangling one", () => {
    const f = installation(), prepared = commitUnconfirmed(f), bytes = readFileSync(witnessFile(f.path));
    fs.symlinkSync(join(dirname(f.path), "missing-operations"), `${f.path}.backup-operations`);
    expect(start(f.paths)).toEqual({ code: "security_fence_recovery_required", diagnostic: { phase: "recovery", reason: "unreadable", commit: "none" } });
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    expect(epochOf(f.path)).toBe(prepared.nextEpoch);
    rmSync(`${f.path}.backup-operations`, { force: true });
    expect(start(f.paths)).toBe("admitted");
  });

  it("refuses as changed a restore handoff rewritten with the same operation between the observation and the write", () => {
    const f = installation(), prepared = commitUnconfirmed(f);
    writeHandoff(f.path, "interrupted");
    const bytes = readFileSync(witnessFile(f.path));
    atImageStamp(f.path, 2, () => writeHandoff(f.path, "failed"));
    const outcome = start(f.paths);
    vi.restoreAllMocks();
    expect(outcome).toEqual({ code: "security_fence_recovery_required", diagnostic: { phase: "recovery", reason: "changed", commit: "none" } });
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
  });

  it("admits nothing in the same opening when the witness changed during recovery, even to the confirmed record the admission would accept", () => {
    const f = installation(), prepared = commitUnconfirmed(f);
    const confirmed = witnessPayloadSchema.parse(confirmedFromPrepared(prepared as unknown as OrdinaryPreparation));
    const substituted = JSON.stringify({ payload: confirmed, sha256: hash(confirmed) });
    atImageStamp(f.path, 1, () => writeFileSync(witnessFile(f.path), substituted));
    const outcome = start(f.paths);
    vi.restoreAllMocks();
    expect(outcome).toEqual({ code: "security_fence_recovery_required", diagnostic: { phase: "recovery", reason: "changed", commit: "none" } });
    // Nothing was published over the substituted bytes.
    expect(readFileSync(witnessFile(f.path), "utf8")).toBe(substituted);
  });

  it("keeps a transient read error of the recovery as the refusal's reason and cause, and a later start recovers", () => {
    const f = installation(), prepared = commitUnconfirmed(f), bytes = readFileSync(witnessFile(f.path));
    atImageStamp(f.path, 1, () => { throw Object.assign(new Error("fixture transient read"), { code: "EIO" }); });
    const outcome = opening(f.paths);
    vi.restoreAllMocks();
    expect(failure(outcome)).toEqual({ code: "security_fence_recovery_required", diagnostic: { phase: "recovery", reason: "unreadable", commit: "none" },
      cause: expect.objectContaining({ message: "fixture transient read" }) });
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
  });
});

describe("the image between the last statement and the preparation", () => {
  it.each(["database", "wal"])("refuses the preparation after the %s at the pathname changed after the last statement, and nothing commits", kind => {
    const f = installation();
    let error: unknown;
    try {
      f.db.transaction(() => {
        f.db.prepare(principal("gap")).run();
        // Byte-identical in place at the same inode, or the WAL replaced by a byte-identical copy.
        if (kind === "database") writeFileSync(f.path, readFileSync(f.path));
        else { const wal = `${f.path}-wal`, copy = `${wal}.copy`; copyFileSync(wal, copy); fs.renameSync(copy, wal); }
      })();
    } catch (caught) { error = caught; }
    expect(failure(error)).toMatchObject({ code: "security_fence_pending", diagnostic: { phase: "prepare", reason: "witness_changed", commit: "not_committed" } });
    expect(payloadOf(f.path)).toMatchObject({ format: 3, state: "announced" });
    f.close();
    expect(rows(f.path, "gap")).toBe(0);
  });

  it("accounts for the cache spills of a single write statement and of a transaction's last statement before preparing", () => {
    const f = installation();
    f.db.pragma("cache_size=2");
    const spill = (prefix: string) => f.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<200)
      INSERT INTO remote_principals(id,kind,status) SELECT printf('${prefix}-%d-%s',i,hex(randomblob(1000))),'agent','revoked' FROM n`).run();
    spill("single");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed" });
    f.db.transaction(() => { f.db.prepare(principal("before-spill")).run(); spill("last"); })();
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed" });
    f.close();
    for (const prefix of ["single", "last"]) expect(reader(f.path, db => db.prepare("SELECT count(*) FROM remote_principals WHERE id LIKE ?").pluck().get(`${prefix}-%`))).toBe(200);
  });

  it.each([["an outermost read", "outer"], ["a nested read", "nested"], ["a nested read the transaction caught", "caught"]] as const)(
    "keeps the first failure when the image stamp after %s fails", (_label, shape) => {
      for (const statementFails of [false, true]) {
        const f = installation(), prototype = statementPrototype(), get = prototype.get as (...parameters: unknown[]) => unknown, lstat = fs.lstatSync;
        const sql = statementFails ? "SELECT json_extract('fixture is not json','$')" : "SELECT 'fixture stamp probe'";
        let armed = false;
        vi.spyOn(prototype, "get").mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
          if (this.source === sql) armed = true;
          return get.apply(this, parameters);
        } as never);
        vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean }) => {
          if (armed && String(file) === f.path && options?.bigint) { armed = false; throw Object.assign(new Error("fixture stamp fault"), { code: "EIO" }); }
          return lstat(file, options as never);
        }) as never);
        let error: unknown;
        try {
          if (shape === "outer") f.db.prepare(sql).get();
          else f.db.transaction(() => { if (shape === "nested") f.db.prepare(sql).get(); else try { f.db.prepare(sql).get(); } catch { /* The body goes on. */ } })();
        } catch (caught) { error = caught; }
        vi.restoreAllMocks();
        const stampFault = expect.objectContaining({ message: "fixture stamp fault" });
        if (shape === "caught") expect(failure(error)).toMatchObject({ code: "security_fence_pending", cause: stampFault });
        else if (statementFails) { expect(error).toBeInstanceOf(Error); expect((error as Error).message).toMatch(/malformed JSON/); expect((error as { code?: unknown }).code).not.toBe("security_fence_pending"); }
        else expect(failure(error)).toMatchObject({ code: "security_fence_pending", cause: stampFault });
        // Either way the fence latched: nothing more runs on this owner.
        expect(() => f.db.prepare("SELECT 1").get()).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
        f.close();
      }
    });
});

const journalFile = (path: string) => join(`${path}.restore`, "journal.json");
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
/**
 * A valid `verified` restore journal of `path`, as a finished restore leaves one: every field in the
 * journal schema's order, which `readJournal` checksums. `createdAt` and the manifest's application
 * version vary fields outside the status projection (operation, state and actor).
 */
function journalPayload(path: string, operationId: string, variant = 0): Record<string, unknown> {
  const identity = (kind: "file" | "directory") => ({ device: 1, inode: 1, kind, size: 0, sha256: sha256(kind) });
  return { formatVersion: 1, operationId, createdAt: `2026-12-17T00:00:0${variant}.000Z`, databasePath: path, attachmentDirectory: join(dirname(path), "attachments"),
    actor: { actorId: "local-admin", backupId: "fixture-backup", idempotencyKey: "fixture" }, sourceManifestHash: sha256("source"),
    manifest: { formatVersion: 1, applicationVersion: `0.0.${variant}-fixture`, createdAt: "2026-12-16T00:00:00.000Z",
      database: { file: "state.sqlite3", size: 0, sha256: sha256("database"), schemaVersion: 1 }, attachments: [] },
    previous: [null, null, null, null, null, null], staged: [identity("file"), identity("directory")], completed: 8, intent: null, state: "verified" };
}
/** Writes the journal privately in place, with its canonical checksum. */
function writeJournal(path: string, payload: Record<string, unknown>) {
  fs.mkdirSync(`${path}.restore`, { recursive: true, mode: 0o700 });
  writeFileSync(journalFile(path), JSON.stringify({ payload, sha256: sha256(JSON.stringify(payload)) }), { mode: 0o600 });
}

describe("the whole restore journal startup recovery revalidates", () => {
  it("refuses as changed a valid journal rewritten between the observation and the write with the same operation, state and actor", () => {
    const f = installation(), prepared = commitUnconfirmed(f), operationId = randomUUID();
    writeJournal(f.path, journalPayload(f.path, operationId));
    // The confirmed base names the finished restore, as the live owner's would after it.
    rewrite(f.path, payload => { payload.base!.restore = operationId; });
    const status = getOwnedRestoreStatus(f.path), bytes = readFileSync(witnessFile(f.path));
    expect(status).toEqual({ operationId, state: "verified", actor: { actorId: "local-admin", backupId: "fixture-backup", idempotencyKey: "fixture" } });
    atImageStamp(f.path, 2, () => writeJournal(f.path, journalPayload(f.path, operationId, 1)));
    const outcome = start(f.paths);
    vi.restoreAllMocks();
    // The rewrite is valid and its status projection is the same: only the whole journal shows it.
    expect(JSON.parse(readFileSync(journalFile(f.path), "utf8")).payload).toMatchObject({ createdAt: "2026-12-17T00:00:01.000Z", manifest: { applicationVersion: "0.0.1-fixture" } });
    expect(getOwnedRestoreStatus(f.path)).toEqual(status);
    expect(outcome).toEqual({ code: "security_fence_recovery_required", diagnostic: { phase: "recovery", reason: "changed", commit: "none" } });
    expect(readFileSync(witnessFile(f.path))).toEqual(bytes);
    expect(epochOf(f.path)).toBe(prepared.nextEpoch);
    // Unchanged since, the same journal lets the next start confirm the prepared E1 with its restore.
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch, restore: operationId });
  });
});

describe("a pending restore or upgrade outranks a witness file that cannot be read", () => {
  const UNREADABLE: Record<"missing" | "oversized" | "unsafe", (path: string) => void> = {
    missing: path => rmSync(witnessFile(path)),
    oversized: path => writeFileSync(witnessFile(path), "x".repeat(5000)),
    // Readable by others: the private reader refuses it, within the size bound.
    unsafe: path => fs.chmodSync(witnessFile(path), 0o644),
  };
  const PENDING: Record<"restore_pending" | "upgrade_pending", (path: string) => void> = {
    restore_pending: path => writeHandoff(path, "requested"),
    upgrade_pending: path => { const db = unmanagedFixtureDatabase(path); try { db.prepare("UPDATE upgrade_marker SET state='pending'").run(); } finally { db.close(); } },
  };
  const evidence = (path: string) => [witnessFile(path), handoffFile(path), path].map(file => existsSync(file) ? readFileSync(file) : null);
  const cases = Object.keys(UNREADABLE).flatMap(phase => Object.keys(PENDING).map(pending => [phase, pending] as [keyof typeof UNREADABLE, keyof typeof PENDING]));
  it.each(cases)("a %s witness under %s: the locked start and the mounted inspection name the pending operation and change nothing", (phase, pending) => {
    const f = installation();
    f.close();
    UNREADABLE[phase](f.path);
    // Control: nothing pending, the witness file's own refusal.
    expect(start(f.paths)).toEqual(refused(phase));
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ trusted: false, witness: { phase, reason: phase, recovery: "explicit" } });
    PENDING[pending](f.path);
    const before = evidence(f.path);
    const opened = opening(f.paths);
    expect(failure(opened)).toMatchObject({ code: "security_fence_recovery_required", diagnostic: { phase: "admission", reason: pending, commit: "none" } });
    // A refused read keeps its own failure as the cause.
    if (phase !== "missing") expect(failure(opened).cause).toBeInstanceOf(Error);
    expect(maintainSecurityFence(f.paths, { action: "inspect" })).toMatchObject({ trusted: false, code: "security_fence_recovery_required",
      witness: { phase, reason: pending, recovery: "explicit" } });
    expect(evidence(f.path)).toEqual(before);
  });
});

describe("an image stamp fault after the transaction's settlement", () => {
  /** Faults the first image stamp of `path` after a confirmed witness was published; returns the fault count. */
  function stampFaultAfterConfirmation(path: string) {
    const rename = fs.renameSync, lstat = fs.lstatSync;
    let armed = false, faults = 0;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const state = String(to) === witnessFile(path) ? envelopeOf(String(from)).payload.state : null;
      rename(from, to);
      if (state === "confirmed") armed = true;
    });
    vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean }) => {
      if (armed && String(file) === path && options?.bigint) { armed = false; faults++; throw Object.assign(new Error("fixture stamp fault"), { code: "EIO" }); }
      return lstat(file, options as never);
    }) as never);
    return () => faults;
  }
  const provider = (f: Installation, statements: string[]) => {
    const storage = f.store.authenticationProviderStorage();
    return storage.borrow(async () => {
      const connection = storage.createProviderConnection();
      try { for (const statement of statements) connection.prepare(statement).run([]); } finally { connection.close(); }
    });
  };
  const stampFault = expect.objectContaining({ message: "fixture stamp fault" });
  const latched = (f: Installation) => expect(() => f.db.prepare("SELECT 1").get()).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));

  it.each(["implicit", "transaction", "provider"] as const)("keeps the committed outcome of a %s write whose E1 was confirmed, latches, and a restart admits it", async shape => {
    const f = installation(), faults = stampFaultAfterConfirmation(f.path), id = `stamp-${shape}`;
    let error: unknown;
    try {
      if (shape === "implicit") f.db.prepare(principal(id)).run();
      else if (shape === "transaction") f.db.transaction(() => { f.db.prepare(AUDIT).run(); f.db.prepare(principal(id)).run(); })();
      else await provider(f, ["BEGIN IMMEDIATE", principal(id), "COMMIT"]);
    } catch (caught) { error = caught; }
    vi.restoreAllMocks();
    expect(faults()).toBe(1);
    expect(failure(error)).toEqual({ code: "security_fence_pending", diagnostic: { phase: "confirm", reason: "unreadable", commit: "committed" }, cause: stampFault });
    expect((error as { committed?: unknown }).committed).toBe(true);
    const confirmed = payloadOf(f.path);
    expect(confirmed).toMatchObject({ state: "confirmed" });
    latched(f);
    f.close();
    expect(rows(f.path, id)).toBe(1);
    expect(epochOf(f.path)).toBe(confirmed.epoch);
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toEqual(confirmed);
  });

  it.each(["propagated", "caught"] as const)("keeps the committed outcome of a COMMIT inside a transaction function whose stamp fails, %s by the body", shape => {
    const f = installation(), prototype = statementPrototype(), run = prototype.run as (...parameters: unknown[]) => unknown, lstat = fs.lstatSync;
    let armed = false, faults = 0;
    vi.spyOn(prototype, "run").mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
      const result = run.apply(this, parameters);
      if (this.source === "COMMIT") armed = true;
      return result;
    } as never);
    vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean }) => {
      if (armed && String(file) === f.path && options?.bigint) { armed = false; faults++; throw Object.assign(new Error("fixture stamp fault"), { code: "EIO" }); }
      return lstat(file, options as never);
    }) as never);
    let error: unknown;
    try {
      f.db.transaction(() => {
        f.db.prepare(principal("nested-commit")).run();
        if (shape === "propagated") f.db.prepare("COMMIT").run();
        else try { f.db.prepare("COMMIT").run(); } catch { /* The body goes on. */ }
      })();
    } catch (caught) { error = caught; }
    vi.restoreAllMocks();
    expect(faults).toBe(1);
    expect(failure(error)).toEqual({ code: "security_fence_pending", diagnostic: { phase: "commit", reason: "unreadable", commit: "committed" }, cause: stampFault });
    expect((error as { committed?: unknown }).committed).toBe(true);
    latched(f);
    f.close();
    // The latch confirmed nothing: the prepared E1 stays for startup recovery, which confirms it.
    const prepared = payloadOf(f.path);
    expect(prepared).toMatchObject({ format: 3, state: "prepared" });
    expect(rows(f.path, "nested-commit")).toBe(1);
    expect(epochOf(f.path)).toBe(prepared.nextEpoch);
    expect(start(f.paths)).toBe("admitted");
    expect(payloadOf(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
  });

  it("reports no commit for a proved rollback, nor for a read after a committed write", async () => {
    // A provider's ROLLBACK proved E0 and confirmed it; the stamp after it fails.
    const r = installation(), e0 = payloadOf(r.path).epoch, faults = stampFaultAfterConfirmation(r.path);
    let error: unknown;
    try { await provider(r, ["BEGIN IMMEDIATE", principal("rolled-back"), "ROLLBACK"]); } catch (caught) { error = caught; }
    vi.restoreAllMocks();
    expect(faults()).toBe(1);
    expect(failure(error)).toEqual({ code: "security_fence_pending", diagnostic: undefined, cause: stampFault });
    expect((error as { committed?: unknown }).committed).toBe(false);
    latched(r);
    r.close();
    expect(rows(r.path, "rolled-back")).toBe(0);
    expect(payloadOf(r.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    expect(start(r.paths)).toBe("admitted");

    // A committed write first, then a read whose stamp fails: the earlier commit is not this call's.
    const f = installation(), prototype = statementPrototype(), get = prototype.get as (...parameters: unknown[]) => unknown, lstat = fs.lstatSync;
    f.db.prepare(principal("committed-before")).run();
    const probe = "SELECT 'fixture stamp probe'";
    let armed = false;
    vi.spyOn(prototype, "get").mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
      if (this.source === probe) armed = true;
      return get.apply(this, parameters);
    } as never);
    vi.spyOn(fs, "lstatSync").mockImplementation(((file: fs.PathLike, options?: { bigint?: boolean }) => {
      if (armed && String(file) === f.path && options?.bigint) { armed = false; throw Object.assign(new Error("fixture stamp fault"), { code: "EIO" }); }
      return lstat(file, options as never);
    }) as never);
    error = undefined;
    try { f.db.prepare(probe).get(); } catch (caught) { error = caught; }
    vi.restoreAllMocks();
    expect(failure(error)).toEqual({ code: "security_fence_pending", diagnostic: undefined, cause: stampFault });
    expect((error as { committed?: unknown }).committed).toBe(false);
    latched(f);
    f.close();
    expect(rows(f.path, "committed-before")).toBe(1);
    expect(start(f.paths)).toBe("admitted");
  });
});
