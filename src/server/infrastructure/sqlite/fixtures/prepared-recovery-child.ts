/**
 * S1-3 crash child: one ordinary write (or one startup recovery) that the
 * process SIGKILLs itself at a named publication or COMMIT boundary. Test-only
 * fault placement patches `node:fs` and the driver's Statement prototype in
 * this process; production code has no hook. Arguments: database path,
 * controller lock path, edge, and the write's path (`core` or `provider`).
 *
 * Edges of the write: `announced` (after the announcement's rename),
 * `prepared-before-rename`, `prepared` (after its rename, before COMMIT),
 * `commit` (after COMMIT returned, before the confirmation), `confirmed`
 * (after the confirmation's rename). Edges of a startup recovery of an
 * existing prepared E1: `recovery-before-rename`, `recovery-after-rename`.
 */
import { createRequire, syncBuiltinESMExports } from "node:module";
const require = createRequire(import.meta.url), fs = require("node:fs") as typeof import("node:fs");
const [databasePath, controllerLockPath, edge, path] = process.argv.slice(2) as [string, string, string, "core" | "provider" | undefined];
const witness = `${databasePath}.security/witness.json`;
const crash = (): never => { fs.writeSync(1, "crash-boundary\n"); process.kill(process.pid, "SIGKILL"); throw new Error("unreachable"); };
const rename = fs.renameSync;
fs.renameSync = ((from: string, to: string) => {
  const state = String(to) === witness ? (JSON.parse(fs.readFileSync(from, "utf8")) as { payload: { state: string } }).payload.state : null;
  if (state === "prepared" && edge === "prepared-before-rename") crash();
  if (state === "confirmed" && edge === "recovery-before-rename") crash();
  rename(from, to);
  if (state === "announced" && edge === "announced") crash();
  if (state === "prepared" && edge === "prepared") crash();
  if (state === "confirmed" && (edge === "confirmed" || edge === "recovery-after-rename")) crash();
}) as typeof fs.renameSync;
syncBuiltinESMExports();
const { acquireControllerLock } = await import("../../../controller-lock");
const { SqliteStateStore } = await import("../sqlite-state-store");
const lock = acquireControllerLock(controllerLockPath);
const store = SqliteStateStore.open(databasePath, lock);
if (edge.startsWith("recovery-")) { fs.writeSync(1, "recovered-without-crash\n"); process.exit(3); }
// Armed only after the opening, whose own schema transaction also ends with COMMIT.
if (edge === "commit") {
  const Database = require("better-sqlite3") as typeof import("better-sqlite3");
  const probe = new Database(":memory:"), prototype = Object.getPrototypeOf(probe.prepare("SELECT 1")) as { run: (...parameters: unknown[]) => unknown };
  probe.close();
  const run = prototype.run;
  prototype.run = function (this: { source: string }, ...parameters: unknown[]) { const result = run.apply(this, parameters); if (this.source === "COMMIT") crash(); return result; };
}
const REVOKE = "INSERT INTO remote_principals(id,kind,status) VALUES('child-revoked','agent','revoked')";
if (path === "provider") {
  const storage = store.authenticationProviderStorage();
  await storage.borrow(async () => {
    const connection = storage.createProviderConnection();
    connection.prepare("BEGIN IMMEDIATE").run([]);
    connection.prepare(REVOKE).run([]);
    connection.prepare("COMMIT").run([]);
    connection.close();
  });
} else {
  const database = (store as unknown as { database: import("better-sqlite3").Database }).database;
  database.transaction(() => { database.prepare(REVOKE).run(); })();
}
fs.writeSync(1, "finished-without-crash\n");
process.exit(4);
