// Trusted fixture preload only (installed-artifact acceptance, S1-3, S1-4 and the D2b-2 shutdown carryover): arm
// one test-only fault in one installed CLI process. Production code has no hook. The parent runs the installed CLI
// itself as the Node entry point and preloads this module only in a faulted child:
//
//   node --import <this file's URL> <packageRoot>/dist/cli/index.js --wtc-fixture-fence-fault=<JSON> ...cliArgs
//
// This module removes its fixture-only argument from process.argv before the CLI's own module runs, so
// the CLI parses exactly the arguments an uninstrumented run gets. It patches `node:fs` and the installed
// better-sqlite3 (loaded from the installed package, never this repository) before the CLI loads them.
// Node built-ins and the installed package only: the CI acceptance job has no repository node_modules.
//
// fixture JSON: { packageRoot, evidence, fault, idempotencyKey?, title? }; no secrets.
//   fault "lost-confirmation": a TEMP trigger on this process's own writable connection (never persisted)
//     observes exactly one transition, the completion of `idempotencyKey` (its operation_idempotency record
//     from `started` to `completed`), and only arms the fault: it writes nothing. The schema 55 fence
//     triggers on operation_idempotency alone make that completion an owned fenced transaction (S1-4): the
//     fence announces and prepares its E1 and COMMITs; the publication of the confirmed witness that follows
//     fails once, before its rename. A missing table trigger would leave nothing to announce, and the
//     parent's assertions of a prepared E1 would fail.
//   fault "kill-after-announcement": SIGKILL this process right after the rename that publishes the first
//     announced witness, before the fsync of the witness directory that follows that rename. Where the
//     command's own work stood at that moment is not inferred here: the parent proves from the database
//     that nothing committed (the checkpoint stayed at E0 and the settings row is unchanged).
//   fault "shutdown-after-content": the orderly owner shutdown between the content transaction of a retained
//     knowledge.create_thread and its completion. The first `INSERT INTO knowledge_threads` prepared inside a
//     transaction on this process's writable connection queues one microtask; the statement is unchanged.
//     The microtask runs once that synchronous effect phase has returned, so after its COMMIT and the fence's
//     settlement, and before the runner's completion, which needs later admission continuations. It only
//     reads, on the owning connection: no open transaction, the `idempotencyKey` record still `started`, and
//     exactly one thread titled `title` with one `created` history row. Only then does it emit SIGTERM
//     in-process, which invokes the owner's own registered handler exactly as a delivered signal would. It
//     writes, repairs and signals nothing else; the parent sends no signal and waits for the process to exit.
// `evidence` receives one JSON line per fault step that actually ran, so the parent can prove it hit.
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { join } from "node:path";

const FLAG = "--wtc-fixture-fence-fault=";
if (typeof process.argv[2] !== "string" || !process.argv[2].startsWith(FLAG)) throw new Error("Fixture fault input missing.");
const input = JSON.parse(process.argv[2].slice(FLAG.length));
process.argv.splice(2, 1);
if (!["lost-confirmation", "kill-after-announcement", "shutdown-after-content"].includes(input.fault)) throw new Error("Unknown fixture fault.");
if (typeof input.packageRoot !== "string" || typeof input.evidence !== "string") throw new Error("Fixture paths.");
// Only the installed CLI of the named package may run under this preload.
if (fs.realpathSync(process.argv[1]) !== fs.realpathSync(join(input.packageRoot, "dist/cli/index.js"))) throw new Error("Fixture entry point is not the installed CLI.");
const append = fs.appendFileSync, rename = fs.renameSync, read = fs.readFileSync;
const record = entry => append(input.evidence, `${JSON.stringify({ pid: process.pid, ...entry })}\n`, { mode: 0o600 });
const WITNESS = "/state.sqlite3.security/witness.json";
const stateOf = path => { try { return JSON.parse(read(path, "utf8")).payload.state; } catch { return null; } };

let armed = false, fired = 0;
fs.renameSync = function renameSync(from, to) {
  if (!String(to).endsWith(WITNESS)) return rename(from, to);
  const state = stateOf(from);
  if (input.fault === "lost-confirmation" && armed && state === "confirmed") {
    armed = false; fired++;
    record({ fault: input.fault, publication: state, renamed: false });
    throw Object.assign(new Error("Fixture: the confirmed witness publication failed."), { code: "EIO" });
  }
  rename(from, to);
  if (input.fault === "kill-after-announcement" && state === "announced" && fired === 0) {
    // Renamed into place; the witness directory's fsync has not run yet.
    fired++;
    record({ fault: input.fault, publication: state, renamed: true });
    process.kill(process.pid, "SIGKILL");
  }
};
syncBuiltinESMExports();

if (input.fault === "lost-confirmation") {
  if (typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.idempotencyKey)) throw new Error("Fixture idempotency key.");
  // The installed package's own driver: the CLI's import resolves to this same CommonJS module.
  const Database = createRequire(join(input.packageRoot, "package.json"))("better-sqlite3");
  const prepare = Database.prototype.prepare, installed = new WeakSet();
  Database.prototype.prepare = function (source) {
    // Installed lazily on the controller's writable connection, at its first reservation of a key.
    if (!installed.has(this) && !this.readonly && String(this.name).endsWith("/state.sqlite3") && /^\s*INSERT INTO operation_idempotency\b/.test(source)) {
      installed.add(this);
      this.function("wtc_fixture_arm_lost_confirmation", { deterministic: false }, () => {
        armed = true;
        record({ fault: input.fault, armed: true });
        return 1;
      });
      // Observation only: the body selects the arming function and changes no row.
      prepare.call(this, `CREATE TEMP TRIGGER wtc_fixture_lost_confirmation AFTER UPDATE OF state ON operation_idempotency
        WHEN NEW.state='completed' AND OLD.state='started' AND NEW.idempotency_key='${input.idempotencyKey}'
        BEGIN SELECT wtc_fixture_arm_lost_confirmation(); END`).run();
      record({ fault: input.fault, trigger: "temp" });
    }
    return prepare.call(this, source);
  };
}

if (input.fault === "shutdown-after-content") {
  if (typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(input.idempotencyKey)) throw new Error("Fixture idempotency key.");
  if (typeof input.title !== "string" || input.title.length < 1 || input.title.length > 200) throw new Error("Fixture thread title.");
  const Database = createRequire(join(input.packageRoot, "package.json"))("better-sqlite3");
  const prepare = Database.prototype.prepare;
  const listeners = () => ({ sigterm: process.listenerCount("SIGTERM"), sigint: process.listenerCount("SIGINT") });
  let scheduled = false;
  // Reads only, with the driver's own prepare on the owning connection; nothing here writes or repairs.
  const afterContent = database => {
    const all = (source, ...values) => prepare.call(database, source).all(...values);
    const committed = !database.inTransaction;
    const states = all("SELECT state FROM operation_idempotency WHERE idempotency_key=? AND operation_id='knowledge.create_thread'", input.idempotencyKey).map(row => row.state);
    const threads = all("SELECT id FROM knowledge_threads WHERE title=?", input.title).map(row => row.id);
    const created = threads.length === 1
      ? Number(all("SELECT count(*) AS n FROM knowledge_history WHERE record_kind='thread' AND record_id=? AND operation='created'", threads[0])[0].n) : 0;
    const before = listeners();
    record({ fault: input.fault, committed, record: states, threads: threads.length, created, ...before });
    // Fail closed: any other observation emits nothing, and the parent's evidence assertion fails.
    if (!committed || states.length !== 1 || states[0] !== "started" || threads.length !== 1 || created !== 1 || before.sigterm < 1) return;
    process.emit("SIGTERM", "SIGTERM");
    record({ fault: input.fault, emitted: "SIGTERM", ...listeners() });
  };
  Database.prototype.prepare = function (source) {
    if (!scheduled && this.inTransaction && !this.readonly && String(this.name).endsWith("/state.sqlite3") && /^\s*INSERT INTO knowledge_threads\b/.test(source)) {
      scheduled = true;
      const database = this;
      queueMicrotask(() => afterContent(database));
    }
    return prepare.call(this, source);
  };
}
