import { test } from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import fsPromises, { chmod, copyFile, link, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { PROCESS_CLEANUP_UNCONFIRMED } from "./package-archive-baselines.mjs";
import { withInstalledRuntime } from "./package-cutover-runtime.mjs";

const Database = createRequire(import.meta.url)("better-sqlite3");
const DRIVER = resolve(import.meta.dirname, "..", "node_modules", "better-sqlite3");
const only = { skip: process.platform !== "linux" };

/** Stands in for every installed CLI. `start` follows `plan.json` in the instance's home; the other commands are named below. */
const CLI = `
const { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
const args = process.argv.slice(2), [command, value] = args, option = name => args[args.indexOf(name) + 1];
const data = option("--data-dir"), state = option("--state-dir"), code = /^[0-9]$/.test(value) ? Number(value) : 0;
const sleeper = options => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], options);
const commands = {
  show: () => process.stdout.write(JSON.stringify({ args, cwd: process.cwd(), env: process.env, version: require("../../package.json").version })),
  exit: () => { process.stdout.write("out"); process.stderr.write("because"); process.exitCode = code; },
  // "held" fails as well, but only once its test writes "release" to the instance's home.
  backup: () => {
    if (args[2] === "killed") process.kill(process.pid, "SIGKILL");
    process.exitCode = args.includes("broken") || args.includes("held") ? 1 : 0;
    if (args[2] === "held") { writeFileSync("held", ""); const wait = setInterval(() => { if (existsSync("release")) clearInterval(wait); }, 20); }
  },
  // An inspection replaces and releases the locks of a dead process, keeps the plan and may leave shared memory. It fails
  // when "refuse" is in the instance's home. An apply that nothing interrupts ends by itself.
  upgrade: () => {
    if (value !== "inspect") return;
    for (const lock of [data + "/state.sqlite3.owner.lock", state + "/controller.lock"]) rmSync(lock, { force: true });
    mkdirSync(data + "/state.sqlite3.upgrade", { recursive: true, mode: 0o700 });
    writeFileSync(data + "/state.sqlite3.upgrade/plan.json", "plan", { mode: 0o600 });
    writeFileSync(data + "/state.sqlite3-shm", "1");
    process.exitCode = existsSync("refuse") ? 1 : 0;
  },
  // As after a restore: the first status is refused, everything else succeeds.
  auth: () => { process.exitCode = value === "status" ? 1 : 0; },
  note: () => { appendFileSync(data + "/notes", "x"); process.exitCode = code; },
  touch: () => { writeFileSync(data + "/state.sqlite3.owner.lock", "1"); writeFileSync(state + "/controller.lock", "1");
    writeFileSync(data + "/state.sqlite3-shm", "1"); writeFileSync(data + "/state.sqlite3-wal", ""); process.exitCode = 1; },
  flood: () => { const text = "x".repeat(1024 * 1024); const more = () => process.stdout.write(text, more); more(); },
  signal: () => process.kill(process.pid, "SIGKILL"),
  // Its own group and no shared output: only the inherited proof shows whose it is.
  orphan: () => { const child = sleeper({ detached: true, stdio: "ignore" }); child.unref(); writeFileSync("orphan", String(child.pid)); },
  // The same without the proof: once this command has ended, nothing shows whose it is. It ends by itself, at the latest
  // after half a minute, when its test writes "release" to the instance's home.
  stranger: () => {
    const waits = "setInterval(() => { if (require('node:fs').existsSync('release')) process.exit(0); }, 20); setTimeout(() => process.exit(0), 30000)";
    const child = spawn(process.execPath, ["-e", waits], { detached: true, stdio: "ignore", env: {} });
    child.unref(); writeFileSync("stranger", String(child.pid));
  },
  start: () => {
    const plan = existsSync("plan.json") ? JSON.parse(readFileSync("plan.json", "utf8")) : {};
    // The paths of a plan start in the instance's home. Nothing here waits for a descendant.
    if (plan.leaves) writeFileSync(plan.leaves, "1");
    if (plan.makes) mkdirSync(plan.makes);
    if (plan.widens) chmodSync(plan.widens, 0o750);
    if (plan.orphans) commands.orphan();
    if (plan.lingers) { const child = sleeper({ stdio: "inherit" }); child.unref(); writeFileSync("descendant", String(child.pid)); }
    if (plan.dies) process.kill(process.pid, "SIGKILL");
    if (plan.refuses) { process.stderr.write(plan.shows ? JSON.stringify({ args, env: process.env }) : "too new"); process.exitCode = plan.code ?? 1; return; }
    if (plan.strips) { const child = sleeper({ detached: true, stdio: "ignore", env: {} }); child.unref(); writeFileSync("stripped", String(child.pid)); }
    process.on("SIGTERM", () => process.exit(plan.exit ?? 0));
    setInterval(() => { if (existsSync("end")) process.exit(0); }, 20);
    writeFileSync("started", JSON.stringify({ pid: process.pid, args }));
    if (plan.hangs) return;
    const mcpEndpoint = "mcpEndpoint" in plan ? plan.mcpEndpoint : args.includes("--no-mcp") ? null : "http://127.0.0.1:" + option("--mcp-port") + "/mcp";
    writeFileSync(state + "/service-access.json", JSON.stringify({ pid: process.pid, localDashboardEndpoint: "http://127.0.0.1:" + option("--port"), mcpEndpoint }));
  },
};
commands[command]();
`;

async function privateRoot(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-rt-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function install(root, id, version = ["provisional", "candidate"].includes(id) ? "0.2.0" : id) {
  const packageRoot = join(root, "packages", id);
  await mkdir(join(packageRoot, "dist", "cli"), { recursive: true });
  await mkdir(join(packageRoot, "node_modules"));
  await symlink(DRIVER, join(packageRoot, "node_modules", "better-sqlite3"));
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "worktree-control", version }));
  await writeFile(join(packageRoot, "dist", "cli", "index.js"), CLI);
  return packageRoot;
}
async function runtime(t, fn, ids = ["0.1.0", "0.1.1", "0.2.0", "candidate"]) {
  const root = await privateRoot(t), packages = {};
  for (const id of ids) packages[id] = await install(root, id);
  return withInstalledRuntime({ root, packages }, fn);
}
/** The packages of the case with the provisional build. */
const PROVISIONAL = ["0.1.1", "0.2.0", "provisional", "candidate"];
const plan = (instance, value) => writeFile(join(instance.home, "plan.json"), JSON.stringify(value));
const fails = (promise, message) => assert.rejects(promise, { message: `archive: ${message}` });
const isPid = pid => Number.isSafeInteger(pid) && pid > 0;
/** Whether the process has ended; one that nobody collected yet has. A number that a test never captured is an error. */
async function ended(pid) {
  assert.ok(isPid(pid), "no process number was captured");
  try { return /^\d+ \(.*\) Z/s.test(await readFile(`/proc/${pid}/stat`, "utf8")); } catch { return true; }
}
/** Whether the process ends within five seconds. It only looks: a number alone is no reason to signal a process. */
async function endsSoon(pid) {
  for (let left = 250; left && !await ended(pid); left -= 1) await new Promise(accept => setTimeout(accept, 20));
  return ended(pid);
}
/** A case whose own failure an unconfirmed cleanup would replace. `passed` throws it, also when the case never completed. */
function recorded(fn) {
  let failure = new Error("the case did not complete");
  return { run: async (...given) => { try { await fn(...given); failure = null; } catch (error) { failure = error; throw error; } }, passed: () => { if (failure) throw failure; } };
}
/** Another program's process, bounded in time and ended by its test: it works in the directory and names it. */
function outsider(directory, cwd = directory) {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { cwd, detached: true, stdio: "ignore",
    env: { HOME: directory, TMPDIR: directory, LC_WTC_CUTOVER_PROOF: "00000000-0000-4000-8000-000000000000" } });
  const closed = new Promise(accept => { child.once("close", accept); child.once("error", accept); });
  return { alive: async () => child.exitCode === null && child.signalCode === null && !await ended(child.pid), end: () => { child.kill("SIGKILL"); return closed; } };
}
const started = async instance => JSON.parse(await readFile(join(instance.home, "started"), "utf8"));

test("a command gets the instance's directories and nothing else from this process", only, async t => {
  process.env.WORKTREE_CONTROL_OWNER_TOKEN = "ambient";
  t.after(() => { delete process.env.WORKTREE_CONTROL_OWNER_TOKEN; });
  const result = await runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    assert.ok(Object.isFrozen(instance) && Object.isFrozen(ctx));
    assert.deepEqual(instance, { name: "one", ...Object.fromEntries(["data", "state", "home"].map(each => [each, join(ctx.root, "instances", "one", each)])) });
    for (const each of ["data", "state", "home"]) assert.equal((await stat(instance[each])).mode & 0o777, 0o700);
    const { status, stdout, stderr } = await ctx.run("0.1.1", instance, ["show", "--limit", "5"], { WORKTREE_CONTROL_TOKEN: "synthetic" });
    assert.deepEqual([status, stderr], [0, ""]);
    const shown = JSON.parse(stdout), { LC_WTC_CUTOVER_PROOF: proof, ...env } = shown.env;
    assert.match(proof, /^[0-9a-f-]{36}$/);
    assert.deepEqual({ ...shown, env }, { args: ["show", "--limit", "5", "--data-dir", instance.data, "--state-dir", instance.state], cwd: instance.home, version: "0.1.1",
      env: { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", HOME: instance.home, TMPDIR: instance.home, WORKTREE_CONTROL_TOKEN: "synthetic" } });
    assert.deepEqual(await ctx.run("0.1.1", instance, ["exit", "7"]), { status: 7, stdout: "out", stderr: "because" });
    return { covered: true };
  });
  assert.deepEqual(result, { covered: true });
});

test("a refused argument, variable, package or instance starts nothing", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), other = await ctx.instance("two"), outside = "argument names a path outside the private root";
    // One step apart: the first ends beside the private root, the second directly in it.
    const escaping = "x/../../../../../y", within = "x/../../../../y";
    assert.equal(resolve(instance.home, escaping), join(dirname(ctx.root), "y"));
    assert.equal(resolve(instance.home, within), join(ctx.root, "y"));
    for (const [args, message] of [[[], "arguments name no command"], [["--port", "1"], "arguments name no command"], [["note", 1], "arguments are not a short list of text"],
      ["note", "arguments are not a short list of text"], [["note", "a\0b"], "arguments are not a short list of text"],
      ...["start", "service", "sandbox"].map(name => [[name], "command is not a finite command on one instance"]),
      [["note", "--data-dir", other.data], "arguments name an option of the runtime"], [["note", `--state-dir=${other.state}`], "arguments name an option of the runtime"],
      [["note", tmpdir()], outside], [["note", ctx.root], outside], [["note", "--backup-dir=/etc"], outside], [["note", "../../../.."], outside], [["note", escaping], outside]]) {
      await fails(ctx.run("0.1.1", instance, args), message);
    }
    for (const env of [{ PATH: "/bin" }, { HOME: "/" }, { NODE_OPTIONS: "--inspect" }, { WORKTREE_CONTROL_TOKEN: "" }, { WORKTREE_CONTROL_TOKEN: undefined }]) {
      await fails(ctx.run("0.1.1", instance, ["note"], env), "environment holds another variable or value");
    }
    await fails(ctx.run("0.1.1", instance, ["note"], null), "environment is not an object");
    for (const pkg of ["0.3.0", "constructor", undefined]) await fails(ctx.run(pkg, instance, ["note"]), "package is not installed for this case");
    for (const copy of [{ ...instance }, { name: "x", data: tmpdir(), state: tmpdir(), home: tmpdir() }, undefined]) {
      await fails(ctx.run("0.1.1", copy, ["note"]), "unknown instance");
      await fails(ctx.files(copy), "unknown instance");
      await fails(ctx.clone(copy, "three"), "unknown instance");
    }
    for (const name of ["", "..", "a/b", "-a", "a-", "a".repeat(25), "a.b", 1]) await fails(ctx.instance(name), "invalid instance name");
    await fails(ctx.instance("one"), "instance name was used before");
    await fails(ctx.clone(instance, "two"), "instance name was used before");
    for (const args of [["--port", "1"], ["--host=0.0.0.0"], ["--browse-root", other.home], ["--mcp-port", "1"], ["--mcp-port=1"], ["--no-mcp"]]) await fails(ctx.serve("0.1.1", instance, args, () => {}), "arguments name an option of the runtime");
    assert.deepEqual(await ctx.files(instance), {});
    // Nothing above counts as a run: the oldest package still may be the first.
    assert.equal((await ctx.run("0.1.0", instance, ["note", join(ctx.root, "backups")])).status, 0);
    assert.equal((await ctx.run("0.1.0", instance, ["note", within])).status, 0);
  });
});

test("packages only move an instance forward, and its clones with it", only, async t => {
  const older = "older package on an instance of a newer one", line = "other release of the same line on an instance";
  await runtime(t, async ctx => {
    const direct = await ctx.instance("direct"), other = await ctx.instance("other");
    await ctx.run("0.1.1", direct, ["note"]);
    await fails(ctx.run("0.1.0", direct, ["note"]), line);
    await ctx.run("0.1.0", other, ["note"]);
    await fails(ctx.serve("0.1.1", other, [], () => {}), line);
    const hop = await ctx.clone(direct, "hop");
    // Skipping 0.2.0 is allowed. A failed command counts as well.
    assert.equal((await ctx.run("candidate", direct, ["exit", "1"])).status, 1);
    for (const pkg of ["0.1.1", "0.2.0"]) await fails(ctx.run(pkg, direct, ["note"]), older);
    await fails(ctx.serve("0.2.0", direct, [], () => {}), older);
    await ctx.run("0.2.0", hop, ["note"]);
    await fails(ctx.run("0.1.1", hop, ["note"]), older);
    const late = await ctx.clone(hop, "late");
    await fails(ctx.run("0.1.1", late, ["note"]), older);
    await ctx.run("candidate", late, ["note"]);
    // The original stays where it was.
    await ctx.run("0.2.0", hop, ["note"]);
    assert.equal(await readFile(join(direct.data, "notes"), "utf8"), "x");
    assert.equal(await readFile(join(late.data, "notes"), "utf8"), "xxx");
  });
});

test("the provisional build stands between 0.2.0 and the candidate", only, async t => {
  const older = "older package on an instance of a newer one";
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    await ctx.run("0.2.0", instance, ["note"]);
    await ctx.run("provisional", instance, ["note"]);
    // Its version is that of 0.2.0, but not its place.
    for (const pkg of ["0.1.1", "0.2.0"]) await fails(ctx.run(pkg, instance, ["note"]), older);
    await fails(ctx.serve("0.2.0", instance, [], () => {}), older);
    const copy = await ctx.clone(instance, "two");
    await fails(ctx.run("0.2.0", copy, ["note"]), older);
    // In place and not on a clone, as the candidate meets a plan of the provisional build.
    assert.equal((await ctx.run("candidate", instance, ["exit", "1"])).status, 1);
    await fails(ctx.run("provisional", instance, ["note"]), older);
    await fails(ctx.serve("provisional", instance, [], () => {}), older);
    assert.equal((await ctx.run("provisional", copy, ["note"])).status, 0);
  }, PROVISIONAL);
});

test("a controller shares its instance with commands of its own package only", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    const value = await ctx.serve("0.2.0", instance, ["--user-backup-enabled"], async ({ port, url }) => {
      assert.equal(url, `http://127.0.0.1:${port}`);
      const { args } = await started(instance);
      assert.deepEqual(args, ["start", "--service-mode", "--no-open", "--no-mcp", "--host", "127.0.0.1", "--port", String(port), "--browse-root", instance.home,
        "--user-backup-enabled", "--data-dir", instance.data, "--state-dir", instance.state]);
      assert.equal((await ctx.run("0.2.0", instance, ["note"])).status, 0);
      await fails(ctx.run("candidate", instance, ["note"]), "another package uses the instance");
      await fails(ctx.serve("0.2.0", instance, [], () => {}), "instance already has a controller");
      for (const call of [() => ctx.files(instance), () => ctx.clone(instance, "two"), () => ctx.read(instance, () => {})]) await fails(call(), "instance is in use");
      return "value";
    });
    assert.equal(value, "value");
    assert.ok(await ended((await started(instance)).pid));
    // The refused candidate did not count as a run.
    assert.equal((await ctx.run("0.2.0", instance, ["note"])).status, 0);
  });
});

test("the released 0.2.0 starts with MCP on a port of its own, and only on request", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), mcp = { mcp: true };
    const value = await ctx.serve("0.2.0", instance, ["--user-backup-enabled"], async given => {
      const { port, url, mcpUrl } = given, { args } = await started(instance), mcpPort = args[args.indexOf("--mcp-port") + 1];
      assert.ok(Object.isFrozen(given));
      assert.deepEqual(given, { port, url: `http://127.0.0.1:${port}`, mcpUrl: `http://127.0.0.1:${mcpPort}/mcp` });
      assert.match(mcpPort, /^[1-9][0-9]{3,4}$/);
      assert.notEqual(mcpPort, String(port));
      assert.deepEqual(args, ["start", "--service-mode", "--no-open", "--mcp-port", mcpPort, "--host", "127.0.0.1", "--port", String(port), "--browse-root", instance.home,
        "--user-backup-enabled", "--data-dir", instance.data, "--state-dir", instance.state]);
      assert.equal(JSON.parse(await readFile(join(instance.state, "service-access.json"), "utf8")).mcpEndpoint, mcpUrl);
      return "value";
    }, mcp);
    assert.equal(value, "value");
    assert.ok(await ended((await started(instance)).pid));
    // The request holds for one start, and without it the action gets what it always got.
    await ctx.serve("0.2.0", instance, [], async given => {
      assert.deepEqual(Object.keys(given), ["port", "url"]);
      const { args } = await started(instance);
      assert.ok(args.includes("--no-mcp") && !args.includes("--mcp-port"));
    });
  });
});

test("MCP is refused for every other package, option and listener argument before a start", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), never = () => assert.fail("the controller must not start"), mcp = { mcp: true };
    for (const pkg of ["0.1.0", "0.1.1", "provisional", "candidate"]) await fails(ctx.serve(pkg, instance, [], never, mcp), "only the released 0.2.0 may start with MCP");
    for (const options of [null, true, {}, [], { mcp: false }, { mcp: 1 }, { mcp: true, port: 1 }, { mcpPort: 1 }]) await fails(ctx.serve("0.2.0", instance, [], never, options), "unknown controller option");
    for (const args of [["--mcp-port", "1"], ["--mcp-port=1"], ["--no-mcp"], ["--no-mcp=1"], ["--port", "1"]]) await fails(ctx.serve("0.2.0", instance, args, never, mcp), "arguments name an option of the runtime");
    assert.deepEqual(await ctx.files(instance), {});
    // None of them counts as a run.
    assert.equal((await ctx.run("0.1.0", instance, ["note"])).status, 0);
  }, ["0.1.0", ...PROVISIONAL]);
});

test("a controller that publishes another MCP endpoint is stopped before the callback", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), never = () => assert.fail("not ready"), mcp = { mcp: true };
    // No endpoint, another port, another path. Each fails at once and not at the deadline for readiness.
    for (const mcpEndpoint of [null, "http://127.0.0.1:1/mcp", "http://127.0.0.1:1/"]) {
      await plan(instance, { mcpEndpoint });
      const begun = performance.now();
      await fails(ctx.serve("0.2.0", instance, [], never, mcp), "controller published another MCP endpoint");
      assert.ok(performance.now() - begun < 15_000);
      assert.ok(await ended((await started(instance)).pid));
    }
    await plan(instance, { refuses: true });
    await fails(ctx.serve("0.2.0", instance, [], never, mcp), "controller ended before readiness");
    // The instance is free again.
    await plan(instance, {});
    assert.equal(await ctx.serve("0.2.0", instance, [], () => 1, mcp), 1);
  });
});

test("a controller that ends early or not cleanly fails its call after the callback has settled", only, async t => {
  await runtime(t, async ctx => {
    const early = await ctx.instance("early"), unclean = await ctx.instance("unclean"), order = [];
    await fails(ctx.serve("0.2.0", early, [], async () => {
      await writeFile(join(early.home, "end"), "");
      await new Promise(accept => setTimeout(accept, 500));
      order.push("callback");
    }).finally(() => order.push("call")), "controller ended early");
    assert.deepEqual(order, ["callback", "call"]);
    await plan(unclean, { exit: 3 });
    await fails(ctx.serve("0.2.0", unclean, [], () => {}), "controller did not stop cleanly");
    await plan(unclean, { refuses: true });
    await fails(ctx.serve("0.2.0", unclean, [], () => assert.fail("not ready")), "controller ended before readiness");
    await plan(unclean, {});
    await fails(ctx.serve("0.2.0", unclean, [], () => { throw new Error("archive: first failure"); }), "first failure");
    assert.ok(await ended((await started(unclean)).pid));
  });
});

test("a start that fails, a signal and too much output are failures with a confirmed end", only, async t => {
  const { execPath } = process;
  t.after(() => { process.execPath = execPath; });
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    process.execPath = join(ctx.root, "missing");
    try {
      await fails(ctx.run("0.1.1", instance, ["note"]), "installed CLI could not be started");
      await fails(ctx.serve("0.1.1", instance, [], () => {}), "installed CLI could not be started");
    } finally { process.execPath = execPath; }
    await fails(ctx.run("0.1.1", instance, ["signal"]), "installed CLI ended by a signal");
    await fails(ctx.run("0.1.1", instance, ["flood"]), "installed CLI wrote too much output");
    assert.deepEqual(await ctx.files(instance), {});
  });
});

test("a clone is an independent copy, and links are refused", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), nested = join(instance.home, "repository", "objects");
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, "object"), "content");
    await chmod(join(nested, "object"), 0o444);
    await chmod(nested, 0o500);
    await writeFile(join(instance.data, "state.sqlite3-wal"), "frames");
    const before = await ctx.files(instance);
    assert.deepEqual(Object.keys(before), ["data/state.sqlite3-wal", "home/repository/objects/object"]);
    assert.equal(before["home/repository/objects/object"], "ed7002b439e9ac845f22357d822bac1444730fbdb6016d3ec9432297b9ec9f73");
    const copy = await ctx.clone(instance, "two");
    assert.equal((await stat(join(copy.home, "repository", "objects"))).mode & 0o777, 0o500);
    assert.deepEqual(await ctx.files(copy), before);
    for (const each of [instance, copy]) await chmod(join(each.home, "repository", "objects"), 0o700);
    await writeFile(join(copy.data, "state.sqlite3-wal"), "");
    await writeFile(join(copy.home, "yarn.lock"), "content");
    assert.deepEqual(await ctx.files(instance), before);
    // An empty write-ahead log says nothing; a lock file of a repository is an ordinary file.
    assert.deepEqual(Object.keys(await ctx.files(copy)), ["home/repository/objects/object", "home/yarn.lock"]);
    await symlink(tmpdir(), join(copy.home, "link"));
    await fails(ctx.files(copy), "instance holds a link or a special file");
    await fails(ctx.clone(copy, "three"), "instance holds a link or a special file");
    await rm(copy.state, { recursive: true });
    await symlink(tmpdir(), copy.state);
    await fails(ctx.run("0.1.1", copy, ["note"]), "instance directory was replaced");
  });
});

/** A stopped instance whose last write is only in its write-ahead log. */
async function database(root, instance) {
  const directory = await mkdtemp(join(root, "source-")), path = join(directory, "state.sqlite3"), writer = new Database(path);
  try {
    writer.pragma("journal_mode = WAL"); writer.pragma("wal_autocheckpoint = 0");
    writer.exec("CREATE TABLE notes (id INTEGER PRIMARY KEY, body BLOB)");
    writer.pragma("wal_checkpoint(TRUNCATE)");
    writer.prepare("INSERT INTO notes (body) VALUES (?)").run(Buffer.from("late"));
    for (const suffix of ["", "-wal"]) await copyFile(`${path}${suffix}`, join(instance.data, `state.sqlite3${suffix}`));
  } finally { writer.close(); }
}

test("a read sees the log of a stopped database and can change nothing", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    await fails(ctx.read(instance, () => {}), "instance has no database");
    await database(ctx.root, instance);
    const before = await ctx.files(instance), listing = await readdir(instance.data);
    assert.ok(before["data/state.sqlite3-wal"]);
    let kept;
    const rows = await ctx.read(instance, db => { kept = db; return db.prepare("SELECT id, body FROM notes").all(); });
    assert.deepEqual(rows.map(({ id, body }) => [id, Buffer.from(body).toString("utf8")]), [[1, "late"]]);
    assert.equal(kept.open, false);
    assert.notEqual(kept.name, join(instance.data, "state.sqlite3"));
    await assert.rejects(ctx.read(instance, db => db.exec("DELETE FROM notes")), { code: "SQLITE_READONLY" });
    await fails(ctx.read(instance, async () => { throw new Error("late"); }), "database read is not synchronous");
    for (const leak of [db => db, db => [db.prepare("SELECT 1")], () => ({ call() {} })]) await fails(ctx.read(instance, leak), "database read returned more than plain values");
    assert.deepEqual(await readdir(instance.data), listing);
    assert.deepEqual(await ctx.files(instance), before);
    assert.deepEqual((await readdir(ctx.root)).filter(name => name.startsWith("read-")), []);
    await writeFile(join(instance.data, "state.sqlite3-journal"), "hot");
    await fails(ctx.read(instance, () => {}), "instance has an unfinished transaction");
  });
});

const CURRENT = "user-schedules.json", KEPT = "user-schedules.format-2.json", LEDGER_LIMIT = 4 * 1024 * 1024;
const ledgerPath = (instance, name = "") => join(instance.data, "state.sqlite3.backup-operations", name);
/** A ledger as the packages leave it: a private file in a private directory. */
async function putLedger(instance, name, content) {
  await mkdir(ledgerPath(instance), { recursive: true, mode: 0o700 });
  await writeFile(ledgerPath(instance, name), content, { mode: 0o600 });
}
async function restored(ctx, name) {
  const instance = await ctx.instance(name);
  assert.equal((await ctx.run("0.2.0", instance, ["backup", "restore", "kept"])).status, 0);
  return instance;
}
const UNSAFE_LEDGER = "ledger is not a private file of a valid size", UNSAFE_DIRECTORY = "ledger directory is not private";
const NOT_RESTORED = "ledger copy needs a restored 0.2.0 instance before its first start";

test("a ledger is read from a stopped instance by one of its two names", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    assert.equal(await ctx.readLedger(instance, CURRENT), null);
    assert.deepEqual(await readdir(instance.data), []);
    await putLedger(instance, CURRENT, "current");
    assert.equal(await ctx.readLedger(instance, KEPT), null);
    await putLedger(instance, KEPT, "kept");
    const before = await ctx.files(instance), bytes = await ctx.readLedger(instance, CURRENT);
    assert.ok(Buffer.isBuffer(bytes));
    assert.deepEqual([bytes.toString("utf8"), (await ctx.readLedger(instance, KEPT)).toString("utf8")], ["current", "kept"]);
    assert.deepEqual(await ctx.files(instance), before);
    for (const name of ["user-schedules.format-1.json", "handoff.json", `./${CURRENT}`, `../${CURRENT}`, ledgerPath(instance, CURRENT), "", undefined, [CURRENT]]) {
      await fails(ctx.readLedger(instance, name), "unknown ledger name");
    }
    await fails(ctx.readLedger({ ...instance }, CURRENT), "unknown instance");
    await ctx.serve("0.2.0", instance, [], () => fails(ctx.readLedger(instance, CURRENT), "instance is in use"));
  });
});

test("a ledger that is not a private, bounded, regular file is refused", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), path = ledgerPath(instance, CURRENT), other = join(ctx.root, "other");
    await writeFile(other, "other", { mode: 0o600 });
    await mkdir(ledgerPath(instance), { mode: 0o700 });
    for (const place of [
      () => symlink(other, path), () => symlink(join(ctx.root, "missing"), path), () => link(other, path), () => mkdir(path, { mode: 0o700 }),
      () => { execFileSync("mkfifo", ["-m", "600", path]); }, () => writeFile(path, "", { mode: 0o600 }), () => writeFile(path, Buffer.alloc(LEDGER_LIMIT + 1), { mode: 0o600 }),
      async () => { await writeFile(path, "x"); await chmod(path, 0o640); },
    ]) {
      await place();
      await fails(ctx.readLedger(instance, CURRENT), UNSAFE_LEDGER);
      await rm(path, { recursive: true });
    }
    await writeFile(path, Buffer.alloc(LEDGER_LIMIT), { mode: 0o600 });
    assert.equal((await ctx.readLedger(instance, CURRENT)).length, LEDGER_LIMIT);

    for (const directory of [ledgerPath(instance), instance.data]) {
      await chmod(directory, 0o750);
      await fails(ctx.readLedger(instance, CURRENT), UNSAFE_DIRECTORY);
      await chmod(directory, 0o700);
    }
    const elsewhere = join(ctx.root, "elsewhere");
    await rename(ledgerPath(instance), elsewhere);
    await symlink(elsewhere, join(instance.data, "state.sqlite3.backup-operations"));
    await fails(ctx.readLedger(instance, CURRENT), UNSAFE_DIRECTORY);
  });
});

test("a ledger goes to a restored 0.2.0 instance before its first start", only, async t => {
  await runtime(t, async ctx => {
    const source = await ctx.instance("source"), first = await restored(ctx, "first"), second = await restored(ctx, "second");
    await ctx.serve("0.2.0", source, [], () => putLedger(source, CURRENT, "format 2"));
    // A finite command of the candidate, such as the repair, does not rewrite the ledger; its controller does.
    await ctx.run("candidate", source, ["note"]);
    const before = await ctx.files(source);
    assert.equal(await ctx.copyLedger(source, first, CURRENT), undefined);
    assert.equal(await readFile(ledgerPath(first, CURRENT), "utf8"), "format 2");
    assert.equal((await stat(ledgerPath(first))).mode & 0o777, 0o700);
    assert.equal((await stat(ledgerPath(first, CURRENT))).mode & 0o777, 0o600);
    assert.deepEqual(await ctx.files(source), before);

    await ctx.serve("candidate", source, [], async () => { await putLedger(source, CURRENT, "format 3"); await putLedger(source, KEPT, "kept"); });
    for (const each of [source, await ctx.clone(source, "copy")]) await fails(ctx.copyLedger(each, second, CURRENT), "ledger belongs to a newer package");
    assert.deepEqual(await readdir(second.data), []);
    // A directory that a package has made is used as it is, with what it holds.
    await mkdir(ledgerPath(second), { mode: 0o700 });
    await writeFile(ledgerPath(second, "handoff.json"), "{}", { mode: 0o600 });
    await ctx.copyLedger(source, second, KEPT);
    assert.deepEqual((await readdir(ledgerPath(second))).sort(), ["handoff.json", CURRENT]);
    assert.equal(await readFile(ledgerPath(second, CURRENT), "utf8"), "kept");
    assert.equal(await ctx.serve("0.2.0", second, [], () => 1), 1);
    await rm(ledgerPath(second, CURRENT));
    await fails(ctx.copyLedger(source, second, KEPT), NOT_RESTORED);
  });
});

test("the provisional build is newer than 0.2.0 for a ledger as well", only, async t => {
  await runtime(t, async ctx => {
    const source = await ctx.instance("source"), target = await restored(ctx, "target"), other = await ctx.instance("other");
    await ctx.serve("0.2.0", source, [], () => putLedger(source, CURRENT, "format 2"));
    await ctx.run("provisional", source, ["note"]);
    // A restore by the provisional build is none by 0.2.0, whatever its version.
    assert.equal((await ctx.run("provisional", other, ["backup", "restore", "kept"])).status, 0);
    await fails(ctx.copyLedger(source, other, CURRENT), NOT_RESTORED);

    await plan(source, { refuses: true });
    const refusing = await ctx.clone(source, "refusing");
    await plan(source, {});
    const starting = await ctx.clone(source, "starting");
    await ctx.refusalProbe("candidate", refusing, ["start"], () => true);
    await fails(ctx.refusalProbe("candidate", starting, ["start"], () => true), "candidate started on a provisional instance");
    // Only the candidate that did start may have rewritten the ledger.
    await fails(ctx.copyLedger(starting, target, CURRENT), "ledger belongs to a newer package");
    await ctx.serve("provisional", source, [], () => putLedger(source, KEPT, "kept"));
    await fails(ctx.copyLedger(source, target, CURRENT), "ledger belongs to a newer package");
    assert.equal(await ctx.readLedger(target, CURRENT), null);
    await ctx.copyLedger(refusing, target, CURRENT);
    assert.equal(await readFile(ledgerPath(target, CURRENT), "utf8"), "format 2");
  }, PROVISIONAL);
});

test("a refused ledger copy leaves its target as it was", only, async t => {
  await runtime(t, async ctx => {
    const source = await ctx.instance("source"), target = await restored(ctx, "target");
    await fails(ctx.copyLedger(source, target, CURRENT), "ledger to copy does not exist");
    await putLedger(source, CURRENT, "content");
    await fails(ctx.copyLedger(source, target, KEPT), "ledger to copy does not exist");
    await fails(ctx.copyLedger(source, target, "handoff.json"), "unknown ledger name");
    await fails(ctx.copyLedger(target, target, CURRENT), "ledger copy needs two instances");
    for (const [from, to] of [[{ ...source }, target], [source, { ...target }]]) await fails(ctx.copyLedger(from, to, CURRENT), "unknown instance");
    await ctx.serve("0.2.0", source, [], () => fails(ctx.copyLedger(source, target, CURRENT), "instance is in use"));

    const blank = await ctx.instance("blank"), broken = await ctx.instance("broken"), newer = await restored(ctx, "newer"), candidate = await ctx.instance("candidate");
    await ctx.run("0.2.0", blank, ["backup", "list"]);
    assert.equal((await ctx.run("0.2.0", broken, ["backup", "restore", "broken"])).status, 1);
    await ctx.run("candidate", newer, ["note"]);
    await ctx.run("candidate", candidate, ["backup", "restore", "kept"]);
    for (const each of [blank, broken, newer, candidate, await ctx.clone(target, "clone")]) {
      await fails(ctx.copyLedger(source, each, CURRENT), NOT_RESTORED);
      assert.equal(await ctx.readLedger(each, CURRENT), null);
    }

    // The directory and the file are made without the right to read them, so the check of the finished copy fails.
    const umask = process.umask(0o400);
    try { await fails(ctx.copyLedger(source, target, CURRENT), UNSAFE_DIRECTORY); } finally { process.umask(umask); }
    assert.deepEqual(await readdir(target.data), []);

    const path = ledgerPath(target, CURRENT), missing = join(ctx.root, "missing");
    await putLedger(target, CURRENT, "existing");
    await fails(ctx.copyLedger(source, target, CURRENT), "restored instance already has a ledger");
    assert.equal(await readFile(path, "utf8"), "existing");
    await rm(path);
    await symlink(missing, path);
    await fails(ctx.copyLedger(source, target, CURRENT), "restored instance already has a ledger");
    await assert.rejects(stat(missing), { code: "ENOENT" });
    await rm(path);
    await chmod(ledgerPath(source, CURRENT), 0o644);
    await fails(ctx.copyLedger(source, target, CURRENT), UNSAFE_LEDGER);
    await chmod(ledgerPath(source, CURRENT), 0o600);
    await chmod(ledgerPath(target), 0o755);
    await fails(ctx.copyLedger(source, target, CURRENT), UNSAFE_DIRECTORY);
    assert.deepEqual(await readdir(ledgerPath(target)), []);
    await chmod(ledgerPath(target), 0o700);
    // None of these refusals used the target up.
    await ctx.copyLedger(source, target, CURRENT);
    assert.equal(await readFile(path, "utf8"), "content");
  });
});

test("a ledger needs a restore by 0.2.0 itself, on an instance that is no clone", only, async t => {
  await runtime(t, async ctx => {
    const source = await ctx.instance("source"), other = await ctx.instance("other"), target = await restored(ctx, "target");
    await putLedger(source, CURRENT, "content");
    const succeeds = async (pkg, instance, args) => assert.equal((await ctx.run(pkg, instance, args)).status, 0);

    // A later command of 0.2.0 does not make the restore of another release its own.
    await succeeds("0.1.1", other, ["backup", "restore", "kept"]);
    await succeeds("0.2.0", other, ["note"]);
    // Neither does a restore make a clone a fresh instance, of a blank origin or of a restored one.
    const copies = [await ctx.clone(await ctx.instance("blank"), "blank-copy"), await ctx.clone(target, "target-copy")];
    for (const each of copies) await succeeds("0.2.0", each, ["backup", "restore", "kept"]);
    for (const each of [other, ...copies]) {
      await fails(ctx.copyLedger(source, each, CURRENT), NOT_RESTORED);
      assert.equal(await ctx.readLedger(each, CURRENT), null);
    }

    // What an operator runs between the restore and the copy: the refused status, the resume and the new token.
    assert.equal((await ctx.run("0.2.0", target, ["auth", "status"])).status, 1);
    for (const args of [["fence", "inspect"], ["fence", "resume", "--expect", "0", "--mode", "token"], ["token", "generate"]]) await succeeds("0.2.0", target, ["auth", ...args]);
    await ctx.copyLedger(source, target, CURRENT);
    assert.equal(await readFile(ledgerPath(target, CURRENT), "utf8"), "content");
  });
});

test("a restore that fails ends what an earlier one allowed, until another succeeds", only, async t => {
  await runtime(t, async ctx => {
    const source = await ctx.instance("source"), target = await restored(ctx, "target");
    await putLedger(source, CURRENT, "content");
    const backup = (...args) => ctx.run("0.2.0", target, ["backup", ...args]);
    const refused = async () => {
      await fails(ctx.copyLedger(source, target, CURRENT), NOT_RESTORED);
      assert.deepEqual(await readdir(target.data), []);
    };
    assert.equal((await backup("restore", "broken")).status, 1);
    await refused();
    // Another command that succeeds is no restore.
    assert.equal((await backup("list")).status, 0);
    await refused();
    // A directory or a key named like the verb is no restore.
    const unrelated = async () => {
      assert.equal((await backup("create", "restore")).status, 0);
      assert.equal((await backup("list", "--idempotency-key", "restore")).status, 0);
      assert.equal((await backup("--idempotency-key", "restore", "list")).status, 0);
    };

    // A restore without an exit code, and one whose option comes first.
    assert.equal((await backup("restore", "kept")).status, 0);
    await fails(backup("restore", "killed"), "installed CLI ended by a signal");
    await refused();
    assert.equal((await backup("restore", "kept")).status, 0);
    assert.equal((await backup("--idempotency-key", "key", "restore", "broken")).status, 1);
    await refused();
    // They allow nothing again after a failed restore.
    await unrelated();
    await refused();

    // An option-first restore that succeeds allows the copy again.
    assert.equal((await backup("--idempotency-key", "key", "restore", "kept")).status, 0);
    // Nor do they take anything away.
    await unrelated();
    await ctx.copyLedger(source, target, CURRENT);
    assert.equal(await readFile(ledgerPath(target, CURRENT), "utf8"), "content");
  });
});

test("restores of one instance do not overlap, and other commands still may", only, async t => {
  await runtime(t, async ctx => {
    const source = await ctx.instance("source"), target = await restored(ctx, "target");
    await putLedger(source, CURRENT, "content");
    const restore = name => ctx.run("0.2.0", target, ["backup", "restore", name]);
    const held = restore("held"), settled = held.catch(() => {});
    try {
      for (let left = 250; left && !(await readdir(target.home)).includes("held"); left -= 1) await new Promise(accept => setTimeout(accept, 20));
      assert.ok((await readdir(target.home)).includes("held"));
      // Its success would otherwise hide the later failure of the one that still runs.
      await fails(restore("kept"), "instance already has a restore");
      assert.equal((await ctx.run("0.2.0", target, ["backup", "list"])).status, 0);
      await fails(ctx.copyLedger(source, target, CURRENT), "instance is in use");
    } finally { await writeFile(join(target.home, "release"), ""); await settled; }
    assert.equal((await held).status, 1);
    await fails(ctx.copyLedger(source, target, CURRENT), NOT_RESTORED);
    assert.deepEqual(await readdir(target.data), []);
    // The refused restore and the failed one leave the instance usable.
    assert.equal((await restore("kept")).status, 0);
    await ctx.copyLedger(source, target, CURRENT);
    assert.equal(await readFile(ledgerPath(target, CURRENT), "utf8"), "content");
  });
});

test("a ledger copy that cannot make its directory removes no other one", only, async t => {
  await runtime(t, async ctx => {
    const source = await ctx.instance("source"), target = await restored(ctx, "target"), directory = join(target.data, "state.sqlite3.backup-operations");
    await putLedger(source, CURRENT, "content");
    // Something else makes the directory after the copy has found none, so the copy's own call fails.
    const make = fsPromises.mkdir;
    let foreign = null;
    const mocked = t.mock.method(fsPromises, "mkdir", async (path, options) => {
      if (path === directory && foreign === null) { await make(path, options); foreign = (await stat(path)).ino; }
      return make(path, options);
    });
    syncBuiltinESMExports();
    try { await fails(ctx.copyLedger(source, target, CURRENT), "ledger copy failed"); } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
    assert.notEqual(foreign, null);
    assert.equal((await stat(directory)).ino, foreign);
    assert.deepEqual(await readdir(directory), []);
    // The refusal did not use the target up.
    await ctx.copyLedger(source, target, CURRENT);
    assert.equal(await readFile(ledgerPath(target, CURRENT), "utf8"), "content");
  });
});

test("a refusal probe accepts one exact refusal by an older package on a clone", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), yes = () => true;
    await ctx.run("0.2.0", instance, ["note"]);
    await fails(ctx.refusalProbe("0.1.1", instance, ["exit", "1"], yes), "refusal probe needs a clone");
    const clone = await ctx.clone(instance, "two");
    for (const pkg of ["0.2.0", "candidate"]) await fails(ctx.refusalProbe(pkg, clone, ["exit", "1"], yes), "refusal probe needs an older package");
    await fails(ctx.refusalProbe("0.1.1", clone, ["exit", "1"]), "refusal probe has no expectation");
    await fails(ctx.refusalProbe("0.1.1", clone, ["start", "--host", "0.0.0.0"], yes), "command is not a finite command on one instance");

    let seen;
    assert.equal(await ctx.refusalProbe("0.1.1", clone, ["exit", "1"], output => { seen = output; return true; }), undefined);
    assert.deepEqual(seen, { status: 1, stdout: "out", stderr: "because" });
    // Locks, shared memory and an empty log are no change.
    await ctx.refusalProbe("0.1.1", clone, ["touch"], yes);
    for (const status of ["0", "2"]) await fails(ctx.refusalProbe("0.1.1", clone, ["exit", status], yes), "older package did not refuse the instance");
    for (const answer of [() => false, () => 1, async () => true]) await fails(ctx.refusalProbe("0.1.1", clone, ["exit", "1"], answer), "older package refused for another reason");
    await fails(ctx.refusalProbe("0.1.1", clone, ["note", "1"], yes), "refused command changed the instance");
    // A probe is no run: the clone keeps its package.
    await fails(ctx.run("0.1.1", clone, ["note"]), "older package on an instance of a newer one");
    assert.equal((await ctx.run("0.2.0", clone, ["note"])).status, 0);
  });
});

test("a probed start must refuse, and one that becomes ready is stopped", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    await ctx.run("candidate", instance, ["note"]);
    await plan(instance, { refuses: true });
    const refusing = await ctx.clone(instance, "refusing");
    await ctx.refusalProbe("0.2.0", refusing, ["start"], ({ status, stderr }) => status === 1 && stderr === "too new");
    await plan(instance, {});
    const starting = await ctx.clone(instance, "starting");
    await fails(ctx.refusalProbe("0.2.0", starting, ["start"], () => true), "older package started on a newer instance");
    const { pid, args } = await started(starting);
    assert.ok(await ended(pid));
    assert.equal(args[args.indexOf("--host") + 1], "127.0.0.1");
  });
});

test("the candidate may be probed on a clone of the provisional build, and nowhere else", only, async t => {
  const older = "refusal probe needs an older package", yes = () => true;
  await runtime(t, async ctx => {
    const blank = await ctx.instance("blank"), released = await ctx.instance("released"), instance = await ctx.instance("one"), frozen = await ctx.instance("frozen");
    await ctx.run("0.2.0", released, ["note"]);
    await ctx.run("provisional", instance, ["note"]);
    await ctx.run("candidate", frozen, ["note"]);
    await fails(ctx.refusalProbe("candidate", instance, ["exit", "1"], yes), "refusal probe needs a clone");
    for (const [from, name, pkgs] of [[blank, "blank-copy", ["provisional", "candidate"]], [released, "old-copy", ["0.2.0", "provisional", "candidate"]],
      [instance, "one-copy", ["provisional"]], [frozen, "frozen-copy", ["candidate"]]]) {
      const copy = await ctx.clone(from, name), before = await ctx.files(copy);
      for (const pkg of pkgs) await fails(ctx.refusalProbe(pkg, copy, ["note", "1"], yes), older);
      assert.deepEqual(await ctx.files(copy), before);
    }

    const clone = await ctx.clone(instance, "two");
    await fails(ctx.refusalProbe("candidate", clone, ["exit", "1"]), "refusal probe has no expectation");
    await fails(ctx.refusalProbe("candidate", clone, ["start", "--host", "0.0.0.0"], yes), "command is not a finite command on one instance");
    await ctx.serve("provisional", clone, [], () => fails(ctx.refusalProbe("candidate", clone, ["exit", "1"], yes), "instance is in use"));
    let seen;
    await ctx.refusalProbe("candidate", clone, ["exit", "1"], output => { seen = output; return true; });
    assert.deepEqual(seen, { status: 1, stdout: "out", stderr: "because" });
    await fails(ctx.refusalProbe("candidate", clone, ["exit", "1"], () => false), "candidate refused for another reason");
    // Nothing was written, so the next probe still finds a clone of the provisional build, and so do older packages.
    await ctx.refusalProbe("candidate", clone, ["touch"], yes);
    for (const pkg of ["0.1.1", "0.2.0"]) await ctx.refusalProbe(pkg, clone, ["exit", "1"], yes);
    await fails(ctx.run("0.2.0", clone, ["note"]), "older package on an instance of a newer one");
    assert.equal((await ctx.run("provisional", clone, ["note"])).status, 0);
    // The reverse is the ordinary probe of an older package.
    const reverse = await ctx.clone(frozen, "reverse");
    await ctx.refusalProbe("provisional", reverse, ["exit", "1"], yes);
    await fails(ctx.refusalProbe("provisional", reverse, ["exit", "0"], yes), "older package did not refuse the instance");
    await fails(ctx.run("provisional", reverse, ["note"]), "older package on an instance of a newer one");
  }, PROVISIONAL);
});

test("a candidate that does not refuse a clone of the provisional build keeps it", only, async t => {
  await runtime(t, async ctx => {
    const instance = await ctx.instance("one"), yes = () => true;
    await ctx.run("provisional", instance, ["note"]);
    for (const [name, args, message] of [["exits", ["exit", "0"], "candidate did not refuse the instance"], ["other", ["exit", "2"], "candidate did not refuse the instance"],
      ["writes", ["note", "1"], "refused command changed the instance"], ["starts", ["start"], "candidate started on a provisional instance"]]) {
      const clone = await ctx.clone(instance, name);
      await fails(ctx.refusalProbe("candidate", clone, args, yes), message);
      if (name === "starts") assert.ok(await ended((await started(clone)).pid));
      // The candidate may have written, so the clone is its own now, and so is a copy.
      for (const each of [clone, await ctx.clone(clone, `${name}-copy`)]) {
        await fails(ctx.run("provisional", each, ["note"]), "older package on an instance of a newer one");
        await fails(ctx.refusalProbe("candidate", each, ["exit", "1"], yes), "refusal probe needs an older package");
      }
      assert.equal((await ctx.run("candidate", clone, ["note"])).status, 0);
    }
    await plan(instance, { refuses: true });
    const refusing = await ctx.clone(instance, "refusing");
    await ctx.refusalProbe("candidate", refusing, ["start"], ({ status, stdout, stderr }) => status === 1 && stdout === "" && stderr === "too new");
    assert.equal((await ctx.run("provisional", refusing, ["note"])).status, 0);
    assert.equal((await ctx.run("provisional", instance, ["note"])).status, 0);
  }, PROVISIONAL);
});

/**
 * Stands in for the interruption preload, whose arguments and evidence it shares. `fixture.json` beside it says what it
 * leaves, writes to descriptor 3, with its process number for PID, and how it ends. Every signal goes to itself.
 */
const PRELOAD = `
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
const beside = name => new URL(name, import.meta.url), option = name => process.argv[process.argv.indexOf(name) + 1];
const { left, text, heir, end } = JSON.parse(readFileSync(beside("fixture.json"), "utf8")), argv = process.argv.slice(1);
const { LC_WTC_CUTOVER_PROOF: proof, ...env } = process.env;
process.argv.splice(2, 1);
if (left) {
  const data = option("--data-dir"), scratch = data + "/state.sqlite3.rehearsal";
  for (const lock of [data + "/state.sqlite3.owner.lock", option("--state-dir") + "/controller.lock"]) writeFileSync(lock, "1");
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  for (const name of ["rehearsal.json", "state.sqlite3"]) writeFileSync(scratch + "/" + name, "short", { mode: 0o600 });
}
process.stdout.write("dropped");
if (text) writeSync(3, text.replaceAll("PID", String(process.pid)));
const pid = heir ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "ignore", "ignore", 3] }).pid : process.pid;
// Whole under its name, because a test may end this process as soon as it sees the file.
writeFileSync(beside("seen.new"), JSON.stringify({ pid, argv, cwd: process.cwd(), env, proof: typeof proof }));
renameSync(beside("seen.new"), beside("seen.json"));
if (end === "exit") process.exit(0);
if (end === "SIGKILL" || end === "SIGTERM") process.kill(process.pid, end);
if (end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
`;
const FIXTURE = pathToFileURL(resolve(import.meta.dirname, "package-cutover-interruption-fixture.mjs")).href, HASH = "a".repeat(64);
const line = (point, numbers = {}) => `${JSON.stringify({ pid: "PID", point, ...numbers }).replace('"PID"', "PID")}\n`;
const COPIED = line("rehearsal-copy", { bytes: 65_536 });
const backupDirectory = ctx => mkdtemp(join(ctx.root, "backup-"));
const applying = directory => ["upgrade", "apply", "--expect", HASH, "--backup-dir", directory];
/** A runtime whose interruptions load the stand-in. Only the preload's address is replaced, in the one place that names it. */
async function interrupting(t, fn) {
  const launches = [], start = childProcess.spawn;
  let preload;
  const mocked = t.mock.method(childProcess, "spawn", (file, args, options) => {
    if (args[1] !== FIXTURE) return start(file, args, options);
    launches.push({ file, args, stdio: options.stdio });
    return start(file, [args[0], preload, ...args.slice(2)], options);
  });
  syncBuiltinESMExports();
  try {
    return await runtime(t, async ctx => {
      const path = join(ctx.root, "preload.mjs");
      preload = pathToFileURL(path).href;
      await writeFile(path, PRELOAD);
      /** One interruption into a new backup directory. */
      const interrupt = async (instance, point, { text = COPIED, end = "SIGKILL", left = false, heir = false } = {}) => {
        await writeFile(join(ctx.root, "fixture.json"), JSON.stringify({ text, end, left, heir }));
        return ctx.interrupt(instance, applying(await backupDirectory(ctx)), point);
      };
      return fn(ctx, { interrupt, launches, seen: async () => JSON.parse(await readFile(join(ctx.root, "seen.json"), "utf8")) });
    });
  } finally { mocked.mock.restore(); syncBuiltinESMExports(); }
}

test("an interruption runs one exact command of the candidate and returns the evidence of its own end", only, async t => {
  await interrupting(t, async (ctx, { interrupt, launches, seen }) => {
    const instance = await ctx.instance("one"), cli = join(ctx.root, "packages", "candidate", "dist", "cli", "index.js");
    await ctx.run("0.2.0", instance, ["note"]);
    for (const [point, numbers] of [["backup-copy", { total: 201, remaining: 1 }], ["rehearsal-copy", { bytes: 1 }], ["rehearsal-copy", { bytes: 65_536 }], ["rehearsal-transaction", {}]]) {
      const { ms, ...found } = await interrupt(instance, point, { text: line(point, numbers) });
      assert.deepEqual(found, { point, ...numbers });
      assert.ok(Number.isSafeInteger(ms) && ms >= 0);
      const { file, args, stdio } = launches.at(-1), command = [`--wtc-fixture-interruption=${point}`, ...applying(args.at(-5)), "--data-dir", instance.data, "--state-dir", instance.state];
      assert.equal(file, process.execPath);
      assert.match(args.at(-5), /\/backup-[A-Za-z0-9]{6}$/);
      assert.deepEqual(args, ["--import", FIXTURE, cli, ...command]);
      assert.deepEqual(stdio, ["ignore", "pipe", "pipe", "pipe"]);
      const { pid, ...shown } = await seen();
      assert.deepEqual(shown, { argv: [cli, ...command], cwd: instance.home, proof: "string",
        env: { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", HOME: instance.home, TMPDIR: instance.home } });
      assert.ok(await ended(pid));
    }
    assert.equal(launches.length, 4);
    // It counts as a run of the candidate, and the instance is free again.
    await fails(ctx.run("0.2.0", instance, ["note"]), "older package on an instance of a newer one");
    assert.equal((await ctx.run("candidate", instance, ["note"])).status, 0);
  });
});

test("an interruption of another command, point or backup directory starts nothing", only, async t => {
  await interrupting(t, async (ctx, { launches }) => {
    const instance = await ctx.instance("one"), good = await backupDirectory(ctx), shape = "only an upgrade into a directory of the root can be interrupted", unsafe = "backup directory is not new and private";
    for (const point of ["witness", "", "constructor", undefined, ["backup-copy"]]) await fails(ctx.interrupt(instance, applying(good), point), "unknown interruption point");
    const nested = join(good, "backup-abcdef"), named = join(ctx.root, "other-abcdef");
    for (const args of [["upgrade", "inspect"], applying(good).slice(0, 4), [...applying(good), "--verbose"], ["project-ids", ...applying(good).slice(1)], ["upgrade", "apply", "--backup-dir", good, "--expect", HASH],
      ["upgrade", "apply", "--expect", HASH.toUpperCase(), "--backup-dir", good], ["upgrade", "apply", "--expect", HASH.slice(1), "--backup-dir", good],
      applying(nested), applying(named), applying(`${good}/`), applying(join("..", "..", "..", "backup-abcdef"))]) await fails(ctx.interrupt(instance, args, "backup-copy"), shape);
    await fails(ctx.interrupt(instance, applying("/backup-abcdef"), "backup-copy"), "argument names a path outside the private root");
    await fails(ctx.interrupt(instance, [...applying(good), "--data-dir", instance.data], "backup-copy"), "arguments name an option of the runtime");
    await fails(ctx.interrupt(instance, ["start"], "backup-copy"), "command is not a finite command on one instance");
    await fails(ctx.interrupt({ ...instance }, applying(good), "backup-copy"), "unknown instance");

    const link = join(ctx.root, "backup-linked"), file = join(ctx.root, "backup-afile1"), used = await backupDirectory(ctx), open = await backupDirectory(ctx);
    await symlink(good, link); await writeFile(file, ""); await writeFile(join(used, "entry"), ""); await chmod(open, 0o750);
    for (const directory of [link, file, used, open]) await fails(ctx.interrupt(instance, applying(directory), "backup-copy"), unsafe);
    await fails(ctx.interrupt(instance, applying(join(ctx.root, "backup-absent")), "backup-copy"), "backup directory is unreadable");
    await ctx.serve("0.1.0", instance, [], () => fails(ctx.interrupt(instance, applying(good), "backup-copy"), "instance is in use"));
    assert.deepEqual(launches, []);
    // None of them counts as a run.
    assert.equal((await ctx.run("0.1.0", instance, ["note"])).status, 0);
  });
});

test("an end without the exact evidence of its point is no interruption", only, async t => {
  await interrupting(t, async (ctx, { interrupt }) => {
    const instance = await ctx.instance("one"), invalid = "interruption evidence is not valid", other = "interrupted command ended another way", missed = "interruption point was not reached";
    const copy = (total, remaining) => line("backup-copy", { total, remaining }), bytes = value => line("rehearsal-copy", { bytes: value });
    for (const [point, text] of [
      ["rehearsal-copy", ""], ["rehearsal-copy", "null\n"], ["rehearsal-copy", COPIED.trimEnd()], ["rehearsal-copy", COPIED + COPIED], ["rehearsal-copy", ` ${COPIED}`],
      ["rehearsal-copy", COPIED.replace("PID", "1")], ["rehearsal-copy", COPIED.replace("PID", '"PID"')], ["rehearsal-copy", line("rehearsal-copy", { bytes: 1, more: 1 })],
      ["rehearsal-copy", '{"point":"rehearsal-copy","pid":PID,"bytes":1}\n'], ["rehearsal-copy", line("backup-copy", { bytes: 1 })],
      ["rehearsal-copy", bytes(0)], ["rehearsal-copy", bytes(65_537)], ["rehearsal-copy", bytes("1")], ["rehearsal-copy", bytes(1.5)], ["rehearsal-copy", line("rehearsal-copy")],
      ["backup-copy", copy(200, 200)], ["backup-copy", copy(200, 0)], ["backup-copy", copy(200, -1)], ["backup-copy", copy(2 ** 53, 1)], ["backup-copy", line("backup-copy", { remaining: 1, total: 2 })],
      ["rehearsal-transaction", line("rehearsal-transaction", { bytes: 1 })], ["rehearsal-transaction", COPIED],
    ]) await fails(interrupt(instance, point, { text }), invalid);
    // The command goes on to its own end, or ends before the point.
    for (const end of [null, "exit"]) await fails(interrupt(instance, "rehearsal-copy", { text: "", end }), missed);
    for (const end of [null, "exit", "SIGTERM"]) await fails(interrupt(instance, "rehearsal-copy", { end }), other);
    await fails(interrupt(instance, "rehearsal-copy", { text: "", end: "SIGTERM" }), other);
    await fails(interrupt(instance, "rehearsal-copy", { text: "x".repeat(1_025) }), "installed CLI wrote too much output");
    // Every failure leaves the instance free, and to the candidate.
    assert.equal((await interrupt(instance, "rehearsal-copy")).bytes, 65_536);
    await fails(ctx.run("0.2.0", instance, ["note"]), "older package on an instance of a newer one");
  });
});

test("the deadline's own signal is no interruption, whatever the evidence", only, async t => {
  await interrupting(t, async (ctx, { interrupt }) => {
    const instance = await ctx.instance("one"), timer = globalThis.setTimeout;
    // Only the deadline of a command is shortened.
    const mocked = t.mock.method(globalThis, "setTimeout", (action, milliseconds, ...rest) => timer(action, milliseconds === 120_000 ? 500 : milliseconds, ...rest));
    try { await fails(interrupt(instance, "rehearsal-copy", { end: "never" }), "installed CLI timed out"); } finally { mocked.mock.restore(); }
    assert.equal((await interrupt(instance, "rehearsal-copy")).point, "rehearsal-copy");
  });
});

test("a descendant that keeps the evidence open leaves the cleanup unconfirmed", only, async t => {
  let pid;
  const held = recorded(async (ctx, { interrupt, seen }) => {
    await assert.rejects(interrupt(await ctx.instance("one"), "rehearsal-copy", { heir: true }), { message: PROCESS_CLEANUP_UNCONFIRMED });
    ({ pid } = await seen());
  });
  await assert.rejects(interrupting(t, held.run), { message: PROCESS_CLEANUP_UNCONFIRMED });
  held.passed();
  assert.ok(await ended(pid));
});

test("a closing runtime ends an interrupted command, and its signal is no interruption", only, async t => {
  let pid, message = null;
  await fails(interrupting(t, async (ctx, { interrupt, seen }) => {
    const call = interrupt(await ctx.instance("one"), "rehearsal-copy", { end: "never" }).catch(error => { ({ message } = error); });
    for (let left = 250; left && !(await readdir(ctx.root)).includes("seen.json"); left -= 1) await new Promise(accept => setTimeout(accept, 20));
    // Emitted, not sent: only the runtime's own listener hears it.
    process.emit("SIGHUP");
    await call;
    ({ pid } = await seen());
  }), "interrupted");
  assert.equal(message, "archive: interrupted command ended another way");
  assert.ok(await ended(pid));
});

const OLDER = "older package on an instance of a newer one", NO_RETURN = "instance has no return point after an interrupted rehearsal";
const inspect = async (ctx, instance) => { for (const args of [["auth", "fence", "inspect"], ["upgrade", "inspect"]]) assert.equal((await ctx.run("candidate", instance, args)).status, 0); };
/** A stopped 0.2.0 instance with a database, which is private as in an installation: the copy has the mode of its source. */
async function releasedInstance(ctx, name) {
  const instance = await ctx.instance(name);
  await ctx.serve("0.2.0", instance, [], () => {});
  await database(ctx.root, instance);
  await chmod(join(instance.data, "state.sqlite3"), 0o600);
  return instance;
}

test("0.2.0 goes on once after an interrupted rehearsal that changed none of its files", only, async t => {
  await interrupting(t, async (ctx, { interrupt }) => {
    const instance = await releasedInstance(ctx, "one"), before = await ctx.files(instance);
    assert.equal(await ctx.returnPoint(instance), undefined);
    // Looking is no use of the instance.
    await ctx.read(instance, db => db.prepare("SELECT count(*) FROM notes").pluck().get());
    const early = await ctx.clone(instance, "early");
    await inspect(ctx, instance);
    await fails(ctx.run("0.2.0", instance, ["note"]), OLDER);
    for (let times = 2; times; times -= 1) { await interrupt(instance, "rehearsal-copy", { left: true }); await inspect(ctx, instance); }
    const late = await ctx.clone(instance, "late");
    assert.equal(await ctx.returnTo(instance), undefined);
    const after = await ctx.files(instance), added = ["rehearsal/rehearsal.json", "rehearsal/state.sqlite3", "upgrade/plan.json"].map(path => `data/state.sqlite3.${path}`);
    assert.deepEqual(Object.keys(after).filter(path => !(path in before)), added);
    assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([path]) => path in before)), before);
    await fails(ctx.returnTo(instance), NO_RETURN);
    await fails(ctx.returnPoint(instance), "instance had a return point before");

    assert.equal(await ctx.serve("0.2.0", instance, [], () => 1), 1);
    await fails(ctx.run("0.1.1", instance, ["note"]), OLDER);
    assert.equal((await ctx.run("candidate", instance, ["note"])).status, 0);
    await fails(ctx.run("0.2.0", instance, ["note"]), OLDER);
    // The point belongs to the instance and not to a copy of it.
    for (const copy of [early, late]) await fails(ctx.returnTo(copy), NO_RETURN);
    await fails(ctx.run("0.2.0", late, ["note"]), OLDER);
  });
});

test("a return point needs a stopped 0.2.0 instance with a database, and no clone", only, async t => {
  const wrong = "return point needs an instance of 0.2.0 that is no clone";
  await interrupting(t, async ctx => {
    const blank = await ctx.instance("blank"), old = await ctx.instance("old"), newer = await ctx.instance("newer"), empty = await ctx.instance("empty"), instance = await releasedInstance(ctx, "one");
    for (const [each, pkg] of [[old, "0.1.1"], [newer, "candidate"], [empty, "0.2.0"]]) await ctx.run(pkg, each, ["note"]);
    await database(ctx.root, newer);
    for (const each of [blank, old, newer, await ctx.clone(instance, "copy")]) await fails(ctx.returnPoint(each), wrong);
    await fails(ctx.returnPoint(empty), "instance has no database");
    await writeFile(join(empty.data, "state.sqlite3"), "");
    await fails(ctx.returnPoint(empty), "instance has no database");
    for (const call of [ctx.returnPoint, ctx.returnTo]) await fails(call({ ...instance }), "unknown instance");
    await ctx.serve("0.2.0", instance, [], async () => { for (const call of [ctx.returnPoint, ctx.returnTo]) await fails(call(instance), "instance is in use"); });
    const lock = join(instance.state, "controller.lock");
    await writeFile(lock, "1");
    await fails(ctx.returnPoint(instance), "instance holds an ownership lock");
    await rm(lock);
    // No refusal uses the one point up.
    await ctx.returnPoint(instance);
    await fails(ctx.returnPoint(instance), "instance had a return point before");
  });
});

test("a changed instance does not go back to 0.2.0", only, async t => {
  const changed = "instance changed since its return point", locked = "instance holds an ownership lock";
  const data = (instance, name) => join(instance.data, `state.sqlite3${name}`);
  const changes = [
    ["database", each => writeFile(data(each, ""), "other"), changed],
    ["log", each => rm(data(each, "-wal")), changed],
    ["journal", each => writeFile(data(each, "-journal"), "hot"), changed],
    ["removed", each => rm(join(each.home, "started")), changed],
    ["home", each => writeFile(join(each.home, "note"), ""), changed],
    ["directory", each => mkdir(join(each.state, "controller.lock.acquiring")), changed],
    ["scratch", each => writeFile(data(each, ".rehearsal/state.sqlite3-wal"), "frames"), changed],
    ["plan", each => writeFile(data(each, ".upgrade/other.json"), ""), changed],
    ["no-plan", each => rm(data(each, ".upgrade/plan.json")), changed],
    ["no-copy", each => rm(data(each, ".rehearsal/state.sqlite3")), changed],
    ["database-mode", each => chmod(data(each, ""), 0o644), changed],
    ["data-mode", each => chmod(each.data, 0o750), changed],
    // The instance's own directory, and a bit beyond the permissions.
    ["instance-mode", each => chmod(dirname(each.data), 0o1700), changed],
    ["controller-lock", each => writeFile(join(each.state, "controller.lock"), "1"), locked],
    ["owner-lock", each => writeFile(data(each, ".owner.lock"), "1"), locked],
  ];
  await interrupting(t, async (ctx, { interrupt }) => {
    for (const [name, change, message] of changes) {
      const instance = await releasedInstance(ctx, name);
      await ctx.returnPoint(instance);
      await inspect(ctx, instance);
      await interrupt(instance, "rehearsal-copy", { left: true });
      await inspect(ctx, instance);
      await change(instance);
      await fails(ctx.returnTo(instance), message);
      // The refusal is final.
      await fails(ctx.returnTo(instance), NO_RETURN);
      await fails(ctx.run("0.2.0", instance, ["exit", "0"]), OLDER);
    }
    // Without a later inspection the dead process's own locks are still there.
    const instance = await releasedInstance(ctx, "unchecked");
    await ctx.returnPoint(instance);
    await inspect(ctx, instance);
    await interrupt(instance, "rehearsal-copy", { left: true });
    await fails(ctx.returnTo(instance), locked);
  });
});

test("any other use of the instance ends its return point", only, async t => {
  await interrupting(t, async (ctx, { interrupt }) => {
    const source = await ctx.instance("source"), good = { left: true };
    await putLedger(source, CURRENT, "content");
    const uses = [
      ["none", null],
      ["command", each => ctx.run("candidate", each, ["exit", "0"])],
      ["apply", async each => ctx.run("candidate", each, applying(await backupDirectory(ctx)))],
      ["decisions", each => ctx.run("candidate", each, ["upgrade", "inspect", "--decisions", "decisions.json"])],
      ["restore", each => ctx.run("candidate", each, ["backup", "restore", "broken"])],
      ["controller", each => ctx.serve("candidate", each, [], () => {})],
      ["released", each => ctx.run("0.2.0", each, ["exit", "0"])],
      ["refused", async each => { await writeFile(join(each.home, "refuse"), ""); assert.equal((await ctx.run("candidate", each, ["upgrade", "inspect"])).status, 1); await rm(join(each.home, "refuse")); }],
      ["backup-copy", each => interrupt(each, "backup-copy", { text: line("backup-copy", { total: 2, remaining: 1 }) })],
      ["transaction", each => interrupt(each, "rehearsal-transaction", { text: line("rehearsal-transaction") })],
      ["failed", each => fails(interrupt(each, "rehearsal-copy", { text: "" }), "interruption evidence is not valid")],
    ];
    for (const [name, use] of uses) {
      const instance = await releasedInstance(ctx, name);
      await ctx.returnPoint(instance);
      await use?.(instance);
      // A correct interruption afterwards does not bring the point back.
      if (use) await interrupt(instance, "rehearsal-copy", good);
      await inspect(ctx, instance);
      await fails(ctx.returnTo(instance), NO_RETURN);
      await fails(ctx.run("0.2.0", instance, ["exit", "0"]), OLDER);
    }

    // A ledger that the runtime itself copies is a change as well.
    const target = await restored(ctx, "target");
    await database(ctx.root, target);
    await ctx.returnPoint(target);
    await ctx.copyLedger(source, target, CURRENT);
    await interrupt(target, "rehearsal-copy", good);
    await inspect(ctx, target);
    await fails(ctx.returnTo(target), NO_RETURN);
  });
});

const NOT_RELEASED = "candidate refusal needs an instance of 0.2.0 that is no clone";
const LEFT_LOCK = "refused candidate start left an ownership lock", LEFT_CHANGE = "refused candidate start changed the instance";
/** The instance is the candidate's for good, with no older release and no second refusal, also after a failed one. */
async function staysCandidate(ctx, instance) {
  await fails(ctx.run("0.2.0", instance, ["exit", "0"]), OLDER);
  await fails(ctx.serve("0.2.0", instance, [], () => assert.fail("the controller must not start")), OLDER);
  await fails(ctx.refuseCandidateStart(instance), NOT_RELEASED);
}

test("a refused start of the candidate returns its own end and gives it the instance", only, async t => {
  await runtime(t, async ctx => {
    const instance = await releasedInstance(ctx, "one"), shown = await releasedInstance(ctx, "two"), target = await restored(ctx, "target");
    // Shared memory is no change, as everywhere here.
    await plan(instance, { refuses: true, leaves: "../data/state.sqlite3-shm" });
    const before = await ctx.files(instance);
    await ctx.returnPoint(instance);
    assert.deepEqual(await ctx.refuseCandidateStart(instance), { status: 1, stdout: "", stderr: "too new" });
    assert.deepEqual(await ctx.files(instance), before);
    await fails(ctx.returnTo(instance), NO_RETURN);
    await staysCandidate(ctx, instance);
    // It counts as a controller of the candidate, so the ledger does not go back either.
    await fails(ctx.copyLedger(instance, target, CURRENT), "ledger belongs to a newer package");
    await plan(instance, {});
    assert.equal(await ctx.serve("candidate", instance, [], () => 1), 1);

    // Nothing but the instance comes from the caller.
    await plan(shown, { refuses: true, shows: true });
    const { stderr } = await ctx.refuseCandidateStart(shown, ["--host", "0.0.0.0"], { WORKTREE_CONTROL_TOKEN: "synthetic" });
    const { args, env: { LC_WTC_CUTOVER_PROOF: proof, ...env } } = JSON.parse(stderr), port = args[args.indexOf("--port") + 1];
    assert.match(port, /^[1-9][0-9]{3,4}$/);
    assert.deepEqual(args, ["start", "--service-mode", "--no-open", "--no-mcp", "--host", "127.0.0.1", "--port", port, "--browse-root", shown.home,
      "--data-dir", shown.data, "--state-dir", shown.state]);
    assert.match(proof, /^[0-9a-f-]{36}$/);
    assert.deepEqual(env, { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", HOME: shown.home, TMPDIR: shown.home });
  });
});

test("a refused start of the candidate needs a stopped 0.2.0 instance that it has never used", only, async t => {
  await interrupting(t, async (ctx, { interrupt }) => {
    const blank = await ctx.instance("blank"), old = await ctx.instance("old"), newer = await ctx.instance("newer"), empty = await ctx.instance("empty");
    const instance = await releasedInstance(ctx, "one"), returned = await releasedInstance(ctx, "returned");
    for (const [each, pkg] of [[old, "0.1.1"], [newer, "candidate"], [empty, "0.2.0"]]) await ctx.run(pkg, each, ["note"]);
    for (const each of [blank, old, newer]) await database(ctx.root, each);
    // After its return the instance is one of 0.2.0 again, but the candidate has run there.
    await ctx.returnPoint(returned);
    await inspect(ctx, returned);
    await interrupt(returned, "rehearsal-copy", { left: true });
    await inspect(ctx, returned);
    await ctx.returnTo(returned);
    const copy = await ctx.clone(instance, "copy");
    for (const each of [blank, old, newer, copy, returned]) {
      const before = await ctx.files(each);
      await fails(ctx.refuseCandidateStart(each), NOT_RELEASED);
      assert.deepEqual(await ctx.files(each), before);
    }
    await fails(ctx.refuseCandidateStart(empty), "instance has no database");
    await writeFile(join(empty.data, "state.sqlite3"), "");
    await fails(ctx.refuseCandidateStart(empty), "instance has no database");
    for (const each of [{ ...instance }, undefined]) await fails(ctx.refuseCandidateStart(each), "unknown instance");

    const before = await ctx.files(instance);
    for (const lock of [join(instance.data, "state.sqlite3.owner.lock"), join(instance.state, "controller.lock")]) {
      await writeFile(lock, "1");
      await fails(ctx.refuseCandidateStart(instance), "instance holds an ownership lock");
      await rm(lock);
    }
    assert.deepEqual(await ctx.files(instance), before);
    await ctx.serve("0.2.0", instance, [], () => fails(ctx.refuseCandidateStart(instance), "instance is in use"));
    // None of these launched the candidate, so each instance keeps its package.
    for (const [each, pkg] of [[blank, "0.1.0"], [old, "0.1.1"], [copy, "0.2.0"], [returned, "0.2.0"], [empty, "0.2.0"], [instance, "0.2.0"]]) assert.equal((await ctx.run(pkg, each, ["exit", "0"])).status, 0);
  });
});

test("nothing else uses an instance while the candidate refuses it", only, async t => {
  await runtime(t, async ctx => {
    const instance = await releasedInstance(ctx, "one"), busy = "instance is in use";
    await plan(instance, { refuses: true });
    // All of them are called before the first one has launched anything.
    const [refused] = await Promise.all([ctx.refuseCandidateStart(instance), fails(ctx.refuseCandidateStart(instance), busy), fails(ctx.files(instance), busy),
      fails(ctx.run("0.2.0", instance, ["note"]), busy), fails(ctx.run("candidate", instance, ["note"]), busy), fails(ctx.serve("candidate", instance, [], () => {}), busy)]);
    assert.deepEqual(refused, { status: 1, stdout: "", stderr: "too new" });
    await staysCandidate(ctx, instance);
  });
});

test("a start of the candidate that is no clean refusal fails and keeps the instance", only, async t => {
  const refuses = true, ends = [
    ["ready", {}, "candidate started on an instance of 0.2.0"],
    ["success", { refuses, code: 0 }, "candidate did not refuse the instance"],
    ["other-exit", { refuses, code: 2 }, "candidate did not refuse the instance"],
    ["signal", { dies: true }, "installed CLI ended by a signal"],
    ["owner-lock", { refuses, leaves: "../data/state.sqlite3.owner.lock" }, LEFT_LOCK],
    ["controller-lock", { refuses, leaves: "../state/controller.lock" }, LEFT_LOCK],
    ["database", { refuses, leaves: "../data/state.sqlite3" }, LEFT_CHANGE],
    ["log", { refuses, leaves: "../data/state.sqlite3-wal" }, LEFT_CHANGE],
    // An access record left behind fails, even if the poll missed readiness. An orderly shutdown may remove it.
    ["access", { refuses, leaves: "../state/service-access.json" }, LEFT_CHANGE],
    ["file", { refuses, leaves: "note" }, LEFT_CHANGE],
    ["directory", { refuses, makes: "../state/logs" }, LEFT_CHANGE],
    ["mode", { refuses, widens: "../data" }, LEFT_CHANGE],
  ];
  await runtime(t, async ctx => {
    for (const [name, planned, message] of ends) {
      const instance = await releasedInstance(ctx, name);
      await plan(instance, planned);
      await ctx.returnPoint(instance);
      await fails(ctx.refuseCandidateStart(instance), message);
      if (name === "ready") assert.ok(await ended((await started(instance)).pid));
      await fails(ctx.returnTo(instance), NO_RETURN);
      await staysCandidate(ctx, instance);
      assert.equal((await ctx.run("candidate", instance, ["exit", "0"])).status, 0);
    }
  });
});

test("a start of the candidate that never ends or never begins is no refusal", only, async t => {
  const { execPath } = process, timer = globalThis.setTimeout;
  t.after(() => { process.execPath = execPath; });
  await runtime(t, async ctx => {
    const hanging = await releasedInstance(ctx, "hanging"), missing = await releasedInstance(ctx, "missing");
    await plan(hanging, { hangs: true });
    // Only the deadline of a start is shortened.
    const mocked = t.mock.method(globalThis, "setTimeout", (action, milliseconds, ...rest) => timer(action, milliseconds === 60_000 ? 500 : milliseconds, ...rest));
    try { await fails(ctx.refuseCandidateStart(hanging), "installed CLI timed out"); } finally { mocked.mock.restore(); }
    process.execPath = join(ctx.root, "missing");
    try { await fails(ctx.refuseCandidateStart(missing), "installed CLI could not be started"); } finally { process.execPath = execPath; }
    for (const each of [hanging, missing]) await staysCandidate(ctx, each);
  });
});

test("a refused start that leaves a process fails, and the case with it", only, async t => {
  let pid;
  await fails(runtime(t, async ctx => {
    const instance = await releasedInstance(ctx, "one");
    await plan(instance, { refuses: true, orphans: true });
    await fails(ctx.refuseCandidateStart(instance), "refused candidate start left a process");
    pid = Number(await readFile(join(instance.home, "orphan"), "utf8"));
    await fails(ctx.run("0.2.0", instance, ["note"]), OLDER);
  }), "a process outlived its case");
  assert.ok(await ended(pid));
});

test("a refused start whose output stays open leaves the cleanup unconfirmed", only, async t => {
  let pid;
  const held = recorded(async ctx => {
    const instance = await releasedInstance(ctx, "one");
    await plan(instance, { refuses: true, lingers: true });
    await assert.rejects(ctx.refuseCandidateStart(instance), { message: PROCESS_CLEANUP_UNCONFIRMED });
    pid = Number(await readFile(join(instance.home, "descendant"), "utf8"));
    await fails(ctx.run("0.2.0", instance, ["note"]), OLDER);
  });
  await assert.rejects(runtime(t, held.run), { message: PROCESS_CLEANUP_UNCONFIRMED });
  held.passed();
  assert.ok(await ended(pid));
});

test("a closing runtime ends a start of the candidate, and its exit is no refusal", only, async t => {
  let pid, message = null;
  await fails(runtime(t, async ctx => {
    const instance = await releasedInstance(ctx, "one");
    // Its orderly stop has the exit code of a refusal.
    await plan(instance, { hangs: true, exit: 1 });
    await rm(join(instance.home, "started"));
    const call = ctx.refuseCandidateStart(instance).catch(error => { ({ message } = error); });
    for (let left = 250; left && !(await readdir(instance.home)).includes("started"); left -= 1) await new Promise(accept => setTimeout(accept, 20));
    // Emitted and not sent, so only the runtime's own listener hears it.
    process.emit("SIGHUP");
    await call;
    ({ pid } = await started(instance));
  }), "interrupted");
  assert.equal(message, "archive: runtime is closing");
  assert.ok(await ended(pid));
});

test("a process that leaves its command blocks the instance and fails the case after its end", only, async t => {
  let pid;
  await fails(runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    assert.equal((await ctx.run("0.1.1", instance, ["orphan"])).status, 0);
    pid = Number(await readFile(join(instance.home, "orphan"), "utf8"));
    await fails(ctx.clone(instance, "two"), "a process still uses the instance");
  }), "a process outlived its case");
  assert.ok(await ended(pid));
});

test("a process that shares a path but has no proof survives, and the cleanup is not confirmed", only, async t => {
  const listeners = process.listenerCount("exit"), before = new Set(process.listeners("exit"));
  let working, naming, home;
  const exitHandler = recorded(async ctx => {
    const instance = await ctx.instance("one");
    ({ home } = instance);
    working = outsider(home); naming = outsider(home, "/");
    assert.equal((await ctx.run("0.1.1", instance, ["orphan"])).status, 0);
    const orphan = Number(await readFile(join(home, "orphan"), "utf8"));
    // The runtime's own exit handler, without an exit: it ends the orphan and nobody else.
    const added = process.listeners("exit").filter(each => !before.has(each));
    assert.equal(added.length, 1);
    assert.equal(await ended(orphan), false);
    added[0]();
    // Here and not after the case: its cleanup would end the orphan as well.
    assert.ok(await endsSoon(orphan), "the exit handler left the orphan");
    assert.ok(await working.alive() && await naming.alive());
  });
  try {
    await assert.rejects(runtime(t, exitHandler.run), { message: PROCESS_CLEANUP_UNCONFIRMED });
    exitHandler.passed();
    assert.ok(await working.alive() && await naming.alive());
    assert.ok((await stat(home)).isDirectory());
    // No handler of an unconfirmed runtime stays for the exit.
    assert.equal(process.listenerCount("exit"), listeners);
  } finally { await working?.end(); await naming?.end(); }
});

test("a process that only names a path neither fails the case nor ends with it", only, async t => {
  let naming;
  try {
    assert.equal(await runtime(t, async ctx => {
      const instance = await ctx.instance("one");
      naming = outsider(instance.home, "/");
      assert.equal((await ctx.run("0.1.1", instance, ["note"])).status, 0);
      return 1;
    }), 1);
    assert.ok(await naming.alive());
  } finally { await naming?.end(); }
});

test("an orphan without the proof is left alone, and the cleanup is not confirmed", only, async t => {
  let pid, home, released = false;
  const stranded = recorded(async ctx => {
    const instance = await ctx.instance("one");
    ({ home } = instance);
    assert.equal((await ctx.run("0.1.1", instance, ["stranger"])).status, 0);
    pid = Number(await readFile(join(home, "stranger"), "utf8"));
  });
  try {
    await assert.rejects(runtime(t, stranded.run), { message: PROCESS_CLEANUP_UNCONFIRMED });
    stranded.passed();
    assert.equal(await ended(pid), false);
  } finally {
    // Asked to end, not signalled: this test holds only its number. The private root is removed after this.
    // Nothing here throws, because that would replace the case's own failure; `released` tells the rest.
    if (home) { await writeFile(join(home, "release"), "").catch(() => {}); released = isPid(pid) && await endsSoon(pid); }
  }
  assert.ok(released, "the stranded process did not end");
});

test("a descendant that dropped the proof is ended when its parent was seen", only, async t => {
  let pid;
  await fails(runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    await plan(instance, { strips: true });
    await ctx.serve("0.2.0", instance, [], async () => { pid = Number(await readFile(join(instance.home, "stripped"), "utf8")); });
  }), "a process outlived its case");
  assert.ok(await ended(pid));
});

test("a root in use by another process is not taken over", only, async t => {
  const root = await privateRoot(t), candidate = await install(root, "candidate"), other = outsider(root);
  let calls = 0;
  try {
    await assert.rejects(withInstalledRuntime({ root, packages: { candidate } }, () => { calls += 1; }), { message: PROCESS_CLEANUP_UNCONFIRMED });
    // Counted: the cleanup after a case would fail with the same message.
    assert.equal(calls, 0);
    assert.ok(await other.alive());
  } finally { await other.end(); }
});

test("a descendant that keeps the output open outranks the first failure", only, async t => {
  let pid;
  await assert.rejects(runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    await plan(instance, { lingers: true });
    await ctx.serve("0.2.0", instance, [], async () => {
      pid = Number(await readFile(join(instance.home, "descendant"), "utf8"));
      throw new Error("archive: first failure");
    });
  }), { message: PROCESS_CLEANUP_UNCONFIRMED });
  assert.ok(await ended(pid));
});

test("a call that nothing waits for fails the case after its end", only, async t => {
  let pid;
  await fails(runtime(t, async ctx => {
    const instance = await ctx.instance("one");
    await new Promise(accept => { ctx.serve("0.2.0", instance, [], () => { accept(); return new Promise(done => setTimeout(done, 300)); }).catch(() => {}); });
    ({ pid } = await started(instance));
  }), "a call outlived its case");
  assert.ok(await ended(pid));
});

test("an interrupted callback must settle before the cleanup is confirmed", only, async t => {
  // Emitted, not sent: only the runtime's own listener hears it.
  const interruptedServe = then => {
    let pid;
    return { call: runtime(t, async ctx => {
      const instance = await ctx.instance("one");
      await ctx.serve("0.2.0", instance, [], async () => {
        ({ pid } = await started(instance));
        process.emit("SIGHUP");
        await then(ctx, instance);
      });
    }), ended: () => ended(pid) };
  };
  const settling = interruptedServe((ctx, instance) => ctx.run("0.2.0", instance, ["note"]));
  await fails(settling.call, "interrupted");
  assert.ok(await settling.ended());
  const hanging = interruptedServe(() => new Promise(() => {}));
  await assert.rejects(hanging.call, { message: PROCESS_CLEANUP_UNCONFIRMED });
  assert.ok(await hanging.ended());
  // A signal that the case did not notice still fails it.
  await fails(runtime(t, () => { process.emit("SIGHUP"); return 1; }), "interrupted");
});

test("a case that waits without a call can see the interruption and settle", only, async t => {
  let seen = null;
  await fails(runtime(t, async ctx => {
    assert.equal(ctx.assertOpen(), undefined);
    setImmediate(() => process.emit("SIGHUP"));
    try {
      for (let left = 1_000; left; left -= 1) { await new Promise(accept => setImmediate(accept)); ctx.assertOpen(); }
    } catch (error) { seen = error.message; throw error; }
  }), "interrupted");
  assert.equal(seen, "archive: runtime is closing");
});

test("a closed runtime starts nothing", only, async t => {
  let kept, instance;
  await runtime(t, async ctx => { kept = ctx; instance = await ctx.instance("one"); });
  assert.throws(() => kept.assertOpen(), { message: "archive: runtime is closing" });
  for (const call of [() => kept.instance("two"), () => kept.refuseCandidateStart(instance), () => kept.run("0.1.1", instance, ["note"]), () => kept.files(instance), () => kept.readLedger(instance, CURRENT),
    () => kept.returnPoint(instance), () => kept.returnTo(instance), () => kept.interrupt(instance, applying(join(kept.root, "backup-abcdef")), "backup-copy")]) await fails(call(), "runtime is closing");
});

test("the root must be a private temporary directory and hold its packages", only, async t => {
  const never = () => assert.fail("the case must not start");
  const root = await privateRoot(t), candidate = await install(root, "candidate"), old = await install(root, "0.1.1"), wrong = await install(root, "0.2.0", "0.1.0");
  const refused = (options, message) => fails(withInstalledRuntime({ root, packages: { candidate }, ...options }, never), message);
  await refused({ root: "relative" }, "runtime needs absolute paths");
  await refused({ root: dirname(await realpath(tmpdir())) }, "root is not a temporary directory");
  await refused({ root: await realpath(tmpdir()) }, "root is not a temporary directory");
  const link = join(root, "link"), open = join(root, "open");
  await symlink(root, link);
  await refused({ root: link }, "root is not a temporary directory");
  await mkdir(open); await chmod(open, 0o755);
  await refused({ root: open }, "root is not private");
  await refused({ packages: { "0.1.1": old } }, "runtime needs the candidate package");
  await refused({ packages: { candidate, "0.3.0": old } }, "unknown package");
  await refused({ packages: { candidate, "0.2.0": wrong } }, "installed package has another name or version");
  const provisional = await install(root, "provisional", "provisional");
  for (const manifest of [null, { version: "0.2.0" }, { name: "worktree-control" }, { name: "another", version: "0.2.0" },
    ...["provisional", "0.2.1", "0.2.0-rc.1", "0.1.1"].map(version => ({ name: "worktree-control", version }))]) {
    await writeFile(join(provisional, "package.json"), JSON.stringify(manifest));
    await refused({ packages: { candidate, provisional } }, "installed package has another name or version");
  }
  await refused({ packages: { candidate: join(root, "packages", "missing") } }, "installed package is unreadable");
  await refused({ packages: { candidate: resolve(import.meta.dirname, "..") } }, "installed package is outside the private root");
  await writeFile(join(old, "package.json"), JSON.stringify({ name: "worktree-control", version: "0.2.0" }));
  await refused({ packages: { candidate: old, "0.2.0": old } }, "two package names share one installation");
  // They have one version, so nothing but the installation tells them apart here.
  await refused({ packages: { candidate, "0.2.0": old, provisional: old } }, "two package names share one installation");
  assert.equal(await withInstalledRuntime({ root, packages: { candidate } }, () => 1), 1);
  await refused({}, "private root already holds instances");
});
