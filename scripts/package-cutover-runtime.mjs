// The installed CLIs of the cutover acceptance: released versions, the last provisional build and the candidate, on
// private synthetic instances. An instance only moves forward: once a package has run on it, no older one does, except in a
// refusal probe on a clone and after one verified return: 0.2.0 may go on where the candidate was only inspected and
// interrupted before it wrote any file of the release.
// The candidate's upgrade can be killed at one of three fixed points. A test-only preload does that inside the child, and
// only to the child: nothing here signals a process to interrupt it, and no caller chooses the preload or its options.
// Command output goes to the caller only. Every message thrown here is fixed text without output, paths or arguments.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { constants, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, rmdir } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PROCESS_CLEANUP_UNCONFIRMED, safeFailure } from "./package-archive-baselines.mjs";
import { installedSqlite } from "./package-install.mjs";

const COMMAND_MS = 120_000, READY_MS = 60_000, STOP_MS = 15_000, KILL_MS = 5_000;
/** How long a process that nothing waits for, such as a helper of a finished command, may take to end by itself. */
const SETTLE_MS = 2_000;
const OUTPUT_BYTES = 32 * 1024 * 1024;
/** The bounds of one instance's files, for a digest or a copy. */
const TREE_ENTRIES = 20_000, TREE_BYTES = 512 * 1024 * 1024;
/** The longest path a Unix socket address holds on Linux; the admin socket is in the state directory. */
const SOCKET_PATH_BYTES = 107;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
/** The order in which packages may write one instance. The two releases of one line never share an instance. */
const LINES = Object.freeze({ "0.1.0": 1, "0.1.1": 1, "0.2.0": 2, provisional: 3, candidate: 4 });
/** The unreleased build from before the schema freeze has an ID of its own, because its manifest has a release's version. */
const PROVISIONAL_VERSION = "0.2.0";
/** The only variables a case may set: credentials of its own synthetic installation. */
const VARIABLES = new Set(["WORKTREE_CONTROL_OWNER_TOKEN", "WORKTREE_CONTROL_KNOWLEDGE_TOKEN", "WORKTREE_CONTROL_TOKEN"]);
/** `start` has its own entries. `service` acts on the user's service manager, `sandbox` on directories of its own. */
const COMMANDS_REFUSED = new Set(["start", "service", "sandbox"]);
const DIRECTORY_OPTIONS = /^--(?:data-dir|state-dir)(?:=|$)/, LISTENER_OPTIONS = /^--(?:host|port|mcp-port|no-mcp|browse-root)(?:=|$)/;
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,22}[A-Za-z0-9])?$/;
const DATABASE = "data/state.sqlite3", WAL = `${DATABASE}-wal`;
/** Schedules are in no backup. A package keeps them here, and the candidate keeps a copy of the 0.2.0 file it replaces. */
const LEDGER_DIRECTORY = `${DATABASE}.backup-operations`, LEDGER = "user-schedules.json", LEDGERS = new Set([LEDGER, "user-schedules.format-2.json"]);
/** The bound of the packages' own readers. */
const LEDGER_BYTES = 4 * 1024 * 1024;
/** The ownership locks. One that is left shows a process that lives or was killed. */
const LOCKS = new Set([`${DATABASE}.owner.lock`, "state/controller.lock"]);
/** Files that an opening which writes nothing may still create or leave: the two ownership locks and the shared memory. */
const TRANSIENT = new Set([...LOCKS, `${DATABASE}-shm`]);
/** All that the candidate's inspections and an upgrade killed while it copies for its rehearsal add to an instance. */
const REMAINS = new Set([`${DATABASE}.upgrade/plan.json`, `${DATABASE}.rehearsal/rehearsal.json`, `${DATABASE}.rehearsal/state.sqlite3`]);
const REMAINS_DIRECTORIES = new Set([...REMAINS].map(path => dirname(path)));
/** The only finite commands of the candidate that keep a return point. */
const INSPECTIONS = [["auth", "fence", "inspect"], ["upgrade", "inspect"]];
const PLAN_HASH = /^[0-9a-f]{64}$/, BACKUP_NAME = /^backup-[A-Za-z0-9]{6}$/;
/** The preload that kills its own process, and its one argument. It removes the argument before the CLI loads. */
const INTERRUPTION_FIXTURE = new URL("./package-cutover-interruption-fixture.mjs", import.meta.url).href, INTERRUPTION_FLAG = "--wtc-fixture-interruption=";
/** The bound of its evidence, one short line on descriptor 3. */
const EVIDENCE_BYTES = 1024;
/** One step of the candidate's copy for the rehearsal. */
const COPY_STEP_BYTES = 65_536;
const positive = value => Number.isSafeInteger(value) && value > 0;
/** The numbers that the evidence of each point must hold, in their order, or null when they do not show that point. */
const INTERRUPTIONS = new Map([
  ["backup-copy", ({ total, remaining }) => positive(total) && positive(remaining) && remaining < total ? { total, remaining } : null],
  ["rehearsal-copy", ({ bytes }) => positive(bytes) && bytes <= COPY_STEP_BYTES ? { bytes } : null],
  ["rehearsal-transaction", () => ({})],
]);
/**
 * Holds an instance's random proof in the environment of its processes. The controllers of every package pass `LC_*`, and
 * little else, to their test jobs. No program reads this name.
 */
const PROOF = "LC_WTC_CUTOVER_PROOF";
const PROC_ABSENT = new Set(["ENOENT", "ESRCH", "EACCES", "EPERM"]);

const fail = message => new Error(`archive: ${message}`);
const ignore = () => { /* The outcome is reported elsewhere. */ };
const pause = milliseconds => new Promise(accept => setTimeout(accept, milliseconds));
/** Whether `promise`, which never rejects, settles within the time. */
async function within(promise, milliseconds) {
  let timer;
  const expiry = new Promise(accept => { timer = setTimeout(() => accept(false), milliseconds); });
  try { return await Promise.race([promise.then(() => true), expiry]); } finally { clearTimeout(timer); }
}
/** The action's own fixed failure, or `message` in place of an error that could name a path. */
async function fixed(message, action) {
  try { return await action(); } catch (error) { throw safeFailure(error) === error?.message ? error : fail(message); }
}
/** Whether `path` is strictly below `directory`; both are absolute. */
function inside(directory, path) {
  const rest = relative(directory, path);
  return rest !== "" && rest !== ".." && !rest.startsWith("../") && !isAbsolute(rest);
}
function freePort() {
  return new Promise((accept, reject) => {
    const server = createServer(), refused = () => reject(fail("no free loopback port"));
    server.once("error", refused);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(error => error ? refused() : accept(port)); });
  });
}

/** The numbers of the one canonical line that the child `pid` writes at `point`, or null for any other text. */
function evidenceOf(text, pid, point) {
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  const numbers = value !== null && typeof value === "object" ? INTERRUPTIONS.get(point)(value) : null;
  // The same bytes again: no other field, order, spacing or second line.
  return numbers && text === `${JSON.stringify({ pid, point, ...numbers })}\n` ? numbers : null;
}

/** A free port other than `port`: the kernel may offer one again as soon as it is free. */
async function anotherPort(port) {
  for (let left = 16; left; left -= 1) { const other = await freePort(); if (other !== port) return other; }
  throw fail("no free loopback port");
}

/** What `read` returns, or null for a process that has ended or belongs to another user. Any other error is a failed look. */
function fromProc(read) {
  try { return read(); } catch (error) { if (PROC_ABSENT.has(error?.code)) return null; throw error; }
}
/** A process as the kernel reports it, or null after its end, also when nobody has collected it yet. */
function processOf(pid) {
  const text = fromProc(() => readFileSync(`/proc/${pid}/stat`, "latin1"));
  if (text === null) return null;
  // The program's name stands in parentheses and may hold spaces and parentheses itself.
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return fields[0] === "Z" || fields[0] === "X" ? null : { pid, parent: Number(fields[1]), start: Number(fields[19]) };
}
/** A process number is used again after its process has ended; together with the start time it names one process. */
const alive = ({ pid, start }) => processOf(pid)?.start === start;
/** Whether `path` is `directory` or below it. */
const holds = (directory, path) => `${path}/`.startsWith(`${directory}/`);

/**
 * The processes of one runtime. Only these are ever signalled. A process belongs to it when this process spawned it,
 * when its parent does, or when it carries the random proof of an instance, which nothing but an inherited environment
 * can hold. A path is no proof: another process may work in an instance or name it. Such a process only counts as a
 * user of the directory. The returned functions do not throw: a failed look counts as a directory in use.
 */
function ownedProcesses(root) {
  /** The instance directory by proof, and each owned process, with its instance directory, by process number. */
  const proofs = new Map(), owned = new Map();

  function proofOf(pid) {
    const environment = fromProc(() => readFileSync(`/proc/${pid}/environ`, "latin1"));
    const entry = environment?.split("\0").find(each => each.startsWith(`${PROOF}=`));
    return entry && proofs.get(entry.slice(PROOF.length + 1));
  }
  /** Every process, after the owned ones among them have been brought up to date. */
  function scan() {
    const all = new Map();
    for (const name of readdirSync("/proc")) {
      const found = /^[0-9]+$/.test(name) ? processOf(Number(name)) : null;
      if (found) all.set(found.pid, { ...found, cwd: fromProc(() => readlinkSync(`/proc/${name}/cwd`)) });
    }
    const self = all.get(process.pid);
    all.delete(process.pid);
    for (const [pid, { start }] of owned) if (all.get(pid)?.start !== start) owned.delete(pid);
    // An orphan's new parent is an ancestor of this process or the first process.
    const adopters = new Set([1]);
    for (let at = self; at && !adopters.has(at.parent); at = all.get(at.parent)) adopters.add(at.parent);
    for (const each of all.values()) {
      // Only an orphan, or a user of the root, that is younger than this process can need its proof read.
      if (!proofs.size || owned.has(each.pid) || each.start < self.start || !(adopters.has(each.parent) || holds(root, each.cwd))) continue;
      const base = proofOf(each.pid);
      if (base && alive(each)) owned.set(each.pid, { ...each, base });
    }
    for (let grew = true; grew;) {
      grew = false;
      for (const each of all.values()) {
        const parent = owned.get(each.parent);
        if (!parent || owned.has(each.pid)) continue;
        const now = processOf(each.pid);
        // The parent last: it had its number all the time, so the child named this parent and no later one.
        if (now?.start === each.start && now.parent === parent.pid && alive(parent)) { owned.set(each.pid, { ...each, base: parent.base }); grew = true; }
      }
    }
    return all;
  }
  function used(directory) {
    try { return [...scan().values()].some(({ pid, cwd }) => holds(directory, cwd) || (owned.has(pid) && holds(directory, owned.get(pid).base))); }
    catch { return true; }
  }
  /** Learns the descendants of the owned processes while their parents still live: a descendant may drop the proof. */
  function observe() { try { scan(); } catch { /* What is known stays known. */ } }
  return {
    proof(base) { const proof = randomUUID(); proofs.set(proof, base); return proof; },
    /** A child that this process has just spawned: it is not collected yet, so its number is its own. */
    spawned(pid, base) {
      try { const found = processOf(pid); if (found) owned.set(pid, { ...found, base }); } catch { /* It carries the proof. */ }
    },
    observe,
    /** Whether every process that uses the directory, owned or not, ends by itself within the time. */
    async quiet(directory, milliseconds = SETTLE_MS) {
      const deadline = performance.now() + milliseconds;
      // Twice: a process that starts another and ends during the first look can hide it.
      while (used(directory) || used(directory)) {
        if (performance.now() >= deadline) return false;
        await pause(50);
      }
      return true;
    },
    /** Kills the owned processes. Each is confirmed directly before its signal, because Node signals by number only. */
    kill() {
      observe();
      for (const each of owned.values()) { try { if (alive(each)) process.kill(each.pid, "SIGKILL"); } catch { /* Found again if it lives. */ } }
    },
  };
}

/** A private temporary directory, canonical, without instances and without a process that uses it. */
async function checkRoot(root, processes) {
  if (process.platform !== "linux") throw fail("cutover runtime requires Linux");
  if (typeof root !== "string" || !isAbsolute(root)) throw fail("runtime needs absolute paths");
  await fixed("private root is unreadable", async () => {
    const stat = await lstat(root);
    if (!stat.isDirectory() || await realpath(root) !== root || !inside(await realpath(tmpdir()), root)) throw fail("root is not a temporary directory");
    if ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) throw fail("root is not private");
  });
  // Such a process is not this runtime's to end, and it may still use the files that the caller would remove.
  if (!await processes.quiet(root)) throw new Error(PROCESS_CLEANUP_UNCONFIRMED);
}
async function installedCli(root, id, packageRoot) {
  if (!Object.hasOwn(LINES, id)) throw fail("unknown package");
  if (typeof packageRoot !== "string" || !isAbsolute(packageRoot) || !inside(root, packageRoot)) throw fail("installed package is outside the private root");
  const cli = join(packageRoot, "dist", "cli", "index.js");
  await fixed("installed package is unreadable", async () => {
    if (await realpath(cli) !== cli || !(await lstat(cli)).isFile()) throw fail("installed package is outside its prefix");
    const metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
    // The candidate may carry the version of a release, so its version says nothing.
    const version = id === "provisional" ? PROVISIONAL_VERSION : id;
    if (metadata?.name !== "worktree-control" || (id !== "candidate" && metadata.version !== version)) throw fail("installed package has another name or version");
  });
  return cli;
}

function syntheticEnvironment(env) {
  if (env === null || typeof env !== "object" || Array.isArray(env)) throw fail("environment is not an object");
  const entries = Object.entries(env);
  if (!entries.every(([name, value]) => VARIABLES.has(name) && typeof value === "string" && value !== "" && !value.includes("\0"))) throw fail("environment holds another variable or value");
  return Object.fromEntries(entries);
}
/** Refuses what only an open database or a program can hold: statements, iterators, functions, promises. */
function checkPlain(value) {
  if (typeof value === "function" || typeof value === "symbol") throw fail("database read returned more than plain values");
  if (value === null || typeof value !== "object" || value instanceof Uint8Array) return;
  if (value instanceof Map || value instanceof Set) { for (const each of value) checkPlain(each); return; }
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw fail("database read returned more than plain values");
  for (const each of Object.values(value)) checkPlain(each);
}

/**
 * Runs `fn(ctx)` and returns its value. Before this settles, also after a failure or a signal, every process started
 * here has ended and `fn` has settled. When that cannot be confirmed, a descendant kept a process's output open, or a
 * process that is not provably this runtime's works below `root`, it rejects with `PROCESS_CLEANUP_UNCONFIRMED`, whatever
 * failed first; that process is left alone. The caller owns `root` and removes it otherwise.
 * `packages` names the installed package roots by ID, always with `candidate`.
 */
export async function withInstalledRuntime({ root, packages }, fn) {
  const processes = ownedProcesses(root);
  await checkRoot(root, processes);
  if (packages === null || typeof packages !== "object" || !Object.hasOwn(packages, "candidate")) throw fail("runtime needs the candidate package");
  const installed = new Map();
  for (const [id, packageRoot] of Object.entries(packages)) installed.set(id, await installedCli(root, id, packageRoot));
  if (new Set(installed.values()).size !== installed.size) throw fail("two package names share one installation");
  const candidateRoot = packages.candidate, instances = join(root, "instances");
  await fixed("private root already holds instances", () => mkdir(instances, { mode: 0o700 }));

  /** Processes that have not ended yet. */
  const running = new Set();
  /** Calls that have not settled and may still write below `root`, also when nothing waits for them any more. */
  const pending = new Set();
  function follow(call) {
    const followed = Promise.resolve(call).finally(() => pending.delete(followed));
    pending.add(followed);
    return followed;
  }
  /** The state of every instance by its object: a look-alike with the same paths is not one. */
  const records = new Map(), names = new Set();
  let closing = false, interrupted = false, unconfirmed = false, driver, interrupt;
  const interruption = new Promise((_, reject) => { interrupt = () => { closing = interrupted = true; reject(fail("interrupted")); }; });
  interruption.catch(ignore);
  const cleanupUnconfirmed = () => { unconfirmed = true; return new Error(PROCESS_CLEANUP_UNCONFIRMED); };
  const assertOpen = () => { if (closing) throw fail("runtime is closing"); };

  function recordOf(instance) {
    const record = records.get(instance);
    if (!record) throw fail("unknown instance");
    return record;
  }
  function cliOf(pkg) {
    if (typeof pkg !== "string" || !installed.has(pkg)) throw fail("package is not installed for this case");
    return installed.get(pkg);
  }

  /** Reserves the name for good, also when what follows fails. */
  async function reserve(name) {
    assertOpen();
    if (typeof name !== "string" || !NAME.test(name)) throw fail("invalid instance name");
    if (names.has(name)) throw fail("instance name was used before");
    names.add(name);
    const base = join(instances, name);
    if (Buffer.byteLength(join(base, "state", "admin.sock")) > SOCKET_PATH_BYTES) throw fail("private root path is too long for a socket");
    await fixed("instance could not be created", () => mkdir(base, { mode: 0o700 }));
    return base;
  }
  function register(name, base, origin = null) {
    const instance = Object.freeze({ name, data: join(base, "data"), state: join(base, "state"), home: join(base, "home") });
    // `newest` is the newest package that ran here or on an instance this one was copied from, `starter` the newest that
    // was started as a controller. `restoredBy` is the package whose restore here succeeded, while no later one was launched;
    // a copy of that is no restore. `returnable` is what a return to 0.2.0 compares and brings back, while nothing else
    // has used the instance; an instance gets one such point in its life. `returned` stays after that return,
    // because the candidate has run there, whatever `newest` says.
    records.set(instance, { base, instance, proof: processes.proof(base), cloned: origin !== null, newest: origin?.newest ?? null,
      starter: origin?.starter ?? null, restoredBy: null, users: 0, user: null, exclusive: false, served: false, restoring: false, returnable: null, hadReturnPoint: false, returned: false });
    return instance;
  }
  async function createInstance(name) {
    const base = await reserve(name);
    await fixed("instance could not be created", async () => { for (const each of ["data", "state", "home"]) await mkdir(join(base, each), { mode: 0o700 }); });
    return register(name, base);
  }

  /** A command follows a link out of the private root; a copy or a digest refuses it by itself. */
  async function checkDirectories(record) {
    for (const each of ["data", "state", "home"]) {
      if (!await fixed("instance directory was replaced", async () => (await lstat(record.instance[each])).isDirectory())) throw fail("instance directory was replaced");
    }
  }
  /** Commands and a controller of one package may share an instance. Its package is recorded before anything starts. */
  async function shared(record, pkg, action) {
    assertOpen();
    if (record.exclusive) throw fail("instance is in use");
    if (record.users && record.user !== pkg) throw fail("another package uses the instance");
    if (record.newest !== null && record.newest !== pkg) {
      if (LINES[pkg] < LINES[record.newest]) throw fail("older package on an instance of a newer one");
      if (LINES[pkg] === LINES[record.newest]) throw fail("other release of the same line on an instance");
    }
    record.newest = record.user = pkg;
    record.users += 1;
    try {
      await checkDirectories(record);
      return await action();
    } finally { record.users -= 1; }
  }
  /** Files are read and copied, and refusals probed, only while nothing else uses the instance. */
  async function exclusively(record, action) {
    assertOpen();
    if (record.exclusive || record.users) throw fail("instance is in use");
    record.exclusive = true;
    try {
      if (!await processes.quiet(record.base)) throw fail("a process still uses the instance");
      return await action();
    } finally { record.exclusive = false; }
  }

  /** A copy of the arguments. They cannot choose the instance's directories or name a path outside the private root. */
  function checkedArguments(record, args) {
    if (!Array.isArray(args) || args.length > 64 || !args.every(arg => typeof arg === "string" && !arg.includes("\0"))) throw fail("arguments are not a short list of text");
    for (const arg of args) {
      if (DIRECTORY_OPTIONS.test(arg)) throw fail("arguments name an option of the runtime");
      const path = /^--[a-z-]+=/.test(arg) ? arg.slice(arg.indexOf("=") + 1) : arg;
      if ((isAbsolute(path) || path.split("/").includes("..")) && !inside(root, resolve(record.instance.home, path))) throw fail("argument names a path outside the private root");
    }
    return [...args];
  }
  /** Every CLI takes arguments without a command as `start`, on its default address. */
  function finiteArguments(record, args) {
    const checked = checkedArguments(record, args), [name] = checked;
    if (name === undefined || !/^[a-z][a-z-]*$/.test(name)) throw fail("arguments name no command");
    if (COMMANDS_REFUSED.has(name)) throw fail("command is not a finite command on one instance");
    return checked;
  }
  const startArguments = (record, port, mcpPort = null) => ["start", "--service-mode", "--no-open",
    ...(mcpPort === null ? ["--no-mcp"] : ["--mcp-port", String(mcpPort)]), "--host", "127.0.0.1", "--port", String(port), "--browse-root", record.instance.home];

  /** `point` starts the command under the interruption preload, with a fourth descriptor for its evidence. */
  function launch(cli, record, args, variables = {}, point = null) {
    assertOpen();
    const { data, state, home } = record.instance;
    // PATH is the only inherited value. The proof marks the process and its descendants as this runtime's.
    const env = { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", ...variables, HOME: home, TMPDIR: home, [PROOF]: record.proof };
    const command = point === null ? [cli, ...args] : ["--import", INTERRUPTION_FIXTURE, cli, `${INTERRUPTION_FLAG}${point}`, ...args];
    let child;
    // A refused argument would be quoted in Node's own message.
    try { child = spawn(process.execPath, [...command, "--data-dir", data, "--state-dir", state], { cwd: home, env, stdio: ["ignore", "pipe", "pipe", ...(point === null ? [] : ["pipe"])] }); }
    catch { throw fail("installed CLI could not be started"); }
    const task = { child, record, started: true, lingering: false, cut: null, ready: false };
    running.add(task);
    if (child.pid !== undefined) processes.spawned(child.pid, record.base);
    let drain;
    task.closed = new Promise(accept => {
      child.once("exit", () => {
        // A descendant that keeps the pipes open would delay "close" without end.
        drain = setTimeout(() => { task.lingering = unconfirmed = true; for (const stream of child.stdio ?? []) stream?.destroy(); }, KILL_MS);
      });
      child.on("error", () => { if (child.pid === undefined) { task.started = false; accept(); } });
      child.once("close", () => accept());
    }).then(() => { clearTimeout(drain); running.delete(task); });
    return task;
  }
  /**
   * Ends one process: SIGTERM, then SIGKILL after the deadline. True only for an orderly end with exit code 0. A
   * controller answers one SIGTERM with its orderly stop and dies of a second, so every caller shares one stop.
   */
  const stop = task => task.stopping ??= end(task);
  async function end(task) {
    const { child } = task;
    processes.observe();
    child.kill("SIGTERM");
    if (!await within(task.closed, STOP_MS)) {
      processes.observe();
      child.kill("SIGKILL");
      await within(task.closed, 2 * KILL_MS);
      return false;
    }
    return task.started && child.exitCode === 0 && !task.lingering;
  }
  /** The output of one finite command after its end, of any kind. A timeout, too much output or a failed start is a failure. */
  async function finished(task, milliseconds) {
    const { child } = task, output = { stdout: "", stderr: "", evidence: "" };
    let size = 0;
    const cut = reason => {
      if (!task.cut) { task.cut = reason; processes.observe(); }
      child.kill("SIGKILL");
    };
    for (const name of ["stdout", "stderr"]) {
      // A process that found no free descriptor has no streams.
      child[name]?.setEncoding("utf8");
      child[name]?.on("data", text => {
        size += Buffer.byteLength(text);
        if (size > OUTPUT_BYTES) cut("wrote too much output"); else output[name] += text;
      });
    }
    // Only an interruption has this descriptor. Its text is ASCII, so any other byte shows as another character.
    const evidence = child.stdio?.[3];
    evidence?.setEncoding("latin1");
    evidence?.on("error", ignore);
    evidence?.on("data", text => { if (output.evidence.length + text.length > EVIDENCE_BYTES) cut("wrote too much output"); else output.evidence += text; });
    const timer = setTimeout(() => cut("timed out"), milliseconds);
    try { if (!await within(task.closed, milliseconds + 3 * KILL_MS)) throw cleanupUnconfirmed(); } finally { clearTimeout(timer); }
    if (!task.started) throw fail("installed CLI could not be started");
    if (task.cut) throw fail(`installed CLI ${task.cut}`);
    return output;
  }
  /** The end of one finite command. Any exit code is a result; a signal is not. */
  async function outcome(task, milliseconds) {
    const { stdout, stderr } = await finished(task, milliseconds);
    if (task.child.exitCode === null) throw fail("installed CLI ended by a signal");
    if (task.lingering) throw cleanupUnconfirmed();
    return { status: task.child.exitCode, stdout, stderr };
  }

  async function run(pkg, instance, args, env = {}) {
    const record = recordOf(instance), cli = cliOf(pkg), checked = finiteArguments(record, args), variables = syntheticEnvironment(env);
    const inspects = pkg === "candidate" && INSPECTIONS.some(each => isDeepStrictEqual(each, checked));
    const finish = async () => {
      let kept = false;
      try {
        const result = await outcome(launch(cli, record, checked, variables), COMMAND_MS);
        kept = inspects && result.status === 0;
        return result;
      } finally { if (!kept) record.returnable = null; }
    };
    // The released CLI also takes its key option before the operation. A directory or a key named `restore` is no verb.
    const verb = checked[1] === "--idempotency-key" ? 3 : 1;
    const restores = checked[0] === "backup" && checked[verb] === "restore";
    return shared(record, pkg, async () => {
      if (!restores) return finish();
      // One at a time: of two restores, the end of one says nothing about what the other leaves behind.
      if (record.restoring) throw fail("instance already has a restore");
      record.restoring = true;
      // Before the launch: a restore that fails in any way may have replaced what an earlier one left.
      record.restoredBy = null;
      try {
        const result = await finish();
        if (result.status === 0) record.restoredBy = pkg;
        return result;
      } finally { record.restoring = false; }
    });
  }

  /**
   * The access record of this controller, or null while there is none. The controller publishes it, with its own process
   * ID, after its listeners and its admin socket.
   */
  async function published({ child, record }, port) {
    try {
      const access = JSON.parse(await readFile(join(record.instance.state, "service-access.json"), "utf8"));
      return access.pid === child.pid && access.localDashboardEndpoint === `http://127.0.0.1:${port}` ? access : null;
    } catch { return null; }
  }
  async function ready(task, port, mcpUrl) {
    const deadline = performance.now() + READY_MS;
    while (performance.now() < deadline) {
      assertOpen();
      if (!running.has(task)) throw fail(task.started ? "controller ended before readiness" : "installed CLI could not be started");
      const access = await published(task, port);
      // The record is replaced as a whole, so another address in it is final: waiting would not change it.
      if (access && mcpUrl !== null && access.mcpEndpoint !== mcpUrl) throw fail("controller published another MCP endpoint");
      if (access) return;
      await pause(100);
    }
    throw fail("controller was not ready in time");
  }
  /**
   * Runs `action` beside a controller. `{ mcp: true }` also starts the MCP listener of the released 0.2.0, on a loopback
   * port of its own, and adds its `mcpUrl` to what the action gets. Every other start is without MCP.
   */
  async function serve(pkg, instance, extraArgs, action, options) {
    const record = recordOf(instance), cli = cliOf(pkg), extra = checkedArguments(record, extraArgs);
    if (extra.some(arg => LISTENER_OPTIONS.test(arg))) throw fail("arguments name an option of the runtime");
    if (typeof action !== "function") throw fail("controller has no callback");
    const mcp = options !== undefined;
    if (mcp && !isDeepStrictEqual(options, { mcp: true })) throw fail("unknown controller option");
    if (mcp && pkg !== "0.2.0") throw fail("only the released 0.2.0 may start with MCP");
    return shared(record, pkg, async () => {
      if (record.served) throw fail("instance already has a controller");
      record.served = true;
      record.starter = pkg;
      record.returnable = null;
      try {
        const port = await freePort(), mcpPort = mcp ? await anotherPort(port) : null, mcpUrl = mcp ? `http://127.0.0.1:${mcpPort}/mcp` : null;
        const task = launch(cli, record, [...startArguments(record, port, mcpPort), ...extra]);
        task.child.stdout?.resume(); task.child.stderr?.resume();
        let value, failure = null, settled = Promise.resolve();
        try {
          await ready(task, port, mcpUrl);
          const call = follow((async () => action(Object.freeze({ port, url: `http://127.0.0.1:${port}`, ...(mcp ? { mcpUrl } : {}) })))());
          settled = call.then(ignore, ignore);
          value = await Promise.race([call, task.closed.then(() => { throw fail("controller ended early"); })]);
        } catch (error) { failure = { error }; }
        const orderly = await stop(task);
        // A callback whose controller ended first may still use the instance.
        if (!await within(settled, KILL_MS)) throw cleanupUnconfirmed();
        if (failure) throw failure.error;
        if (!orderly) throw fail("controller did not stop cleanly");
        return value;
      } finally { record.served = false; }
    });
  }

  /** Everything below the instance, parents first and in a fixed order. Links and special files are refused, not followed. */
  async function entriesOf(base) {
    const entries = [];
    let bytes = 0;
    const visit = async parent => {
      for (const name of (await readdir(join(base, parent))).sort()) {
        assertOpen();
        const path = parent ? `${parent}/${name}` : name, stat = await lstat(join(base, path)), directory = stat.isDirectory();
        if (!directory && !stat.isFile()) throw fail("instance holds a link or a special file");
        bytes += directory ? 0 : stat.size;
        entries.push({ path, directory, size: stat.size, mode: stat.mode & 0o7777 });
        if (entries.length > TREE_ENTRIES || bytes > TREE_BYTES) throw fail("instance is too large");
        if (directory) await visit(path);
      }
    };
    await visit("");
    return entries;
  }
  async function digest(path) {
    const hash = createHash("sha256"), buffer = Buffer.allocUnsafe(256 * 1024), handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      for (;;) {
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
        if (!bytesRead) return hash.digest("hex");
        hash.update(buffer.subarray(0, bytesRead));
      }
    } finally { await handle.close(); }
  }
  const digests = record => fixed("instance files are unreadable", async () => {
    const found = [];
    for (const { path, directory, size } of await entriesOf(record.base)) {
      if (directory || TRANSIENT.has(path) || (path === WAL && size === 0)) continue;
      assertOpen();
      found.push([path, await digest(join(record.base, path))]);
    }
    return Object.fromEntries(found);
  });
  async function files(instance) {
    const record = recordOf(instance);
    return exclusively(record, () => digests(record));
  }

  /**
   * A copy of every byte and permission, without special mode bits. The security fence of 0.2.0 and the candidate binds a
   * database to its path and file, so they report a copy of a fenced instance as one that needs recovery. A copy from
   * before the fence has no such state.
   */
  async function clone(from, name) {
    const origin = recordOf(from);
    return exclusively(origin, async () => {
      const base = await reserve(name);
      await fixed("instance could not be copied", async () => {
        const entries = await entriesOf(origin.base);
        for (const { path, directory } of entries) {
          assertOpen();
          if (directory) await mkdir(join(base, path), { mode: 0o700 });
          else await copyFile(join(origin.base, path), join(base, path), constants.COPYFILE_EXCL);
        }
        // Children first: a directory that is not writable could not be filled.
        for (const { path, mode } of entries.reverse()) await chmod(join(base, path), mode & 0o777);
      });
      return register(name, base, origin);
    });
  }

  /** `query(database)` on a private copy that is removed again: opening even a read-only database may write beside it. */
  async function read(instance, query) {
    const record = recordOf(instance);
    if (typeof query !== "function") throw fail("database read has no callback");
    return exclusively(record, async () => {
      const directory = await fixed("database copy failed", () => mkdtemp(join(root, "read-"))), copy = join(directory, "state.sqlite3");
      try {
        await fixed("database copy failed", async () => {
          const found = new Map((await entriesOf(record.base)).map(entry => [entry.path, entry]));
          if (!found.get(DATABASE)?.size) throw fail("instance has no database");
          if (found.get(`${DATABASE}-journal`)?.size) throw fail("instance has an unfinished transaction");
          await copyFile(join(record.base, DATABASE), copy, constants.COPYFILE_EXCL);
          if (found.has(WAL)) await copyFile(join(record.base, WAL), `${copy}-wal`, constants.COPYFILE_EXCL);
        });
        driver ??= fixed("installed database driver is unusable", () => installedSqlite(candidateRoot));
        const { Database } = await driver;
        assertOpen();
        const database = await fixed("database copy could not be opened", () => new Database(copy, { readonly: true, fileMustExist: true }));
        try {
          database.pragma("query_only = ON");
          const value = query(database);
          if (typeof value?.then === "function") { Promise.resolve(value).catch(ignore); throw fail("database read is not synchronous"); }
          checkPlain(value);
          return value;
        } finally { database.close(); }
      } finally { await fixed("database copy could not be removed", () => rm(directory, { recursive: true, force: true })); }
    });
  }

  function checkLedgerName(name) {
    if (!LEDGERS.has(name)) throw fail("unknown ledger name");
  }
  /** The ledger directory, or null when no package has made it. It and its parents are private, and no link leads there. */
  async function ledgerDirectory(record) {
    const directory = join(record.base, LEDGER_DIRECTORY);
    for (const path of [record.base, record.instance.data, directory]) {
      let stat;
      try { stat = await lstat(path); } catch (error) { if (path === directory && error?.code === "ENOENT") return null; throw error; }
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700 || await realpath(path) !== path) throw fail("ledger directory is not private");
    }
    return directory;
  }
  /** The bytes of one ledger, or null when it does not exist. Every check is of the opened file, so of the one that is read. */
  const ledgerBytes = (record, name) => fixed("ledger is unreadable", async () => {
    const directory = await ledgerDirectory(record), unsafe = "ledger is not a private file of a valid size";
    if (directory === null) return null;
    let handle;
    // Without waiting: opening a pipe would otherwise last until something writes to it.
    try { handle = await open(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
    catch (error) { if (error?.code === "ENOENT") return null; throw error?.code === "ELOOP" ? fail(unsafe) : error; }
    try {
      const before = await handle.stat({ bigint: true });
      if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid()) || (before.mode & 0o777n) !== 0o600n
        || before.size === 0n || before.size > BigInt(LEDGER_BYTES)) throw fail(unsafe);
      // One byte more than expected shows a file that has grown.
      const buffer = Buffer.alloc(Number(before.size) + 1);
      let size = 0;
      while (size < buffer.length) {
        const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
        if (!bytesRead) break;
        size += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (size !== Number(before.size) || after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw fail("ledger changed while it was read");
      return buffer.subarray(0, size);
    } finally { await handle.close(); }
  });
  async function readLedger(instance, name) {
    const record = recordOf(instance);
    checkLedgerName(name);
    return exclusively(record, () => ledgerBytes(record, name));
  }
  /** Writes the current ledger of an instance that has none. After a failure nothing of it is left. */
  const writeLedger = (record, bytes) => fixed("ledger copy failed", async () => {
    const directory = join(record.base, LEDGER_DIRECTORY), path = join(directory, LEDGER), made = await ledgerDirectory(record) === null;
    assertOpen();
    // Before the cleanup below applies: a directory that this call failed to make is not its own to remove.
    if (made) await mkdir(directory, { mode: 0o700 });
    let created = false;
    try {
      const handle = await open(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      created = true;
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      // Also checks the modes, which a umask can only have narrowed.
      if (!(await ledgerBytes(record, LEDGER))?.equals(bytes)) throw fail("ledger copy differs from its source");
    } catch (error) {
      await fixed("unfinished ledger copy could not be removed", async () => {
        if (created) await rm(path);
        // Not recursive: only this call's own empty directory.
        if (made) await rmdir(directory).catch(failure => { if (failure?.code !== "ENOENT") throw failure; });
      });
      throw !created && error?.code === "EEXIST" ? fail("restored instance already has a ledger") : error;
    }
  });
  /**
   * What an operator does by hand after a return to 0.2.0: one ledger of `from` becomes the current one of `to`, where
   * 0.2.0 itself has restored a backup and has not started yet. A clone is no such instance, whatever ran there. A ledger
   * that a newer controller has rewritten does not go back.
   */
  async function copyLedger(from, to, name) {
    const source = recordOf(from), target = recordOf(to);
    checkLedgerName(name);
    if (source === target) throw fail("ledger copy needs two instances");
    return exclusively(source, () => exclusively(target, async () => {
      if (target.cloned || target.restoredBy !== "0.2.0" || target.newest !== "0.2.0" || target.starter !== null) throw fail("ledger copy needs a restored 0.2.0 instance before its first start");
      if (name === LEDGER && source.starter !== null && LINES[source.starter] > LINES["0.2.0"]) throw fail("ledger belongs to a newer package");
      const bytes = await ledgerBytes(source, name);
      if (bytes === null) throw fail("ledger to copy does not exist");
      target.returnable = null;
      await writeLedger(target, bytes);
    }));
  }

  /** Stops a controller that must not have started; it never fails itself. */
  async function endStarted(task, port) {
    while (running.has(task) && !closing && !unconfirmed) {
      if (await published(task, port)) { task.ready = true; await stop(task); return; }
      await pause(100);
    }
  }
  /**
   * An older package on a clone that a newer one has written: the only way to run it there. It must exit with 1, for the
   * reason that `expected` recognises, and leave every file as it was. The output reaches `expected` only.
   * The one newer package is the candidate on a clone last written by the provisional build, whose history it must refuse.
   * Until it has left every file as it was, the clone counts as the candidate's, so no older package follows it there.
   */
  async function refusalProbe(pkg, instance, args, expected) {
    const record = recordOf(instance), cli = cliOf(pkg);
    if (!record.cloned) throw fail("refusal probe needs a clone");
    const forward = pkg === "candidate" && record.newest === "provisional", subject = forward ? "candidate" : "older package";
    if (record.newest === null || (!forward && LINES[pkg] >= LINES[record.newest])) throw fail("refusal probe needs an older package");
    if (typeof expected !== "function") throw fail("refusal probe has no expectation");
    const starts = Array.isArray(args) && args.length === 1 && args[0] === "start", finite = starts ? null : finiteArguments(record, args);
    return exclusively(record, async () => {
      const before = await digests(record), port = starts ? await freePort() : null, { newest, starter } = record;
      if (forward) { record.newest = pkg; if (starts) record.starter = pkg; }
      const task = launch(cli, record, finite ?? startArguments(record, port));
      const [ended] = await Promise.allSettled([outcome(task, starts ? READY_MS : COMMAND_MS), starts ? endStarted(task, port) : null]);
      if (unconfirmed) throw cleanupUnconfirmed();
      if (task.ready) throw fail(forward ? "candidate started on a provisional instance" : "older package started on a newer instance");
      if (ended.status === "rejected") throw ended.reason;
      if (!await processes.quiet(record.base)) throw fail("refused command left a process");
      if (ended.value.status !== 1) throw fail(`${subject} did not refuse the instance`);
      if (!isDeepStrictEqual(await digests(record), before)) throw fail("refused command changed the instance");
      Object.assign(record, { newest, starter });
      if (expected(ended.value) !== true) throw fail(`${subject} refused for another reason`);
    });
  }

  /** An empty private directory directly in the root, as the cases make one for each backup. */
  async function checkBackupDirectory(directory) {
    await fixed("backup directory is unreadable", async () => {
      const stat = await lstat(directory);
      if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o7777) !== 0o700 || await realpath(directory) !== directory
        || (await readdir(directory)).length) throw fail("backup directory is not new and private");
    });
  }
  /**
   * Runs the candidate's `upgrade apply` until it kills itself at `point`, and returns the elapsed time and the numbers of
   * its evidence. Accepted is only the child's own SIGKILL together with its one exact line: any other end is a failure, and
   * so is a signal from here, which only the deadline or the closing runtime sends. The command's output is dropped.
   */
  async function interruptApply(instance, args, point) {
    const record = recordOf(instance), cli = cliOf("candidate");
    if (!INTERRUPTIONS.has(point)) throw fail("unknown interruption point");
    const checked = finiteArguments(record, args), [, , , hash, , directory] = checked;
    if (!isDeepStrictEqual(checked, ["upgrade", "apply", "--expect", hash, "--backup-dir", directory]) || !PLAN_HASH.test(hash)
      || !BACKUP_NAME.test(basename(directory)) || join(root, basename(directory)) !== directory) throw fail("only an upgrade into a directory of the root can be interrupted");
    return exclusively(record, async () => {
      await checkDirectories(record);
      await checkBackupDirectory(directory);
      // Given back only after the one interruption that writes nothing of the release's.
      const { returnable } = record;
      record.returnable = null;
      record.newest = record.user = "candidate";
      const begun = performance.now(), task = launch(cli, record, checked, {}, point);
      const { evidence } = await finished(task, COMMAND_MS), ms = Math.round(performance.now() - begun), { child } = task;
      if (task.lingering) throw cleanupUnconfirmed();
      if (child.exitCode !== null && evidence === "") throw fail("interruption point was not reached");
      if (child.exitCode !== null || child.signalCode !== "SIGKILL" || task.stopping) throw fail("interrupted command ended another way");
      const numbers = evidenceOf(evidence, child.pid, point);
      if (!numbers) throw fail("interruption evidence is not valid");
      if (!await processes.quiet(record.base)) throw fail("interrupted command left a process");
      assertOpen();
      if (returnable && point === "rehearsal-copy") record.returnable = { ...returnable, interrupted: true };
      return { ms, point, ...numbers };
    });
  }

  /** What a return and a refused start compare: the digests and modes of the tracked files, and the modes of all directories, "" for the base. */
  const snapshot = record => fixed("instance files are unreadable", async () => {
    const entries = await entriesOf(record.base), files = await digests(record), { mode } = await lstat(record.base);
    const tracked = entries.filter(({ path, directory }) => directory || Object.hasOwn(files, path));
    return { files, modes: Object.fromEntries([["", mode & 0o7777], ...tracked.map(each => [each.path, each.mode])]),
      locked: entries.some(({ path }) => LOCKS.has(path)), database: entries.some(({ path, size, directory }) => path === DATABASE && !directory && size > 0) };
  });
  /** Remembers a stopped 0.2.0 instance, before the candidate runs there, for the one return that `returnTo` may allow. */
  async function returnPoint(instance) {
    const record = recordOf(instance);
    return exclusively(record, async () => {
      if (record.hadReturnPoint) throw fail("instance had a return point before");
      if (record.cloned || record.newest !== "0.2.0") throw fail("return point needs an instance of 0.2.0 that is no clone");
      const { files, modes, locked, database } = await snapshot(record);
      if (!database) throw fail("instance has no database");
      if (locked) throw fail("instance holds an ownership lock");
      record.hadReturnPoint = true;
      record.returnable = { files, modes, newest: record.newest, starter: record.starter, interrupted: false };
    });
  }
  /**
   * Lets 0.2.0 follow the candidate on its own instance, once, and only after an upgrade killed at `rehearsal-copy`. Since
   * the return point nothing but such interruptions and successful inspections ran here, every file of the release has its
   * bytes, every file and directory its mode, exactly the plan and the unfinished rehearsal were added, and the candidate
   * has replaced and released the dead process's locks. This is no way back from an upgrade: after a refusal the instance
   * stays the candidate's for good.
   */
  async function returnTo(instance) {
    const record = recordOf(instance);
    return exclusively(record, async () => {
      const { returnable } = record;
      if (!returnable?.interrupted) throw fail("instance has no return point after an interrupted rehearsal");
      record.returnable = null;
      const { files, modes, locked } = await snapshot(record);
      if (locked) throw fail("instance holds an ownership lock");
      const released = found => Object.fromEntries(Object.entries(found).filter(([path]) => !REMAINS.has(path) && !REMAINS_DIRECTORIES.has(path)));
      if (![...REMAINS].every(path => Object.hasOwn(files, path)) || !isDeepStrictEqual(released(files), returnable.files)
        || !isDeepStrictEqual(released(modes), returnable.modes)) throw fail("instance changed since its return point");
      Object.assign(record, { newest: returnable.newest, starter: returnable.starter, returned: true });
    });
  }

  /**
   * The candidate's ordinary start on a stopped 0.2.0 instance with a database, as its first command there, which it must
   * refuse. It must exit with 1 by itself, without observed readiness (polled every 100 ms), and leave no process, no
   * ownership lock and every tracked file and mode as it was. Returns what `run` returns. The caller must match the
   * exact refusal, because a crash can also exit with 1. The instance is the candidate's from before the launch and
   * stays so, whatever happens.
   */
  async function refuseCandidateStart(instance) {
    const record = recordOf(instance), cli = cliOf("candidate");
    return exclusively(record, async () => {
      if (record.cloned || record.returned || record.newest !== "0.2.0") throw fail("candidate refusal needs an instance of 0.2.0 that is no clone");
      await checkDirectories(record);
      const before = await snapshot(record);
      if (!before.database) throw fail("instance has no database");
      if (before.locked) throw fail("instance holds an ownership lock");
      const port = await freePort();
      assertOpen();
      Object.assign(record, { newest: "candidate", starter: "candidate", user: "candidate", returnable: null });
      const task = launch(cli, record, startArguments(record, port));
      const [ended] = await Promise.allSettled([outcome(task, READY_MS), endStarted(task, port)]);
      if (unconfirmed) throw cleanupUnconfirmed();
      if (task.ready) throw fail("candidate started on an instance of 0.2.0");
      if (ended.status === "rejected") throw ended.reason;
      if (!await processes.quiet(record.base)) throw fail("refused candidate start left a process");
      // A candidate that the closing runtime stopped has refused nothing, whatever its exit code.
      assertOpen();
      if (ended.value.status !== 1) throw fail("candidate did not refuse the instance");
      const after = await snapshot(record);
      if (after.locked) throw fail("refused candidate start left an ownership lock");
      if (!isDeepStrictEqual(after, before)) throw fail("refused candidate start changed the instance");
      return ended.value;
    });
  }

  const followed = call => (...args) => follow(call(...args));
  // `assertOpen` only looks, at once: a case that waits without another call here learns from it that the runtime is closing.
  const ctx = Object.freeze({ root, assertOpen, instance: followed(createInstance), run: followed(run), serve: followed(serve), clone: followed(clone),
    files: followed(files), read: followed(read), readLedger: followed(readLedger), copyLedger: followed(copyLedger), refusalProbe: followed(refusalProbe),
    interrupt: followed(interruptApply), returnPoint: followed(returnPoint), returnTo: followed(returnTo),
    refuseCandidateStart: followed(refuseCandidateStart) });

  /** The last resort when this process exits before the cleanup below has ended. The second look finds new orphans. */
  const abandon = () => { processes.kill(); for (const { child } of running) child.kill("SIGKILL"); processes.kill(); };
  for (const signal of SIGNALS) process.on(signal, interrupt);
  process.on("exit", abandon);
  let value, failure = null, confirmed = false;
  try {
    try {
      value = await Promise.race([follow((async () => fn(ctx))()), interruption]);
      if (running.size || pending.size) throw fail("a call outlived its case");
    } catch (error) { failure = { error }; }
    closing = true;
    await Promise.all([...running].map(stop));
    // An interrupted caller fails at its next call. One that does not settle may still write below `root`.
    await within(Promise.allSettled([...pending]), KILL_MS + 1_000);
    // What a killed controller left behind, such as its test jobs. An orderly case leaves nothing.
    if (!await processes.quiet(root)) {
      failure ??= { error: fail("a process outlived its case") };
      const deadline = performance.now() + KILL_MS;
      do { processes.kill(); } while (!await processes.quiet(root, 100) && performance.now() < deadline);
    }
    confirmed = await processes.quiet(root, 0) && !running.size && !pending.size && !unconfirmed;
  } finally {
    // Also without confirmation: every owned process had its SIGKILL, and nothing starts any more.
    for (const signal of SIGNALS) process.off(signal, interrupt);
    process.off("exit", abandon);
  }
  if (!confirmed) throw new Error(PROCESS_CLEANUP_UNCONFIRMED);
  if (interrupted) throw fail("interrupted");
  if (failure) throw failure.error;
  return value;
}
