// Trusted test preload of the cutover acceptance only: ends one installed `upgrade apply` by its own SIGKILL at one exact
// point before the pending witness. Production code has no hook, and `scripts/` is not in the package. The runtime starts
//
//   node --import <this file's URL> <packageRoot>/dist/cli/index.js --wtc-fixture-interruption=<point> upgrade apply
//     --expect <hash> --backup-dir <directory> --data-dir <data> --state-dir <state>
//
// in the instance's home, with a pipe as descriptor 3. Any other start is refused before the CLI runs. The flag is removed
// first, so the CLI parses what an ordinary run gets. Only functions in the memory of this process are wrapped: `node:fs`,
// or the prototype of the installed package's own driver. At the point, one JSON line goes to descriptor 3 and the process
// kills itself; nothing else is written or signalled. Node built-ins and the installed package only.
//   backup-copy: the driver reports that pages of the backup were copied and that pages remain. The CLI's own callback has
//     then run and its step size is unchanged. The driver's pages need not be in the file yet. A copy that ends without
//     such a report fails, so the command refuses its backup and upgrades nothing.
//   rehearsal-copy: the first write into the exclusively created private copy has returned.
//   rehearsal-transaction: the final audit row's statement is prepared, not run, in the open transaction on that copy.
// This shows a process that dies there, not a loss of power: what the process wrote stays written.
import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMainThread } from "node:worker_threads";

const FLAG = "--wtc-fixture-interruption=", POINTS = ["backup-copy", "rehearsal-copy", "rehearsal-transaction"];
const EVIDENCE = 3, DATABASE = "state.sqlite3";
/** The candidate copies its backup in pieces of this size. */
const COPY_BYTES = 64 * 1024;
const PROOF = "LC_WTC_CUTOVER_PROOF", VARIABLES = ["HOME", "LANG", PROOF, "NODE_ENV", "PATH", "TMPDIR"];
const HASH = /^[0-9a-f]{64}$/, UUID = "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const INSTANCE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,22}[A-Za-z0-9])?$/;
/** The staging directory of a backup of the released 0.2.0, whose schema is 49. */
const STAGING = new RegExp(`^\\.pre-upgrade-v49-${UUID}\\.partial-[A-Za-z0-9]{6}$`);
const FINAL_AUDIT = "INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('authentication.upgrade_applied','local-cli',?,?)";
const { closeSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync, writeSync } = fs;
const kill = process.kill.bind(process);

/** A refusal in fixed text, without a path or an argument. */
class Refusal extends Error {}
const check = (value, message) => { if (!value) throw new Refusal(`archive: interruption fixture ${message}`); };
const inside = (directory, path) => { const rest = relative(directory, path); return rest !== "" && rest.split("/")[0] !== ".." && !isAbsolute(rest); };
const canonical = path => isAbsolute(path) && realpathSync(path) === path;
function privateDirectory(path) {
  if (!canonical(path)) return false;
  const stat = lstatSync(path);
  return stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o777) === 0o700;
}
function regular(path) {
  if (!canonical(path)) return false;
  const stat = lstatSync(path);
  return stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid();
}
/** `look`, where a path that cannot be read is no such path. */
const holds = look => { try { return look(); } catch { return false; } };

/** The one command and its private instance, or a refusal. Reads only. */
function prepare() {
  check(process.platform === "linux" && isMainThread && isDeepStrictEqual(process.execArgv, ["--import", import.meta.url]), "was started another way");
  const [, cli, flag, ...args] = process.argv, point = POINTS.find(each => flag === `${FLAG}${each}`);
  const [, , , expect, , backups, , data, , state] = args;
  check(point && isDeepStrictEqual(args, ["upgrade", "apply", "--expect", expect, "--backup-dir", backups, "--data-dir", data, "--state-dir", state])
    && HASH.test(expect) && [backups, data, state].every(each => typeof each === "string"), "has another command");

  const base = dirname(data), instances = dirname(base), root = dirname(instances), home = join(base, "home"), database = join(data, DATABASE);
  check(data === join(base, "data") && state === join(base, "state") && INSTANCE.test(basename(base)) && basename(instances) === "instances"
    && holds(() => [root, instances, base, data, state, home].every(privateDirectory) && process.cwd() === home && regular(database)), "is not in a private instance");
  check(dirname(backups) === root && /^backup-[A-Za-z0-9]{6}$/.test(basename(backups))
    && holds(() => privateDirectory(backups) && readdirSync(backups).length === 0), "has no fresh backup directory");
  const { env } = process;
  check(isDeepStrictEqual(Object.keys(env).sort(), [...VARIABLES].sort()) && env.HOME === home && env.TMPDIR === home && env.LANG === "C.UTF-8"
    && env.NODE_ENV === "production" && new RegExp(`^${UUID}$`).test(env[PROOF]), "has another environment");

  const packageRoot = dirname(dirname(dirname(cli)));
  check(cli === join(packageRoot, "dist", "cli", "index.js") && inside(root, packageRoot) && !inside(instances, packageRoot) && !inside(backups, packageRoot)
    && holds(() => canonical(cli) && lstatSync(cli).isFile() && JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")).name === "worktree-control"
      // The package's own driver: without it, Node would look for one in the directories above.
      && lstatSync(join(packageRoot, "node_modules", "better-sqlite3", "package.json")).isFile()), "is not beside the installed CLI");
  // Node gives a child a socket for a pipe. Without one, the number belongs to something else or to nothing.
  // Asked with BigInts: Node 24 keeps the plain numbers of the last stat in one buffer, and while they describe a socket, its
  // module resolution stops before it follows links. `require` would then load the driver a second time, under a linked path.
  check(holds(() => fstatSync(EVIDENCE, { bigint: true }).isSocket()), "has no evidence descriptor");
  return { point, packageRoot, backups, database, scratch: join(`${database}.rehearsal`, DATABASE) };
}

function arm({ point, packageRoot, backups, database, scratch }) {
  /** The end of this process. It continues only when its evidence could not be written whole, and then fails. */
  const reach = numbers => {
    const line = Buffer.from(`${JSON.stringify({ pid: process.pid, point, ...numbers })}\n`);
    check(writeSync(EVIDENCE, line, 0, line.length) === line.length, "could not write its evidence");
    kill(process.pid, "SIGKILL");
    // No instruction of the CLI follows the point, however late the signal arrives.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  };

  if (point === "rehearsal-copy") {
    const { O_CREAT, O_EXCL, O_NOFOLLOW, O_WRONLY } = fs.constants;
    let copy = null;
    fs.openSync = function (path, flags, ...rest) {
      const descriptor = openSync(path, flags, ...rest);
      if (path === scratch && flags === (O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW)) copy = descriptor;
      return descriptor;
    };
    fs.closeSync = function (descriptor) {
      // The number may then name another file.
      if (descriptor === copy) copy = null;
      return closeSync(descriptor);
    };
    fs.writeSync = function (descriptor, ...rest) {
      const bytes = writeSync(descriptor, ...rest);
      if (descriptor !== copy || bytes <= 0) return bytes;
      const written = fstatSync(descriptor), named = lstatSync(scratch);
      check(written.dev === named.dev && written.ino === named.ino && written.size === bytes && bytes <= COPY_BYTES, "saw another write");
      reach({ bytes });
      return bytes;
    };
    syncBuiltinESMExports();
    return;
  }

  // The CLI's import is this same CommonJS module only under its canonical path: every evaluation of the driver makes a class
  // of its own, and functions wrapped on another one would never be called.
  const owner = join(packageRoot, "package.json");
  check(canonical(createRequire(owner).resolve("better-sqlite3")), "resolved the driver to another path than the CLI");
  const Database = createRequire(owner)("better-sqlite3");
  if (point === "backup-copy") {
    const backup = Database.prototype.backup;
    const staged = path => typeof path === "string" && basename(path) === DATABASE && dirname(dirname(path)) === backups && STAGING.test(basename(dirname(path)))
      && holds(() => privateDirectory(dirname(path)) && regular(path));
    Database.prototype.backup = function (destination, options) {
      if (this.name !== database || !this.readonly || typeof options?.progress !== "function" || !staged(destination)) return backup.call(this, destination, options);
      const { progress } = options;
      return backup.call(this, destination, { ...options, progress: state => {
        const rate = progress(state), { totalPages: total, remainingPages: remaining } = state;
        // The first report comes before any page is copied.
        if (Number.isSafeInteger(total) && Number.isSafeInteger(remaining) && remaining > 0 && remaining < total) reach({ total, remaining });
        return rate;
      } }).then(() => check(false, "saw no copy in progress"));
    };
    return;
  }
  const { prepare: statement } = Database.prototype;
  Database.prototype.prepare = function (source) {
    const prepared = statement.call(this, source);
    if (source === FINAL_AUDIT && this.name === scratch && this.inTransaction && !this.readonly) reach({});
    return prepared;
  };
}

try {
  const prepared = prepare();
  process.argv.splice(2, 1);
  arm(prepared);
} catch (error) {
  // Not thrown: Node would print this file's path, and a library's message may name another.
  try { writeSync(2, `${error instanceof Refusal ? error.message : "archive: interruption fixture could not be prepared"}\n`); } finally { process.exit(1); }
}
