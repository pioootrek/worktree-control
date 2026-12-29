// test-tier: heavy (durable SQLite stores)
import * as fs from "node:fs";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths, type AppPaths } from "@/server/paths";
import { acquireControllerLock } from "@/server/controller-lock";
import { SqliteStateStore } from "@/server/infrastructure/sqlite/sqlite-state-store";
import { SecurityFenceError, securityFenceRoot } from "@/server/infrastructure/sqlite/security-fence";
import { OPERATION_IDEMPOTENCY_LIMITS } from "@/server/infrastructure/sqlite/operation-idempotency-queries";
import { initializeOperationRetention } from "./operation-retention";
import { maintainSecurityFence } from "./security-maintenance";
import { applyUpgrade, inspectUpgrade } from "./upgrade-maintenance";
import { ownedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import type { IdempotencyRecord, IdempotencyStore } from "@/server/modules/operations";
import { createWorld } from "@/server/modules/operations/operations-fixture";
import { OperationRunner, type RunResult } from "@/server/modules/operations/runner";
import { admittedWrite, HISTORICAL_DENIAL, key, projectA, RECORD_ANSWERS, REGISTRATION } from "@/server/modules/operations/runner-fixture";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/**
 * S1-4: the idempotency table under the security fence (step 55), through the
 * real controller start, the real retention and the real runner on synthetic,
 * file-backed installations. Every idempotency write is one owned outer
 * transaction with its own E1, so:
 *
 * - a completion whose confirmation was lost leaves an uncertain first answer
 *   and a prepared E1; the latch refuses the immediate repair to `unknown`,
 *   and only the locked start confirms the E1, after which the authorized
 *   retry replays without running the effect again;
 * - an earlier image of the same file, put back after a key was acknowledged,
 *   refuses at every opening (the explicit restore and quarantine keep their
 *   own invalidation, covered in `operation-retention.recovery.test.ts`);
 * - started evidence whose write was not confirmed stays `unknown` after the
 *   restart, behind the authorization and denial checks;
 * - each write that changes rows publishes exactly one announcement,
 *   preparation and confirmation, inside one admitted participant; reads,
 *   replays and writes that change nothing publish nothing, and the restart
 *   repair and the reservation sweep are one transaction each.
 */
const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const close of closers.splice(0).reverse()) { try { close(); } catch { /* A latched owner may refuse its own close. */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function installation(): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "idempotency-fence-"));
  roots.push(root);
  return resolveAppPaths(join(root, "data"), join(root, "state"));
}

type Payload = { format: number; state: string; epoch?: string; nextEpoch?: string };
const witnessFile = (canonical: string) => join(securityFenceRoot(canonical), "witness.json");
const payloadOf = (canonical: string) => (JSON.parse(readFileSync(witnessFile(canonical), "utf8")) as { payload: Payload }).payload;
const reader = <T>(path: string, read: (db: Database.Database) => T): T => {
  const db = new Database(path, { readonly: true, fileMustExist: true });
  try { return read(db); } finally { db.close(); }
};
const epochOf = (path: string) => reader(path, db => db.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get() as string);
const rowOf = (path: string, idempotencyKey: string) => reader(path, db =>
  db.prepare("SELECT state,expires_at FROM operation_idempotency WHERE idempotency_key=?").get(idempotencyKey) as { state: string; expires_at: number | null } | undefined);
const refusal = (error: unknown) => ({ code: (error as { code?: unknown }).code, diagnostic: (error as { diagnostic?: unknown }).diagnostic });
const refused = (reason: string) => ({ code: "security_fence_recovery_required", diagnostic: { phase: "admission", reason, commit: "none" } });

/**
 * The witness publications (each `renameSync` onto the witness file, by the
 * state it publishes) and an optional one-shot fault: once `armed`, the next
 * publication of `fail` throws EIO before it lands.
 */
function publications(canonical: () => string) {
  const log: string[] = [];
  const fault = { fail: null as null | "prepared" | "confirmed", armed: false, fired: 0 };
  const rename = fs.renameSync;
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) === witnessFile(canonical())) {
      const { payload } = JSON.parse(readFileSync(String(from), "utf8")) as { payload: Payload };
      if (fault.armed && payload.state === fault.fail) {
        fault.armed = false; fault.fired++;
        throw Object.assign(new Error("EIO: injected witness publication failure"), { code: "EIO" });
      }
      log.push(payload.state);
    }
    return rename(from, to);
  });
  return { log, fault, take: () => log.splice(0) };
}

/** The controller's ordinary start (its lock, then `SqliteStateStore.open`), the retention and the runner. */
async function owner(paths: AppPaths, world: ReturnType<typeof createWorld>) {
  const lock = acquireControllerLock(paths.controllerLockPath);
  let store: SqliteStateStore;
  try { store = SqliteStateStore.open(paths.databasePath, lock); } catch (error) { lock.release(); throw error; }
  let open = true;
  const close = () => { if (!open) return; open = false; try { store.close(); } finally { lock.release(); } };
  closers.push(close);
  const repaired: unknown[] = [];
  const retention = await initializeOperationRetention({ store, now: () => world.clock.now, logs: { controller: (event, details) => { if (event === "operations.retention_repaired") repaired.push(details); } } });
  if (!retention) throw new Error("retention unavailable");
  const runner = new OperationRunner({ ...world.runtime({ idempotency: retention.idempotency, fingerprintKey: retention.fingerprintKey }), admission: store.admission });
  return { store, runner, idempotency: retention.idempotency, database: ownedFixtureDatabase(store), repaired, close };
}
type Owner = Awaited<ReturnType<typeof owner>>;
/** The start's refusal as its public code and bounded diagnostic, or "opened". */
function startRefusal(paths: AppPaths): unknown {
  const lock = acquireControllerLock(paths.controllerLockPath);
  try { SqliteStateStore.open(paths.databasePath, lock).close(); return "opened"; }
  catch (error) { return refusal(error); }
  finally { lock.release(); }
}
function unlockedRefusal(paths: AppPaths): unknown {
  try { new SqliteStateStore(paths.databasePath).close(); return "opened"; } catch (error) { return refusal(error); }
}

/**
 * Every store write of `owner` as [what, outcome, publications during it, admitted
 * participants during it]. A write that changed rows publishes one triple; the
 * participant count proves the write did not re-enter admission.
 */
function writes(target: Owner, published: ReturnType<typeof publications>) {
  const log: Array<{ write: string; outcome: string; published: string[]; active: number }> = [];
  const store = target.idempotency as IdempotencyStore;
  const wrap = <A extends unknown[]>(name: "put" | "release", label: (...args: A) => string) => {
    const original = (store[name] as unknown as (...args: A) => void).bind(store);
    vi.spyOn(store, name).mockImplementation(((...args: A) => {
      const before = published.log.length, active = target.store.admissionSnapshot().coreActive;
      let outcome = "ok";
      try { original(...args); }
      catch (error) { outcome = error instanceof SecurityFenceError ? String(error.code) : "other"; throw error; }
      finally { log.push({ write: label(...args), outcome, published: published.log.slice(before), active }); }
    }) as never);
  };
  wrap<[unknown, IdempotencyRecord]>("put", (_key, record) => record.state);
  wrap<[unknown, string]>("release", () => "release");
  return log;
}
const TRIPLE = ["announced", "prepared", "confirmed"];
const fresh = (n: number) => ({ ok: true, value: { value: n }, replayed: false });
const replay = (n: number) => ({ ok: true, value: { value: n }, replayed: true });
const summary = (result: RunResult<unknown>) => result.ok ? (result.replayed ? "replay" : "fresh") : `${result.error.category}/${result.error.reason}/${result.error.effect}`;

/** An installation with one human operator of project A, on the wall clock (the explicit recovery uses it). */
function scene() {
  const paths = installation();
  const world = createWorld({ now: Date.now() });
  world.resolver.addProject(projectA).put(REGISTRATION, projectA);
  const alice = world.human("alice");
  const grant = () => world.grants.grant({ accountId: alice.id, role: "operator", scope: { kind: "project", projectId: projectA } });
  grant();
  return { paths, world, alice, grant };
}
/** Arms the publication fault at the first change of an idempotency row to `state`, on the owner's own connection. */
function armAt(target: Owner, state: "started" | "completed", published: ReturnType<typeof publications>, fail: "prepared" | "confirmed") {
  published.fault.fail = fail;
  target.database.function("test_arm_publication", () => { published.fault.armed = true; return 0; });
  target.database.exec(`CREATE TEMP TRIGGER arm_publication AFTER UPDATE OF state ON main.operation_idempotency
    WHEN NEW.state='${state}' BEGIN SELECT test_arm_publication(); END`);
}

describe("a lost confirmation of a committed completion", () => {
  it("answers uncertainly, the latch refuses the repair, and only the locked start's confirmation lets the authorized retry replay once without re-execution", async () => {
    const { paths, world, alice, grant } = scene();
    let canonical = "";
    const published = publications(() => canonical);
    const first = await owner(paths, world);
    canonical = first.store.canonicalDatabasePath;
    const stored = writes(first, published);
    armAt(first, "completed", published, "confirmed");
    const { operation, counts } = admittedWrite(world);
    const answer = await first.runner.run(operation, alice.context, { n: 1 }, key("k-1"));
    // The first answer is uncertain: the completion committed, but its acknowledgement was lost.
    expect(answer).toMatchObject({ ok: false, error: { category: "unavailable", reason: "finalization_unconfirmed", effect: "cleanup_unconfirmed" } });
    expect(published.fault.fired).toBe(1);
    expect(counts.runs).toBe(1);
    // The runner's immediate repair to `unknown` meets the latch and changes nothing.
    expect(stored.map(each => [each.write, each.outcome])).toEqual([
      ["reserved", "ok"], ["started", "ok"], ["completed", "security_fence_pending"], ["unknown", expect.stringMatching(/^security_fence_/)]]);
    expect(stored.slice(0, 2).map(each => each.published)).toEqual([TRIPLE, TRIPLE]);
    expect(stored[3]!.published).toEqual([]);
    expect(stored.map(each => each.active)).toEqual([1, 1, 1, 1]);
    first.close();
    const prepared = payloadOf(canonical);
    expect(prepared.state).toBe("prepared");
    expect(epochOf(canonical)).toBe(prepared.nextEpoch);
    const completed = rowOf(canonical, "k-1")!;
    expect(completed).toEqual({ state: "completed", expires_at: world.clock.now + OPERATION_IDEMPOTENCY_LIMITS.horizonMs });
    // An opening without the controller lock never recovers and changes nothing.
    const witness = readFileSync(witnessFile(canonical));
    expect(unlockedRefusal(paths)).toEqual(refused("unrecovered"));
    expect(readFileSync(witnessFile(canonical))).toEqual(witness);
    // The locked start confirms exactly the prepared E1; the repair finds nothing to change.
    published.take();
    const second = await owner(paths, world);
    expect(published.take()).toEqual(["confirmed"]);
    expect(payloadOf(canonical)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch });
    expect(second.repaired).toEqual([]);
    const retried = writes(second, published);
    // The authorized retry replays, twice, without running the effect or writing.
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toEqual(replay(1));
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toEqual(replay(1));
    expect(counts.runs).toBe(1);
    // A different input is a conflict, and a caller who lost the project is denied before any replay.
    expect(await second.runner.run(operation, alice.context, { n: 2 }, key("k-1"))).toMatchObject({ ok: false, error: { category: "conflict", reason: "idempotency_conflict" } });
    world.grants.revokeAll(alice.id);
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toEqual({ ok: false, error: HISTORICAL_DENIAL });
    grant();
    world.verifier.revoke("provider_session", alice.credentialId);
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toMatchObject({ ok: false, error: { category: "unauthenticated" } });
    expect(counts.runs).toBe(1);
    expect(retried).toEqual([]);
    expect(published.log).toEqual([]);
    // Neither the recovery nor the replays moved the record's expiry.
    expect(rowOf(canonical, "k-1")).toEqual(completed);
  }, 30_000);
});

describe("a disk that was full while an attempt ended", () => {
  /** From the write of `state` on, no witness can be written until `space` is called. */
  function fill(target: Owner, canonical: string, state: IdempotencyRecord["state"]) {
    const open = fs.openSync, put = target.idempotency.put.bind(target.idempotency);
    let full = false;
    const files = vi.spyOn(fs, "openSync").mockImplementation((path, ...rest) => {
      if (full && String(path).startsWith(join(securityFenceRoot(canonical), ".journal-"))) throw Object.assign(new Error("fixture: no space"), { code: "ENOSPC" });
      return open(path, ...rest);
    });
    const puts = vi.spyOn(target.idempotency, "put").mockImplementation((idempotencyKey, record) => { if (record.state === state) full = true; put(idempotencyKey, record); });
    return { space: () => { files.mockRestore(); puts.mockRestore(); } };
  }
  const unavailable = { ok: false, error: { category: "unavailable", status: 503, reason: "database_unavailable", retry: "retry", effect: "not_started" } };

  it("an attempt that never began gives its key back in the same process, and the key then runs once", async () => {
    const { paths, world, alice } = scene();
    // Past the commit point only: a declared handler starts before its commit is refused.
    let effects = 0;
    const { operation } = admittedWrite(world, { after: () => { effects++; } });
    const target = await owner(paths, world), canonical = target.store.canonicalDatabasePath;
    const disk = fill(target, canonical, "started");
    const run = (n = 1) => target.runner.run(operation, alice.context, { n }, key("k-1"));
    expect(await run()).toEqual(unavailable);
    // Its reservation could not be removed. While the disk is full the key's next use says so, not that a request runs.
    expect(rowOf(canonical, "k-1")).toMatchObject({ state: "reserved" });
    expect(await run()).toEqual(unavailable);
    expect(effects).toBe(0);
    disk.space();
    expect(await run()).toEqual(fresh(1));
    expect(await run()).toEqual(replay(1));
    expect(effects).toBe(1);
    expect(rowOf(canonical, "k-1")).toMatchObject({ state: "completed" });
  }, 30_000);

  it("an attempt whose effect ran is reported as unknown in the same process, never run again", async () => {
    const { paths, world, alice } = scene(), { operation, counts } = admittedWrite(world);
    const target = await owner(paths, world), canonical = target.store.canonicalDatabasePath;
    const disk = fill(target, canonical, "completed");
    const run = () => target.runner.run(operation, alice.context, { n: 1 }, key("k-1"));
    expect(await run()).toMatchObject({ ok: false, error: { reason: "finalization_unconfirmed" } });
    expect(rowOf(canonical, "k-1")).toEqual({ state: "started", expires_at: null });
    disk.space();
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await run()).toMatchObject({ ok: false, error: { category: "outcome_unknown", reason: "previous_attempt_outcome_unknown" } });
    }
    expect(counts.runs).toBe(1);
    // The record the restart's repair would have left.
    expect(rowOf(canonical, "k-1")).toEqual({ state: "unknown", expires_at: world.clock.now + OPERATION_IDEMPOTENCY_LIMITS.horizonMs });
  }, 30_000);
});

describe("a write before the effect whose COMMIT has no known outcome", () => {
  /** The COMMIT of the first write of `state`, once, ends as `end` makes it and then throws what `end` returns. */
  function loseCommit(target: Owner, state: IdempotencyRecord["state"], end: (run: (source?: string) => unknown) => Error) {
    const probe = new Database(":memory:"), prototype = Object.getPrototypeOf(probe.prepare("SELECT 1")) as Database.Statement;
    probe.close();
    const run = prototype.run as (...parameters: unknown[]) => unknown, put = target.idempotency.put.bind(target.idempotency);
    const fault = { armed: false, fired: 0 };
    vi.spyOn(prototype, "run").mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
      if (!fault.armed || this.source !== "COMMIT") return run.apply(this, parameters);
      fault.armed = false; fault.fired++;
      throw end(source => run.apply(source === undefined ? this : this.database.prepare(source), []));
    } as never);
    vi.spyOn(target.idempotency, "put").mockImplementation((idempotencyKey, record) => { if (record.state === state && fault.fired === 0) fault.armed = true; put(idempotencyKey, record); });
    return fault;
  }
  const refusedAs = (retry: "retry" | "none") => ({ ok: false, error: { category: "unavailable", status: 503, reason: "database_unavailable", retry, effect: "not_started" } });
  /** `runs` counts entries into the handler, `effects` only what is past its commit point. */
  function counted(world: ReturnType<typeof createWorld>) {
    const seen = { effects: 0 }, { operation, counts } = admittedWrite(world, { after: () => { seen.effects++; } });
    return { operation, counts, seen };
  }

  it("a reservation that did commit: no retry is offered, and after the restart the same key runs once", async () => {
    const { paths, world, alice } = scene(), { operation, counts, seen } = counted(world);
    const first = await owner(paths, world), canonical = first.store.canonicalDatabasePath;
    const fault = loseCommit(first, "reserved", run => { run(); return new Error("fixture commit outcome lost"); });
    const attempt = (target: Owner) => target.runner.run(operation, alice.context, { n: 1 }, key("k-1"));
    expect(await attempt(first)).toEqual(refusedAs("none"));
    expect(fault.fired).toBe(1);
    expect(rowOf(canonical, "k-1")).toEqual({ state: "reserved", expires_at: null });
    // The latch refuses the next request before it writes anything: that refusal is certain, and may be repeated.
    expect(await attempt(first)).toEqual(refusedAs("retry"));
    expect(counts.runs).toBe(0);
    first.close();
    const second = await owner(paths, world);
    expect(second.repaired).toEqual([{ deletedExpired: 0, convertedForeign: 0, deletedReserved: 1, convertedStarted: 0 }]);
    expect(await attempt(second)).toEqual(fresh(1));
    expect(await attempt(second)).toEqual(replay(1));
    expect([counts.runs, seen.effects]).toEqual([1, 1]);
  }, 30_000);

  it("a reservation a full disk rolled back: no retry is offered, and the same key runs once in the same process", async () => {
    const { paths, world, alice } = scene(), { operation, counts, seen } = counted(world);
    const target = await owner(paths, world), canonical = target.store.canonicalDatabasePath;
    const fault = loseCommit(target, "reserved", run => { run("ROLLBACK"); return Object.assign(new Error("fixture: no space"), { code: "SQLITE_FULL" }); });
    const attempt = () => target.runner.run(operation, alice.context, { n: 1 }, key("k-1"));
    expect(await attempt()).toEqual(refusedAs("none"));
    expect(fault.fired).toBe(1);
    expect(counts.runs).toBe(0);
    expect(rowOf(canonical, "k-1")).toBeUndefined();
    expect(await attempt()).toEqual(fresh(1));
    expect(await attempt()).toEqual(replay(1));
    expect([counts.runs, seen.effects]).toEqual([1, 1]);
  }, 30_000);

  it("a started record that did commit: no retry is offered, and after the restart the same key is an unknown outcome, never a second run", async () => {
    const { paths, world, alice } = scene(), { operation, counts, seen } = counted(world);
    const first = await owner(paths, world), canonical = first.store.canonicalDatabasePath;
    const fault = loseCommit(first, "started", run => { run(); return new Error("fixture commit outcome lost"); });
    const attempt = (target: Owner) => target.runner.run(operation, alice.context, { n: 1 }, key("k-1"));
    expect(await attempt(first)).toEqual(refusedAs("none"));
    expect(fault.fired).toBe(1);
    expect(rowOf(canonical, "k-1")).toEqual({ state: "started", expires_at: null });
    first.close();
    const second = await owner(paths, world);
    expect(second.repaired).toEqual([{ deletedExpired: 0, convertedForeign: 0, deletedReserved: 0, convertedStarted: 1 }]);
    expect(await attempt(second)).toEqual({ ok: false, error: RECORD_ANSWERS.unknown });
    // The handler was entered once and stopped at its commit point.
    expect([counts.runs, seen.effects]).toEqual([1, 0]);
  }, 30_000);
});

describe("an earlier image of the same file after an acknowledged key", () => {
  it.each(["main file", "main file and WAL"] as const)("refuses at every opening when the %s is put back", async image => {
    const { paths, world, alice } = scene();
    const { operation, counts } = admittedWrite(world);
    const first = await owner(paths, world);
    const canonical = first.store.canonicalDatabasePath;
    expect(await first.runner.run(operation, alice.context, { n: 0 }, key("k-0"))).toEqual(fresh(0));
    let saved: { main: Buffer; wal: Buffer | null; epoch: string };
    let second: Owner;
    if (image === "main file") {
      first.close();
      expect(fs.existsSync(`${canonical}-wal`) && fs.statSync(`${canonical}-wal`).size > 0).toBe(false);
      saved = { main: readFileSync(canonical), wal: null, epoch: epochOf(canonical) };
      second = await owner(paths, world);
    } else {
      // The image while the owner is open, between two transactions: the main file and its WAL.
      // Only the next key's idempotency writes follow it.
      saved = { main: readFileSync(canonical), wal: readFileSync(`${canonical}-wal`), epoch: epochOf(canonical) };
      expect(saved.wal!.length).toBeGreaterThan(0);
      second = first;
    }
    const before = saved.epoch;
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toEqual(fresh(1));
    second.close();
    const acknowledged = payloadOf(canonical);
    expect(acknowledged.state).toBe("confirmed");
    expect(acknowledged.epoch).not.toBe(before);
    expect(rowOf(canonical, "k-1")?.state).toBe("completed");
    const witness = readFileSync(witnessFile(canonical));
    for (const sidecar of ["-wal", "-shm"]) rmSync(`${canonical}${sidecar}`, { force: true });
    writeFileSync(canonical, saved.main);
    if (saved.wal) writeFileSync(`${canonical}-wal`, saved.wal);
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(startRefusal(paths)).toEqual(refused("epoch"));
      expect(unlockedRefusal(paths)).toEqual(refused("epoch"));
    }
    expect(readFileSync(witnessFile(canonical))).toEqual(witness);
    // The refused image is the earlier one: the acknowledged key is gone from it.
    const raw = new Database(canonical);
    raw.function("worktree_security_pending", () => 0);
    try {
      expect(raw.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get()).toBe(before);
      expect(raw.prepare("SELECT idempotency_key,state FROM operation_idempotency ORDER BY idempotency_key").all()).toEqual([{ idempotency_key: "k-0", state: "completed" }]);
    } finally { raw.close(); }
    expect(counts.runs).toBe(2);
  }, 30_000);
});

describe("incomplete started evidence", () => {
  it("stays unknown after the locked start confirms a started write whose confirmation was lost; denial still comes first", async () => {
    const { paths, world, alice, grant } = scene();
    let canonical = "";
    const published = publications(() => canonical);
    const first = await owner(paths, world);
    canonical = first.store.canonicalDatabasePath;
    const stored = writes(first, published);
    armAt(first, "started", published, "confirmed");
    const { operation, counts } = admittedWrite(world);
    expect(summary(await first.runner.run(operation, alice.context, { n: 1 }, key("k-1")))).toBe("unavailable/database_unavailable/not_started");
    // A declared commit point writes `started` from inside the handler: the handler ran, its commit() failed.
    expect(counts.runs).toBe(1);
    // The owner's release of its attempt meets the latch.
    expect(stored.map(each => [each.write, each.outcome])).toEqual([["reserved", "ok"], ["started", "security_fence_pending"], ["release", expect.stringMatching(/^security_fence_/)]]);
    first.close();
    expect(payloadOf(canonical).state).toBe("prepared");
    expect(rowOf(canonical, "k-1")).toEqual({ state: "started", expires_at: null });
    published.take();
    world.clock.now += 1_000;
    const second = await owner(paths, world);
    // The recovery's confirmation, then the repair: one transaction for its conversion.
    expect(published.take()).toEqual(["confirmed", ...TRIPLE]);
    expect(second.repaired).toEqual([{ deletedExpired: 0, convertedForeign: 0, deletedReserved: 0, convertedStarted: 1 }]);
    expect(rowOf(canonical, "k-1")).toEqual({ state: "unknown", expires_at: world.clock.now + OPERATION_IDEMPOTENCY_LIMITS.horizonMs });
    world.grants.revokeAll(alice.id);
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toEqual({ ok: false, error: HISTORICAL_DENIAL });
    grant();
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toEqual({ ok: false, error: RECORD_ANSWERS.unknown });
    expect(counts.runs).toBe(1);
    expect(published.log).toEqual([]);
  }, 30_000);

  it("stays unknown when the completion's preparation could not be published: the start refuses, and the explicit recovery invalidates", async () => {
    const { paths, world, alice } = scene();
    let canonical = "";
    const published = publications(() => canonical);
    const first = await owner(paths, world);
    canonical = first.store.canonicalDatabasePath;
    const stored = writes(first, published);
    armAt(first, "completed", published, "prepared");
    const { operation, counts } = admittedWrite(world);
    const answer = await first.runner.run(operation, alice.context, { n: 1 }, key("k-1"));
    expect(answer).toMatchObject({ ok: false, error: { category: "unavailable", reason: "finalization_unconfirmed", effect: "cleanup_unconfirmed" } });
    expect(stored.map(each => each.write)).toEqual(["reserved", "started", "completed", "unknown"]);
    expect(stored.slice(2).map(each => each.outcome)).toEqual([expect.stringMatching(/^security_fence_/), expect.stringMatching(/^security_fence_/)]);
    expect(counts.runs).toBe(1);
    first.close();
    // Nothing committed: the record is the started evidence, and the witness an unprepared announcement.
    expect(payloadOf(canonical).state).toBe("announced");
    expect(rowOf(canonical, "k-1")?.state).toBe("started");
    expect(startRefusal(paths)).toEqual(refused("unprepared"));
    vi.restoreAllMocks();
    const status = maintainSecurityFence(paths, { action: "inspect" });
    maintainSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "token" });
    const inspection = inspectUpgrade(paths);
    await applyUpgrade(paths, { expect: inspection.planHash! }, { directory: join(paths.dataDirectory, "..", "maintenance"), applicationVersion: "test" });
    const second = await owner(paths, world);
    expect(rowOf(canonical, "k-1")?.state).toBe("unknown");
    expect(await second.runner.run(operation, alice.context, { n: 1 }, key("k-1"))).toEqual({ ok: false, error: RECORD_ANSWERS.unknown });
    expect(counts.runs).toBe(1);
  }, 30_000);
});

describe("publications of the natural idempotency writes", () => {
  it("publish one triple per changing write inside one admitted participant, none for reads, replays or unchanged writes", async () => {
    const { paths, world, alice } = scene();
    let canonical = "";
    const published = publications(() => canonical);
    const first = await owner(paths, world);
    canonical = first.store.canonicalDatabasePath;
    const stored = writes(first, published);
    const plain = admittedWrite(world);
    const unknown = admittedWrite(world, { after: () => { throw new Error("effect failed /secret"); } });
    const refusedBefore = admittedWrite(world, { before: () => { throw new Error("refused before commit /secret"); } });
    expect(await first.runner.run(plain.operation, alice.context, { n: 1 }, key("k-1"))).toEqual(fresh(1));
    expect(await first.runner.run(plain.operation, alice.context, { n: 1 }, key("k-1"))).toEqual(replay(1));
    expect(summary(await first.runner.run(plain.operation, alice.context, { n: 2 }, key("k-1")))).toBe("conflict/idempotency_conflict/not_started");
    expect(summary(await first.runner.run(unknown.operation, alice.context, { n: 1 }, key("k-2")))).toBe("outcome_unknown/effect_interrupted/unknown");
    expect(summary(await first.runner.run(refusedBefore.operation, alice.context, { n: 1 }, key("k-3")))).toBe("internal/unexpected_failure/not_started");
    // A refusal before the declared commit point never wrote `started`: the reservation is given back.
    expect(stored.map(each => each.write)).toEqual(["reserved", "started", "completed", "reserved", "started", "unknown", "reserved", "release"]);
    for (const each of stored) expect(each).toMatchObject({ outcome: "ok", published: TRIPLE, active: 1 });
    expect(published.take()).toEqual(stored.flatMap(() => TRIPLE));
    // A release of an attempt that no longer holds its key changes nothing and publishes nothing.
    await first.store.admission.run(() => first.idempotency.release({ operationId: "fixture.admitted_write", principal: "operator", idempotencyKey: "k-9" }, "attempt-none"));
    expect(stored.at(-1)).toMatchObject({ write: "release", outcome: "ok", published: [] });

    // Many records written outside the runner, in one owned transaction: one triple.
    const now = world.clock.now;
    const template = first.database.prepare("SELECT principal,key_id,fingerprint,resources_json FROM operation_idempotency WHERE idempotency_key='k-1'").get() as Record<string, string>;
    const bulk = (database: Database.Database, prefix: string, count: number, state: string, expires: number | null) => database.prepare(`WITH RECURSIVE n(i) AS
        (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO operation_idempotency(operation_id,principal,idempotency_key,attempt,key_id,fingerprint,state,resources_json,result_json,transitions_json,
        charged_bytes,created_at,updated_at,expires_at)
      SELECT 'fixture.bulk',?,?||i,'attempt-'||i,?,?,?,?,NULL,NULL,100,?,?,? FROM n`)
      .run(count, template.principal, prefix, template.key_id, template.fingerprint, state, template.resources_json, now - 10, now - 10, expires);
    first.database.transaction(() => {
      bulk(first.database, "expired-", 150, "unknown", now - 1);
      bulk(first.database, "started-", 30, "started", null);
      bulk(first.database, "reserved-", 20, "reserved", null);
    }).immediate();
    expect(published.take()).toEqual(TRIPLE);
    first.close();

    // The restart repair converts and deletes them all in one transaction.
    published.take();
    const second = await owner(paths, world);
    expect(second.repaired).toEqual([{ deletedExpired: 150, convertedForeign: 0, deletedReserved: 20, convertedStarted: 30 }]);
    expect(published.take()).toEqual(TRIPLE);
    const after = writes(second, published);
    // A reservation sweeps at most its bound of expired records, in its own one transaction.
    second.database.transaction(() => { bulk(second.database, "expired-", 150, "unknown", now - 1); }).immediate();
    published.take();
    expect(await second.runner.run(plain.operation, alice.context, { n: 4 }, key("k-4"))).toEqual(fresh(4));
    expect(after.map(each => [each.write, each.published])).toEqual([["reserved", TRIPLE], ["started", TRIPLE], ["completed", TRIPLE]]);
    expect(second.database.prepare("SELECT count(*) FROM operation_idempotency WHERE idempotency_key LIKE 'expired-%'").pluck().get())
      .toBe(150 - OPERATION_IDEMPOTENCY_LIMITS.sweep);
    second.close();

    // The next start deletes the rest in one transaction; a start that finds nothing to repair writes nothing.
    published.take();
    const third = await owner(paths, world);
    expect(third.repaired).toEqual([{ deletedExpired: 150 - OPERATION_IDEMPOTENCY_LIMITS.sweep, convertedForeign: 0, deletedReserved: 0, convertedStarted: 0 }]);
    expect(published.take()).toEqual(TRIPLE);
    third.close();
    const fourth = await owner(paths, world);
    expect(fourth.repaired).toEqual([]);
    expect(published.take()).toEqual([]);
    fourth.close();
    expect(epochOf(canonical)).toBe(payloadOf(canonical).epoch);
  }, 30_000);
});
