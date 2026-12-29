import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveAppPaths } from "../../paths";
import { configureDurability } from "./database-validation";
import { SqliteStateStore } from "./sqlite-state-store";
import { SecurityFence, SecurityFenceError, securityFenceRoot } from "./security-fence";
import { acquireControllerLock } from "../../controller-lock";
import { hash } from "./security-fence-record";
import { createFencedDatabase, openStoreAt } from "./fixtures/released-schema";

/** Random 32-byte values to hand out before the real ones: an epoch generator that collides with E0 once. */
const forced = vi.hoisted(() => [] as Buffer[]);
vi.mock("node:crypto", async original => {
  const crypto = await original<typeof import("node:crypto")>();
  return { ...crypto, randomBytes: ((size: number, ...rest: unknown[]) => size === 32 && forced.length && rest.length === 0
    ? forced.shift()! : (crypto.randomBytes as (...parameters: unknown[]) => Buffer)(size, ...rest)) as unknown as typeof crypto.randomBytes };
});

/**
 * S1-2 and S1-3: one fresh epoch (E1) per explicit outer transaction at schema
 * 54. Every fenced row of the transaction writes E1, the witness is an
 * ordinary announcement from its first fenced effect, prepared immediately
 * before COMMIT and confirmed after it; a proved rollback confirms E0, and an
 * end the owner cannot prove leaves the announcement or preparation and
 * latches the fence. Synthetic databases only.
 */
const roots: string[] = [];
const closers: Array<() => void> = [];
afterEach(() => {
  vi.restoreAllMocks();
  forced.length = 0;
  for (const close of closers.splice(0).reverse()) { try { close(); } catch { /* A latched fence may refuse its own close. */ } }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function installation() {
  const root = mkdtempSync(join(tmpdir(), "transaction-epoch-")); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"));
  const store = new SqliteStateStore(paths.databasePath);
  let open = true;
  closers.push(() => { if (open) store.close(); });
  const path = join(realpathSync(dirname(paths.databasePath)), basename(paths.databasePath));
  const db = (store as unknown as { database: Database.Database }).database;
  return { paths, path, store, db, close: () => { open = false; store.close(); } };
}
/** The fence on its own raw connection of a closed store's database, to drive the owner directly. */
function attached() {
  const f = installation();
  f.close();
  const raw = new Database(f.path);
  closers.push(() => raw.close());
  configureDurability(raw);
  return { ...f, raw, fence: SecurityFence.attach(f.path, raw, false) };
}
const witnessFile = (path: string) => join(securityFenceRoot(path), "witness.json");
/** Replaces the witness with a well-formed one that differs from what the fence published (same size limits, same mode). */
function forgeWitness(path: string, change: (payload: { [key: string]: unknown }) => void) {
  const envelope = JSON.parse(readFileSync(witnessFile(path), "utf8")) as { payload: { [key: string]: unknown }; sha256: string };
  change(envelope.payload);
  envelope.sha256 = hash(envelope.payload);
  writeFileSync(witnessFile(path), JSON.stringify(envelope));
}
type WitnessView = { format: number; state: string; epoch: string; nextEpoch?: string; [field: string]: unknown };
/** The witness payload; an ordinary format-3 announcement or preparation shows its base epoch as `epoch`. */
const witness = (path: string): WitnessView => {
  const payload = (JSON.parse(readFileSync(join(securityFenceRoot(path), "witness.json"), "utf8")) as { payload: WitnessView & { base?: { epoch: string } } }).payload;
  return payload.format === 3 ? { ...payload, epoch: payload.base!.epoch } : payload;
};
const epoch = (db: Database.Database) => db.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").pluck().get() as string;
const principal = (id: string) => `INSERT INTO remote_principals(id,kind,status) VALUES('${id}','agent','active')`;
const ids = (db: Database.Database) => db.prepare("SELECT id FROM remote_principals WHERE id LIKE 'tx-%' ORDER BY id").pluck().all();
/** A temporary log of the checkpoint each inserted principal saw: the epoch its fence trigger wrote. */
const logEpochs = (db: Database.Database) => db.exec("CREATE TEMP TABLE seen(epoch TEXT); CREATE TEMP TRIGGER seen_principals AFTER INSERT ON main.remote_principals BEGIN INSERT INTO seen SELECT epoch FROM security_checkpoint; END");
const seen = (db: Database.Database) => db.prepare("SELECT epoch FROM seen ORDER BY rowid").pluck().all() as string[];
const refusal = (reason: string) => expect.objectContaining({ name: "FenceTransactionError", reason });
const ORPHAN = "INSERT INTO principal_credentials(id,principal_id,kind,label,token_prefix,verifier_hash,status,created_at) VALUES('tx-orphan','missing','agent_token','x','x',printf('%064d',0),'active','now')";
/** Every statement's run and get go through better-sqlite3's one Statement prototype; `fault` decides for the first `source`. */
function faultStatement(method: "run" | "get", source: string, fault: (call: () => unknown) => unknown) {
  const probe = new Database(":memory:");
  const prototype = Object.getPrototypeOf(probe.prepare("SELECT 1")) as Database.Statement;
  probe.close();
  const original = prototype[method] as (...parameters: unknown[]) => unknown;
  let armed = true;
  vi.spyOn(prototype, method).mockImplementation(function (this: Database.Statement, ...parameters: unknown[]) {
    if (armed && this.source === source) { armed = false; return fault(() => original.apply(this, parameters)); }
    return original.apply(this, parameters);
  } as never);
}
const faultRun = (source: string, fault: (run: () => unknown) => unknown) => faultStatement("run", source, fault);
const faultCommit = (fault: (commit: () => unknown) => unknown) => faultRun("COMMIT", fault);
/** The fence's own read of the checkpoint (a test reads it with other SQL). */
const CHECKPOINT = "SELECT installation,epoch FROM security_checkpoint WHERE singleton=1";
const committedRow = (path: string, id: string) => {
  const reader = new Database(path, { readonly: true });
  try { return reader.prepare("SELECT count(*) FROM remote_principals WHERE id=?").pluck().get(id); } finally { reader.close(); }
};
const pending = expect.objectContaining({ code: "security_fence_pending" });

describe("transaction epochs at schema 54", () => {
  it("gives every fenced row of one outer transaction the same fresh E1, pending until COMMIT, and the next transaction another", () => {
    const f = installation(), e0 = epoch(f.db);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    logEpochs(f.db);
    f.db.transaction(() => {
      f.db.prepare(principal("tx-a")).run();
      const e1 = epoch(f.db);
      expect(e1).not.toBe(e0);
      expect(witness(f.path)).toMatchObject({ format: 3, state: "announced", epoch: e0, nextEpoch: e1 });
      f.db.prepare(principal("tx-b")).run();
      f.db.prepare("UPDATE remote_principals SET status='revoked' WHERE id='tx-a'").run();
      f.db.prepare("DELETE FROM remote_principals WHERE id='tx-b'").run();
      expect(epoch(f.db)).toBe(e1);
    })();
    const [first, second] = seen(f.db);
    expect(first).toBe(second);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    expect(epoch(f.db)).toBe(first);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: first });
    // The next transaction chooses another epoch, never the committed one.
    f.db.prepare(principal("tx-c")).run();
    expect(seen(f.db)).toHaveLength(3);
    expect(seen(f.db)[2]).not.toBe(first);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: seen(f.db)[2] });
    expect(ids(f.db)).toEqual(["tx-a", "tx-c"]);
    // A transaction without a fenced effect publishes nothing and keeps the epoch.
    const before = epoch(f.db);
    f.db.transaction(() => { f.db.prepare("SELECT count(*) FROM remote_principals").get(); })();
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: before });
  });

  it("wraps a single write, a batch and a RETURNING write each in one owned transaction, and refuses mutating iterators", () => {
    const f = installation();
    logEpochs(f.db);
    f.db.exec(`${principal("tx-a")}; ${principal("tx-b")}`);
    expect(f.db.inTransaction).toBe(false);
    const batch = seen(f.db);
    expect(batch).toHaveLength(2);
    expect(batch[0]).toBe(batch[1]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: batch[0] });
    expect(f.db.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('tx-c','agent','active'),('tx-d','agent','active') RETURNING id").pluck().all()).toEqual(["tx-c", "tx-d"]);
    const returning = seen(f.db).slice(2);
    expect(returning[0]).toBe(returning[1]);
    expect(returning[0]).not.toBe(batch[0]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: returning[0] });
    expect(() => f.db.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('tx-e','agent','active') RETURNING id").iterate()).toThrow(/Mutating SQL iterators are unavailable/);
    expect(ids(f.db)).toEqual(["tx-a", "tx-b", "tx-c", "tx-d"]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
  });

  it("refuses a batch with transaction control before it runs, outside and inside a transaction", () => {
    const f = installation(), e0 = epoch(f.db);
    for (const source of [`${principal("tx-a")}; COMMIT`, `BEGIN; ${principal("tx-a")}`, "SAVEPOINT s", `${principal("tx-a")}; END`]) {
      expect(() => f.db.exec(source), source).toThrowError(refusal("batch_control"));
    }
    expect(ids(f.db)).toEqual([]);
    expect(f.db.inTransaction).toBe(false);
    f.db.transaction(() => {
      f.db.prepare(principal("tx-b")).run();
      expect(() => f.db.exec(`COMMIT; BEGIN; ${principal("tx-c")}`)).toThrowError(refusal("batch_control"));
      expect(f.db.inTransaction).toBe(true);
    })();
    expect(ids(f.db)).toEqual(["tx-b"]);
    expect(epoch(f.db)).not.toBe(e0);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
  });

  it("commits E0 when savepoints undid every fenced effect, and the outer E1 when some remain", () => {
    const f = installation(), e0 = epoch(f.db);
    f.db.transaction(() => {
      expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); expect(epoch(f.db)).not.toBe(e0); throw new Error("inner"); })()).toThrow("inner");
      expect(epoch(f.db)).toBe(e0);
      expect(witness(f.path).state).toBe("announced");
    })();
    expect(ids(f.db)).toEqual([]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });

    let outer = "";
    f.db.transaction(() => {
      f.db.prepare(principal("tx-b")).run();
      outer = epoch(f.db);
      expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-c")).run(); expect(epoch(f.db)).toBe(outer); throw new Error("inner"); })()).toThrow("inner");
      expect(epoch(f.db)).toBe(outer);
      f.db.transaction(() => { f.db.prepare(principal("tx-d")).run(); expect(epoch(f.db)).toBe(outer); })();
    })();
    expect(outer).not.toBe(e0);
    expect(ids(f.db)).toEqual(["tx-b", "tx-d"]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: outer });

    // A savepoint that undid the first fenced effect: a later row of the same transaction writes the same E1.
    let chosen = "";
    f.db.transaction(() => {
      expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-e")).run(); chosen = epoch(f.db); throw new Error("inner"); })()).toThrow("inner");
      expect(epoch(f.db)).toBe(outer);
      f.db.prepare(principal("tx-f")).run();
      expect(epoch(f.db)).toBe(chosen);
    })();
    expect(chosen).not.toBe(outer);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: chosen });
  });

  it("proves the rollback of a failing body or statement and confirms E0; a caught statement abort keeps the transaction and its one E1", () => {
    const f = installation(), e0 = epoch(f.db);
    expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); throw new Error("body"); })()).toThrow("body");
    expect(f.db.inTransaction).toBe(false);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    expect(epoch(f.db)).toBe(e0);
    // A promise is not a synchronous transaction result: it is refused and rolled back.
    expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); return Promise.resolve(); })()).toThrow(/cannot return a promise/);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    f.db.exec("CREATE TEMP TRIGGER abort_principals BEFORE INSERT ON main.remote_principals WHEN NEW.id='tx-abort' BEGIN SELECT RAISE(ABORT,'fixture abort'); END");
    expect(() => f.db.prepare(principal("tx-abort")).run()).toThrow(/fixture abort/);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    logEpochs(f.db);
    f.db.transaction(() => {
      f.db.prepare(principal("tx-b")).run();
      expect(() => f.db.prepare(principal("tx-abort")).run()).toThrow(/fixture abort/);
      expect(f.db.inTransaction).toBe(true);
      f.db.prepare(principal("tx-c")).run();
    })();
    expect(ids(f.db)).toEqual(["tx-b", "tx-c"]);
    const [b, c] = seen(f.db);
    expect(b).toBe(c);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: b });
  });

  it("confirms the checkpoint after INSERT OR IGNORE and RAISE(IGNORE), whether or not a row changed", () => {
    const f = installation();
    f.db.prepare(principal("tx-a")).run();
    const e1 = epoch(f.db);
    expect(f.db.prepare("INSERT OR IGNORE INTO remote_principals(id,kind,status) VALUES('tx-a','agent','active')").run().changes).toBe(0);
    // The BEFORE trigger ran before the conflict: the transaction announced and committed a new epoch.
    expect(epoch(f.db)).not.toBe(e1);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
    f.db.exec("CREATE TEMP TRIGGER ignore_principals BEFORE DELETE ON main.remote_principals BEGIN SELECT RAISE(IGNORE); END");
    expect(f.db.prepare("DELETE FROM remote_principals WHERE id='tx-a'").run().changes).toBe(0);
    expect(ids(f.db)).toEqual(["tx-a"]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
  });

  it("proves the rollback after a COMMIT that failed with the transaction still active, and confirms E0", () => {
    const f = installation(), e0 = epoch(f.db);
    // A deferred foreign key fails COMMIT; SQLite keeps the transaction open, and the owner rolls it back.
    expect(() => f.db.transaction(() => {
      f.db.pragma("defer_foreign_keys = ON");
      f.db.prepare(principal("tx-a")).run();
      f.db.prepare(ORPHAN).run();
    })()).toThrow(/FOREIGN KEY constraint failed/);
    expect(f.db.inTransaction).toBe(false);
    expect(ids(f.db)).toEqual([]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    // A COMMIT refused before it ran is the same proof.
    faultCommit(() => { throw new Error("fixture commit refused"); });
    expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-b")).run(); })()).toThrow("fixture commit refused");
    expect(f.db.inTransaction).toBe(false);
    expect(ids(f.db)).toEqual([]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    f.db.prepare(principal("tx-c")).run();
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
  });

  it("never proves a COMMIT that failed after the transaction ended: the prepared witness stays, and only a lock-holding start confirms it", () => {
    const f = installation(), e0 = epoch(f.db);
    faultCommit(commit => { commit(); throw new Error("fixture commit outcome lost"); });
    expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); })()).toThrowError(expect.objectContaining({
      code: "security_fence_pending", diagnostic: { phase: "commit", reason: "commit_unknown", commit: "unknown" } }));
    const prepared = witness(f.path);
    expect(prepared).toMatchObject({ format: 3, state: "prepared", epoch: e0 });
    expect(() => f.db.prepare("SELECT 1").get()).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
    vi.restoreAllMocks();
    f.close();
    // The transaction did commit. A store without the controller lock never recovers it.
    expect(() => new SqliteStateStore(f.paths.databasePath)).toThrowError(expect.objectContaining({ code: "security_fence_recovery_required" }));
    expect(witness(f.path)).toEqual(prepared);
    expect(committedRow(f.path, "tx-a")).toBe(1);
    // The start under the controller lock and the owner lock confirms exactly the prepared E1.
    const lock = acquireControllerLock(f.paths.controllerLockPath);
    try {
      const store = SqliteStateStore.open(f.paths.databasePath, lock);
      const db = (store as unknown as { database: Database.Database }).database;
      expect(epoch(db)).toBe(prepared.nextEpoch);
      expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: prepared.nextEpoch, policy: prepared.policy, owner: prepared.owner });
      store.close();
    } finally { lock.release(); }
  });

  it("runs a provider's BEGIN, writes, RETURNING and COMMIT under one E1, and allows only a rollback or a read after its COMMIT failed", async () => {
    const f = installation(), storage = f.store.authenticationProviderStorage(), e0 = epoch(f.db);
    logEpochs(f.db);
    await storage.borrow(async () => {
      const connection = storage.createProviderConnection();
      try {
        connection.prepare("BEGIN IMMEDIATE").run([]);
        connection.prepare(principal("tx-a")).run([]);
        expect(connection.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('tx-b','agent','active') RETURNING id").all([])).toEqual([{ id: "tx-b" }]);
        expect(witness(f.path).state).toBe("announced");
        connection.prepare("COMMIT").run([]);
      } finally { connection.close(); }
    });
    const [a, b] = seen(f.db);
    expect(a).toBe(b);
    expect(a).not.toBe(e0);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: a });
    // A provider write without BEGIN gets its own transaction.
    await storage.borrow(async () => {
      const connection = storage.createProviderConnection();
      try { connection.prepare(principal("tx-c")).run([]); } finally { connection.close(); }
    });
    expect(seen(f.db)[2]).not.toBe(a);
    const e1 = epoch(f.db);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e1 });
    // COMMIT fails on a deferred foreign key with the transaction still active.
    await storage.borrow(async () => {
      const connection = storage.createProviderConnection();
      try {
        connection.prepare("BEGIN IMMEDIATE").run([]);
        connection.prepare("PRAGMA defer_foreign_keys = ON").run([]);
        connection.prepare(principal("tx-d")).run([]);
        connection.prepare(ORPHAN).run([]);
        expect(() => connection.prepare("COMMIT").run([])).toThrow(/FOREIGN KEY constraint failed/);
        expect(() => connection.prepare(principal("tx-e")).run([])).toThrowError(refusal("commit_failed"));
        expect(() => connection.prepare("COMMIT").run([])).toThrowError(refusal("commit_failed"));
        expect(connection.prepare("SELECT count(*) AS n FROM remote_principals WHERE id='tx-d'").all([])).toEqual([{ n: 1 }]);
        connection.prepare("ROLLBACK").run([]);
      } finally { connection.close(); }
    });
    expect(ids(f.db)).toEqual(["tx-a", "tx-b", "tx-c"]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e1 });
  });
});

describe("the historical triggers below step 54", () => {
  it("keep one random epoch per row at an explicit target 53, announced and confirmed through the same owner", () => {
    const root = mkdtempSync(join(tmpdir(), "transaction-epoch-")); roots.push(root);
    const paths = resolveAppPaths(join(root, "data"));
    createFencedDatabase(paths.databasePath, 53);
    const store = openStoreAt(paths.databasePath, 53);
    closers.push(() => store.close());
    const db = (store as unknown as { database: Database.Database }).database;
    const path = join(realpathSync(dirname(paths.databasePath)), basename(paths.databasePath));
    logEpochs(db);
    db.transaction(() => { db.prepare(principal("tx-a")).run(); db.prepare(principal("tx-b")).run(); })();
    const [a, b] = seen(db);
    expect(a).not.toBe(b);
    expect(witness(path)).toMatchObject({ state: "confirmed", epoch: b });
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name='security_remote_principals_insert'").pluck().get()).toContain("worktree_security_pending()");
  });
});

describe("the transaction owner on its raw connection", () => {
  it("refuses a covered write outside an owned transaction in the trigger callback, and owns the same write through the fence", () => {
    const f = attached(), e0 = epoch(f.raw);
    expect(() => f.raw.prepare(principal("tx-raw")).run()).toThrowError(refusal("unowned"));
    f.raw.exec("BEGIN IMMEDIATE");
    expect(() => f.raw.prepare(principal("tx-raw")).run()).toThrowError(refusal("unowned"));
    f.raw.exec("ROLLBACK");
    expect(ids(f.raw)).toEqual([]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    f.fence.execute(() => f.raw.prepare(principal("tx-a")).run(), false);
    expect(ids(f.raw)).toEqual(["tx-a"]);
    expect(epoch(f.raw)).not.toBe(e0);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.raw) });
    // A transaction the owner did not open is refused at the next call, and the fence latches.
    f.raw.exec("BEGIN");
    expect(() => f.fence.execute(() => f.raw.prepare(principal("tx-b")).run(), false)).toThrowError(refusal("unowned"));
    f.raw.exec("ROLLBACK");
    expect(() => f.fence.execute(() => f.raw.prepare("SELECT 1").get(), true)).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
    expect(ids(f.raw)).toEqual(["tx-a"]);
  });

  it("never continues a transaction that ended inside its body: nothing more is written under its E1", () => {
    const f = attached(), e0 = epoch(f.raw);
    // Ended by the owner's observed ROLLBACK: proved by E0 and the base tuple.
    expect(() => f.fence.transaction("immediate", () => {
      f.fence.execute(() => f.raw.prepare(principal("tx-a")).run(), false);
      f.fence.execute(() => f.raw.prepare("ROLLBACK").run(), false, { kind: "statement", source: "ROLLBACK" });
      f.fence.execute(() => f.raw.prepare(principal("tx-b")).run(), false);
    })).toThrowError(refusal("ended"));
    expect(ids(f.raw)).toEqual([]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    // Ended by a ROLLBACK the owner did not observe: the exception that followed is no evidence, and the fence latches.
    expect(() => f.fence.transaction("immediate", () => {
      f.fence.execute(() => f.raw.prepare(principal("tx-a")).run(), false);
      f.raw.prepare("ROLLBACK").run();
      f.fence.execute(() => f.raw.prepare(principal("tx-b")).run(), false);
    })).toThrowError(pending);
    expect(ids(f.raw)).toEqual([]);
    expect(epoch(f.raw)).toBe(e0);
    expect(witness(f.path)).toMatchObject({ state: "announced", epoch: e0 });
    expect(() => f.fence.assert()).toThrowError(pending);
    // Ended by an unobserved COMMIT: the committed E1 cannot be proved a rollback, and the fence latches.
    const g = attached(), g0 = epoch(g.raw);
    expect(() => g.fence.transaction("immediate", () => {
      g.fence.execute(() => g.raw.prepare(principal("tx-c")).run(), false);
      g.raw.prepare("COMMIT").run();
      g.fence.execute(() => g.raw.prepare(principal("tx-d")).run(), false);
    })).toThrowError(pending);
    expect(ids(g.raw)).toEqual(["tx-c"]);
    // Never prepared: a restart refuses the announcement (`unprepared`), never recovers it.
    expect(witness(g.path)).toMatchObject({ state: "announced", epoch: g0 });
    expect(() => g.fence.assert()).toThrowError(pending);
  });

  it("latches an unobserved end of a body that returned normally, even when it was a rollback", () => {
    const f = attached(), e0 = epoch(f.raw);
    expect(() => f.fence.transaction("immediate", () => {
      f.fence.execute(() => f.raw.prepare(principal("tx-a")).run(), false);
      f.raw.prepare("ROLLBACK").run();
    })).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
    expect(ids(f.raw)).toEqual([]);
    expect(epoch(f.raw)).toBe(e0);
    expect(witness(f.path)).toMatchObject({ state: "announced", epoch: e0 });
    expect(() => f.fence.assert()).toThrowError(expect.objectContaining({ code: "security_fence_pending" }));
  });

  it("gives the maintenance transaction one E1 when armed and once, distinct from the observed E0, and refuses every write outside it", () => {
    const f = attached(), receipt = randomUUID(), e0 = epoch(f.raw);
    // Without a registered adapter nothing runs.
    let ran = false;
    expect(() => SecurityFence.maintenanceTransaction(f.raw, () => { ran = true; })).toThrowError(refusal("unowned"));
    expect(ran).toBe(false);
    SecurityFence.beginMaintenance(f.path, receipt, null, null);
    SecurityFence.registerMaintenanceObserver(f.path, f.raw, receipt);
    expect(() => f.raw.prepare(principal("tx-raw")).run()).toThrowError(refusal("unowned"));
    logEpochs(f.raw);
    // The generator offers E0 first: the adapter draws again.
    forced.push(Buffer.from(e0, "hex"));
    SecurityFence.maintenanceTransaction(f.raw, () => {
      f.raw.exec("BEGIN IMMEDIATE");
      f.raw.prepare(principal("tx-a")).run();
      f.raw.prepare(principal("tx-b")).run();
      f.raw.exec("COMMIT");
    });
    expect(forced).toEqual([]);
    const [a, b] = seen(f.raw);
    expect(a).toBe(b);
    expect(a).not.toBe(e0);
    expect(epoch(f.raw)).toBe(a);
    // Used once: neither a write nor a second maintenance transaction has an owner.
    expect(() => f.raw.prepare(principal("tx-c")).run()).toThrowError(refusal("unowned"));
    expect(() => SecurityFence.maintenanceTransaction(f.raw, () => undefined)).toThrowError(refusal("unowned"));
    expect(ids(f.raw)).toEqual(["tx-a", "tx-b"]);
  });
});

describe("the owner's failures inside one outer transaction", () => {
  it("chooses an E1 that differs from E0 even when the generator offers E0", () => {
    const f = installation(), e0 = epoch(f.db);
    forced.push(Buffer.from(e0, "hex"));
    f.db.prepare(principal("tx-a")).run();
    expect(forced).toEqual([]);
    expect(epoch(f.db)).not.toBe(e0);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
  });

  it("latches a failed ROLLBACK, even one that threw after the native rollback ended the transaction", () => {
    const f = installation(), e0 = epoch(f.db);
    faultRun("ROLLBACK", rollback => { rollback(); throw new Error("fixture rollback outcome lost"); });
    expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); throw new Error("body"); })()).toThrowError(pending);
    expect(f.db.inTransaction).toBe(false);
    expect(witness(f.path)).toMatchObject({ state: "announced", epoch: e0 });
    expect(() => f.db.prepare("SELECT 1").get()).toThrowError(pending);
    vi.restoreAllMocks();
    const reader = new Database(f.path, { readonly: true });
    try { expect(reader.prepare("SELECT count(*) FROM remote_principals WHERE id='tx-a'").pluck().get()).toBe(0); } finally { reader.close(); }
  });

  it("latches a failed ROLLBACK on the raw owner too, whether it threw before or after the transaction ended", () => {
    for (const after of [false, true]) {
      const f = attached(), e0 = epoch(f.raw);
      faultRun("ROLLBACK", rollback => { if (after) rollback(); throw new Error("fixture rollback refused"); });
      expect(() => f.fence.transaction("immediate", () => { f.fence.execute(() => f.raw.prepare(principal("tx-a")).run(), false); throw new Error("body"); }))
        .toThrowError(pending);
      vi.restoreAllMocks();
      expect(f.raw.inTransaction).toBe(!after);
      expect(witness(f.path)).toMatchObject({ state: "announced", epoch: e0 });
      expect(() => f.fence.assert()).toThrowError(pending);
      if (!after) f.raw.exec("ROLLBACK");
    }
  });

  it("tells its observer once the code of a ROLLBACK the driver refused, and nothing a failure makes up about itself", () => {
    const secret = "/fixture/secret", refuse = () => { throw new Error(secret); };
    for (const [name, failure, causeCode] of [
      ["a driver code", Object.assign(new Error(secret), { code: "SQLITE_IOERR" }), "SQLITE_IOERR"],
      ["a code outside the list", Object.assign(new Error(secret), { code: secret }), null],
      ["accessors", Object.defineProperties(new Error(secret), { code: { get: refuse }, cause: { get: refuse } }), null],
      ["a forged refusal", Object.assign(new SecurityFenceError("security_fence_pending"), { code: secret, diagnostic: { phase: secret, reason: "constructor", commit: {} }, cause: { code: secret } }), null],
      ["a proxy", new Proxy(new Error(secret), { getPrototypeOf: refuse, getOwnPropertyDescriptor: refuse, get: refuse }), null],
    ] as const) {
      const f = attached(), told: unknown[] = [];
      f.fence.observe((state, latch) => { told.push([state, latch]); });
      const run = (source: string) => f.fence.execute(() => f.raw.prepare(source).run(), false, { kind: "statement", source });
      run("BEGIN IMMEDIATE"); run(principal("tx-a"));
      // Not a spy: Vitest runs `instanceof` on what a spy threw, which fires the trap of the proxy and replaces the failure.
      const prototype = Object.getPrototypeOf(f.raw.prepare("SELECT 1")) as { run: (...parameters: unknown[]) => unknown }, original = prototype.run;
      prototype.run = function (this: Database.Statement, ...parameters: unknown[]) {
        if (this.source === "ROLLBACK") throw failure;
        return original.apply(this, parameters);
      };
      let thrown: unknown;
      try { run("ROLLBACK"); } catch (caught) { thrown = caught; } finally { prototype.run = original; }
      // The caller still gets the failure itself.
      expect(thrown === failure, name).toBe(true);
      expect(() => f.fence.assert(), name).toThrowError(pending);
      expect(told, name).toEqual([["latched", { code: null, phase: null, reason: null, commit: null, causeCode, outOfSpace: false, since: expect.any(String) }]]);
      f.raw.exec("ROLLBACK");
    }
  });

  it("fails the outer call after a caught nested COMMIT failure: nothing later commits, the transaction is rolled back and E0 proved", () => {
    const f = installation(), e0 = epoch(f.db);
    expect(() => f.db.transaction(() => {
      f.db.pragma("defer_foreign_keys = ON");
      f.db.prepare(principal("tx-a")).run();
      f.db.prepare(ORPHAN).run();
      expect(() => f.db.prepare("COMMIT").run()).toThrow(/FOREIGN KEY constraint failed/);
      expect(f.db.inTransaction).toBe(true);
      expect(() => f.db.prepare(principal("tx-b")).run()).toThrowError(refusal("commit_failed"));
      expect(() => f.db.prepare("COMMIT").run()).toThrowError(refusal("commit_failed"));
      return "caught";
    })()).toThrowError(refusal("commit_failed"));
    expect(f.db.inTransaction).toBe(false);
    expect(ids(f.db)).toEqual([]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
    f.db.prepare(principal("tx-c")).run();
    expect(ids(f.db)).toEqual(["tx-c"]);
    expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
  });

  it("fails the outer call after a caught publication failure: no later statement runs, nothing commits, and the fence stays latched", () => {
    const f = installation(), e0 = epoch(f.db);
    f.db.exec("CREATE TEMP TABLE scratch(x)");
    expect(() => f.db.transaction(() => {
      // An unrecognised entry in the witness directory makes the pending publication refuse.
      writeFileSync(join(securityFenceRoot(f.path), "stray"), "x");
      expect(() => f.db.prepare(principal("tx-a")).run()).toThrowError(pending);
      expect(() => f.db.prepare("INSERT INTO scratch VALUES(1)").run()).toThrowError(pending);
      expect(() => f.db.prepare("SELECT 1").get()).toThrowError(pending);
      return "caught";
    })()).toThrowError(pending);
    expect(f.db.inTransaction).toBe(false);
    expect(() => f.db.prepare("SELECT 1").get()).toThrowError(pending);
    const reader = new Database(f.path, { readonly: true });
    try {
      expect(reader.prepare("SELECT count(*) FROM remote_principals WHERE id='tx-a'").pluck().get()).toBe(0);
      expect(reader.prepare("SELECT epoch FROM security_checkpoint").pluck().get()).toBe(e0);
    } finally { reader.close(); }
  });

  it("confirms a savepoint-restored or rolled-back E0 only with the live witness binding: a replaced witness latches", () => {
    for (const end of ["savepoint", "rollback"] as const) {
      const f = installation(), e0 = epoch(f.db), base = readFileSync(witnessFile(f.path));
      const run = () => f.db.transaction(() => {
        expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); throw new Error("inner"); })()).toThrow("inner");
        expect(epoch(f.db)).toBe(e0);
        // A well-formed witness this fence did not publish last: the confirmed one for E0, in place of the announcement.
        writeFileSync(witnessFile(f.path), base);
        if (end === "rollback") throw new Error("body");
      })();
      expect(run).toThrowError(pending);
      expect(f.db.inTransaction).toBe(false);
      expect(() => f.db.prepare("SELECT 1").get()).toThrowError(pending);
      const reader = new Database(f.path, { readonly: true });
      try { expect(reader.prepare("SELECT count(*) FROM remote_principals WHERE id='tx-a'").pluck().get()).toBe(0); } finally { reader.close(); }
    }
  });

  it("latches when its one checkpoint read after the end fails, even though a later read would show E0", () => {
    for (const end of ["savepoint", "rollback", "control"] as const) {
      const f = installation(), e0 = epoch(f.db);
      const run = () => f.db.transaction(() => {
        expect(() => f.db.transaction(() => { f.db.prepare(principal("tx-a")).run(); throw new Error("inner"); })()).toThrow("inner");
        expect(epoch(f.db)).toBe(e0);
        // The fence's next read of the checkpoint (after COMMIT or the owner's ROLLBACK) fails once.
        if (end !== "control") faultStatement("get", CHECKPOINT, () => { throw new Error("fixture checkpoint read failed"); });
        if (end === "rollback") throw new Error("body");
      })();
      if (end === "control") {
        run();
        expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e0 });
        f.db.prepare(principal("tx-b")).run();
        expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: epoch(f.db) });
        continue;
      }
      // The outcome is unproved: no known commit, the announcement stays and the fence latches. At the
      // savepoint end the failed read is the preparation's, before COMMIT: the owner rolls back instead.
      expect(run).toThrowError(expect.objectContaining({ code: "security_fence_pending", committed: false,
        diagnostic: end === "savepoint" ? { phase: "prepare", reason: "unreadable", commit: "not_committed" } : { phase: "confirm", reason: "unreadable", commit: "not_committed" } }));
      vi.restoreAllMocks();
      expect(f.db.inTransaction).toBe(false);
      expect(witness(f.path)).toMatchObject({ state: "announced", epoch: e0 });
      expect(() => f.db.prepare("SELECT 1").get()).toThrowError(pending);
      expect(witness(f.path)).toMatchObject({ state: "announced", epoch: e0 });
      // The database holds E0; only the failed read stood between it and a confirmation.
      const reader = new Database(f.path, { readonly: true });
      try { expect(reader.prepare("SELECT epoch FROM security_checkpoint").pluck().get()).toBe(e0); } finally { reader.close(); }
      expect(committedRow(f.path, "tx-a")).toBe(0);
    }
  });

  it("prepares and confirms a committed E1 only over the witness it published: a missing or substituted one is left as it is and latches", () => {
    for (const when of ["before commit", "after commit"] as const) {
      for (const change of ["missing", "substituted", "control"] as const) {
        const f = installation(), e0 = epoch(f.db), base = readFileSync(witnessFile(f.path));
        let e1 = "", substituted: Buffer | null = null;
        const replace = () => {
          if (change === "missing") rmSync(witnessFile(f.path));
          // A well-formed witness this fence did not publish, which would otherwise describe the commit.
          if (change === "substituted") {
            writeFileSync(witnessFile(f.path), base);
            forgeWitness(f.path, payload => { payload.epoch = e1; });
            substituted = readFileSync(witnessFile(f.path));
          }
        };
        if (when === "after commit") faultCommit(commit => { const result = commit(); expect(witness(f.path).state).toBe("prepared"); replace(); return result; });
        const run = () => f.db.transaction(() => {
          f.db.prepare(principal("tx-a")).run();
          e1 = epoch(f.db);
          expect(witness(f.path)).toMatchObject({ state: "announced", epoch: e0 });
          if (when === "before commit") replace();
        })();
        if (change === "control") {
          run();
          expect(e1).not.toBe(e0);
          expect(witness(f.path)).toMatchObject({ state: "confirmed", epoch: e1 });
          expect(committedRow(f.path, "tx-a")).toBe(1);
          vi.restoreAllMocks();
          continue;
        }
        // Before COMMIT the preparation refuses and the owner rolls back; after it the commit is known and its
        // confirmation is not. Either way nothing was published over the foreign or missing evidence.
        expect(run).toThrowError(when === "before commit"
          ? expect.objectContaining({ code: "security_fence_pending", committed: false, diagnostic: { phase: "prepare", reason: "witness_changed", commit: "not_committed" } })
          : expect.objectContaining({ code: "security_fence_pending", committed: true, diagnostic: { phase: "confirm", reason: "witness_changed", commit: "committed" } }));
        vi.restoreAllMocks();
        expect(f.db.inTransaction).toBe(false);
        if (change === "missing") expect(existsSync(witnessFile(f.path))).toBe(false);
        else expect(readFileSync(witnessFile(f.path))).toEqual(substituted);
        expect(() => f.db.prepare("SELECT 1").get()).toThrowError(pending);
        if (change === "missing") expect(existsSync(witnessFile(f.path))).toBe(false);
        else expect(readFileSync(witnessFile(f.path))).toEqual(substituted);
        expect(e1).not.toBe(e0);
        expect(committedRow(f.path, "tx-a")).toBe(when === "before commit" ? 0 : 1);
      }
    }
  });

  it("refuses a checkpoint that is neither E0 nor the transaction's E1, in the ordinary and the maintenance owner", () => {
    const other = "f".repeat(64);
    const f = installation();
    expect(() => f.db.transaction(() => {
      f.db.prepare(principal("tx-a")).run();
      f.db.prepare(`UPDATE security_checkpoint SET epoch='${other}' WHERE singleton=1`).run();
      f.db.prepare(principal("tx-b")).run();
    })()).toThrowError(expect.objectContaining({ code: "security_fence_recovery_required" }));
    expect(f.db.inTransaction).toBe(false);
    expect(() => f.db.prepare("SELECT 1").get()).toThrowError(pending);

    const g = attached(), receipt = randomUUID();
    SecurityFence.beginMaintenance(g.path, receipt, null, null);
    SecurityFence.registerMaintenanceObserver(g.path, g.raw, receipt);
    expect(() => SecurityFence.maintenanceTransaction(g.raw, () => {
      g.raw.exec("BEGIN IMMEDIATE");
      g.raw.prepare(principal("tx-a")).run();
      g.raw.prepare(`UPDATE security_checkpoint SET epoch='${other}' WHERE singleton=1`).run();
      g.raw.prepare(principal("tx-b")).run();
    })).toThrowError(expect.objectContaining({ code: "security_fence_recovery_required" }));
    expect(g.raw.inTransaction).toBe(true);
    g.raw.exec("ROLLBACK");
    expect(ids(g.raw)).toEqual([]);
  });
});
