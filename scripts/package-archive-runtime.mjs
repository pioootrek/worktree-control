// The installed CLIs of the archive acceptance: a released version and the candidate, on private synthetic instances.
// Command output goes to the caller only. Every message thrown here is fixed text without output, paths or arguments.
import { spawn } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, isAbsolute, join, relative } from "node:path";

const COMMAND_MS = 120_000, READY_MS = 60_000, STOP_MS = 15_000, KILL_MS = 5_000;
const OUTPUT_BYTES = 32 * 1024 * 1024;
/** The longest path a Unix socket address holds; the admin socket is in the state directory. */
const SOCKET_PATH_BYTES = process.platform === "linux" ? 107 : 103;
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];
const HASH = /^[0-9a-f]{64}$/;

const fail = message => new Error(`archive: ${message}`);
const pause = milliseconds => new Promise(accept => setTimeout(accept, milliseconds));
/** Whether `promise`, which never rejects, settles within the time. */
async function within(promise, milliseconds) {
  let timer;
  const expiry = new Promise(accept => { timer = setTimeout(() => accept(false), milliseconds); });
  try { return await Promise.race([promise.then(() => true), expiry]); } finally { clearTimeout(timer); }
}
function freePort() {
  return new Promise((accept, reject) => {
    const server = createServer(), refused = () => reject(fail("no free loopback port"));
    server.once("error", refused);
    server.listen(0, "127.0.0.1", () => { const { port } = server.address(); server.close(error => error ? refused() : accept(port)); });
  });
}
async function installedCli(packageRoot, version) {
  let metadata;
  try { metadata = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8")); } catch { throw fail("installed package is unreadable"); }
  if (metadata.name !== "worktree-control" || (version && metadata.version !== version)) throw fail("installed package has another name or version");
  return join(packageRoot, "dist", "cli", "index.js");
}

/**
 * Runs `fn(ctx)` and returns its value. Before this settles, also after a failure or a signal, every process started
 * here has ended; when that cannot be confirmed, it rejects with `archive: process cleanup was not confirmed`. The
 * caller owns `root` and removes it.
 */
export async function withArchiveRuntime({ root, version, oldRoot, newRoot }, fn) {
  if (![root, oldRoot, newRoot].every(path => typeof path === "string" && isAbsolute(path))) throw fail("runtime needs absolute paths");
  if (version !== "0.1.1" && version !== "0.2.0") throw fail("unknown released version");
  const released = { label: "released", cli: await installedCli(oldRoot, version) };
  const candidate = { label: "candidate", cli: await installedCli(newRoot) };

  /** Processes that have not ended yet, with everything that waits for them. */
  const running = new Set();
  /** Data directories the candidate has started to upgrade: the released version never opens one again. */
  const upgraded = new Set();
  let closing = false, interrupt;
  const interruption = new Promise((_, reject) => { interrupt = () => { closing = true; reject(fail("interrupted")); }; });
  interruption.catch(() => { /* Reported by the race below. */ });

  /** The instance's directories, private and below `root`; never a default or real location. */
  async function prepare(instance) {
    if (closing) throw fail("runtime is closing");
    for (const path of [instance?.data, instance?.state, instance?.home]) {
      const inside = typeof path === "string" && isAbsolute(path) ? relative(root, path) : "";
      if (!inside || inside.startsWith("..") || isAbsolute(inside)) throw fail("instance is outside the private root");
    }
    if (Buffer.byteLength(join(instance.state, "admin.sock")) > SOCKET_PATH_BYTES) throw fail("private root path is too long for a socket");
    for (const path of [instance.data, instance.state, instance.home]) await mkdir(path, { recursive: true, mode: 0o700 });
  }

  function launch({ cli, label }, instance, args, overrides = {}) {
    if (closing) throw fail("runtime is closing");
    // PATH is the only inherited value. The instance's own HOME and TMPDIR are not up to the caller.
    const env = { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", ...overrides, HOME: instance.home, TMPDIR: instance.home };
    let child;
    // A refused argument would be quoted in Node's own message.
    try {
      child = spawn(process.execPath, [cli, ...args, "--data-dir", instance.data, "--state-dir", instance.state],
        { cwd: instance.home, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch { throw fail(`${label} CLI could not be started`); }
    const task = { child, started: true, lingering: false };
    running.add(task);
    let drain;
    task.closed = new Promise(accept => {
      child.once("exit", () => {
        // A descendant that keeps the pipes open would delay "close" without end.
        drain = setTimeout(() => { task.lingering = true; child.stdout?.destroy(); child.stderr?.destroy(); }, KILL_MS);
      });
      child.on("error", () => { if (child.pid === undefined) { task.started = false; accept(); } });
      child.once("close", () => accept());
    }).then(() => { clearTimeout(drain); running.delete(task); });
    return task;
  }

  /** One finite command. Any exit code is a result; a timeout, a signal, too much output or a failed start is not. */
  async function command(installed, instance, args, overrides) {
    await prepare(instance);
    const task = launch(installed, instance, args, overrides), { child } = task, { label } = installed;
    const output = { stdout: "", stderr: "" };
    let size = 0, stopped = null;
    const kill = reason => { stopped ??= reason; child.kill("SIGKILL"); };
    for (const name of ["stdout", "stderr"]) {
      // A process that found no free descriptor has no streams.
      child[name]?.setEncoding("utf8");
      child[name]?.on("data", text => {
        size += Buffer.byteLength(text);
        if (size > OUTPUT_BYTES) kill("wrote too much output"); else output[name] += text;
      });
    }
    const timer = setTimeout(() => kill("timed out"), COMMAND_MS);
    await task.closed;
    clearTimeout(timer);
    if (!task.started) throw fail(`${label} CLI could not be started`);
    if (stopped) throw fail(`${label} CLI ${stopped}`);
    if (child.exitCode === null) throw fail(`${label} CLI ended by a signal`);
    if (task.lingering) throw fail(`${label} CLI left a process behind`);
    return { status: child.exitCode, ...output };
  }

  const refuseUpgraded = instance => { if (upgraded.has(instance?.data)) throw fail("released version on an upgraded instance"); };
  async function legacy(instance, args, overrides) {
    refuseUpgraded(instance);
    return command(released, instance, args, overrides);
  }
  const modern = (instance, args, overrides) => command(candidate, instance, args, overrides);

  /**
   * Ends one process: SIGTERM, then SIGKILL after the deadline. True only for an orderly end with exit code 0. A
   * controller answers one SIGTERM with its orderly stop and dies of a second, so every caller shares one stop.
   */
  const stop = task => task.stopping ??= end(task);
  async function end(task) {
    const { child } = task;
    child.kill("SIGTERM");
    if (!await within(task.closed, STOP_MS)) {
      child.kill("SIGKILL");
      await within(task.closed, 2 * KILL_MS);
      return false;
    }
    return child.exitCode === 0 && !task.lingering;
  }

  /** The controller publishes its access record, with its own process ID, after its listener and its admin socket. */
  async function ready(task, instance, port) {
    const deadline = Date.now() + READY_MS;
    while (Date.now() < deadline) {
      if (closing) throw fail("runtime is closing");
      if (!running.has(task)) throw fail("released controller ended before readiness");
      try {
        const access = JSON.parse(await readFile(join(instance.state, "service-access.json"), "utf8"));
        if (access.pid === task.child.pid && access.localDashboardEndpoint === `http://127.0.0.1:${port}`) return;
      } catch { /* Not published yet. */ }
      await pause(100);
    }
    throw fail("released controller was not ready in time");
  }

  async function serveLegacy(instance, action) {
    refuseUpgraded(instance);
    await prepare(instance);
    const port = await freePort();
    const task = launch(released, instance, ["start", "--service-mode", "--no-open", "--no-mcp", "--host", "127.0.0.1", "--port", String(port), "--browse-root", instance.home]);
    task.child.stdout?.resume(); task.child.stderr?.resume();
    let value, failure = null;
    try {
      await ready(task, instance, port);
      value = await Promise.race([action(), task.closed.then(() => { throw fail("released controller ended early"); })]);
    } catch (error) { failure = { error }; }
    const orderly = await stop(task);
    if (failure) throw failure.error;
    if (!orderly) throw fail("released controller did not stop cleanly");
    return value;
  }

  /** One candidate maintenance command that must succeed, as its JSON answer. `name` is a literal of this file. */
  async function maintain(instance, name, args) {
    const { status, stdout } = await modern(instance, args);
    if (status !== 0) throw fail(`candidate ${name} failed`);
    try { return JSON.parse(stdout); } catch { throw fail(`candidate ${name} returned no JSON`); }
  }
  /**
   * The operator's explicit path to the candidate: a trusted fence, then the inspected upgrade. An installation without
   * a fence (0.1.1) establishes one, and that of 0.2.0 has one. A restored installation of either release resumes in
   * token mode, which quarantines its old credentials and leaves it without an installation token.
   */
  async function upgrade(instance) {
    await prepare(instance);
    upgraded.add(instance.data);
    const backups = join(dirname(instance.data), "maintenance");
    const fence = await maintain(instance, "fence inspection", ["auth", "fence", "inspect"]);
    if (fence.trusted !== true) {
      if (!HASH.test(fence.preflight)) throw fail("candidate fence inspection has no preflight");
      let act;
      if (fence.establishmentAllowed === true) act = ["establish", "--expect", fence.preflight, "--backup-dir", backups];
      else if (fence.code === "security_fence_recovery_required") act = ["resume", "--expect", fence.preflight, "--mode", "token"];
      else throw fail("candidate fence is in an unexpected state");
      const settled = await maintain(instance, `fence ${act[0]}`, ["auth", "fence", ...act]);
      if (settled.trusted !== true || settled.changed !== true) throw fail("candidate fence is not trusted");
    }
    const plan = await maintain(instance, "upgrade inspection", ["upgrade", "inspect"]);
    if (plan.state !== "upgrade_needed" || !HASH.test(plan.planHash)) throw fail("candidate proposed no upgrade");
    const applied = await maintain(instance, "upgrade", ["upgrade", "apply", "--expect", plan.planHash, "--backup-dir", backups]);
    if (applied.state !== "current" || applied.alreadyApplied !== false || applied.planHash !== plan.planHash) throw fail("candidate did not apply the plan");
    const after = await maintain(instance, "upgrade confirmation", ["upgrade", "inspect"]);
    if (after.state !== "current" || after.schemaVersion !== applied.schemaVersion) throw fail("candidate upgrade is not current");
  }

  const instance = name => Object.freeze({ name, data: join(root, name, "data"), state: join(root, name, "state"), home: join(root, name, "home") });
  const ctx = Object.freeze({ root, version, source: instance("source"), twin: instance("twin"), fresh: instance("fresh"), legacy, modern, serveLegacy, upgrade });

  /** The last resort when this process exits without the cleanup below. */
  const abandon = () => { for (const { child } of running) child.kill("SIGKILL"); };
  for (const signal of SIGNALS) process.on(signal, interrupt);
  process.on("exit", abandon);
  let value, work, failure = null;
  try {
    for (const each of [ctx.source, ctx.twin, ctx.fresh]) await prepare(each);
    work = Promise.resolve(fn(ctx));
    value = await Promise.race([work, interruption]);
    if (running.size) throw fail("a process outlived its caller");
  } catch (error) { failure = { error }; }
  closing = true;
  await Promise.all([...running].map(stop));
  // An interrupted caller fails at its next command; it must not write below `root` once this has settled.
  if (work) await within(work.catch(() => { /* Reported above. */ }), KILL_MS);
  for (const signal of SIGNALS) process.off(signal, interrupt);
  if (running.size) throw fail("process cleanup was not confirmed");
  process.off("exit", abandon);
  if (failure) throw failure.error;
  return value;
}
